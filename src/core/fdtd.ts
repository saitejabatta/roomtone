// 2D scalar wave solver: second-order leapfrog on a square grid at the Courant
// limit λ = 1/√2, with finite-volume locally reacting boundaries (walls live on
// cell faces) and a uniform loss term standing in for the floor and ceiling.

import { AIR, alphaOf, betaFromAlpha } from './materials';

export const C = 343; // m/s
export const LAMBDA = Math.SQRT1_2;
const L2 = LAMBDA * LAMBDA;

export interface SolverSetup {
  w: number;
  h: number;
  dx: number;
  mat: Uint8Array;
  /** amplitude damping in 1/s (floor + ceiling stand-in) */
  sigma: number;
  /** override the material → admittance mapping (tests) */
  betaOf?: (material: number) => number;
  /** cells to simulate; air outside this mask is frozen (e.g. air the source can never reach) */
  active?: Uint8Array;
}

export class Solver {
  readonly w: number;
  readonly h: number;
  readonly dx: number;
  readonly dt: number;
  readonly fs: number;
  // Float64 throughout: the excitation is weak at low frequencies and deconvolution
  // needs the headroom; in V8 it is also no slower than Float32.
  p: Float64Array;
  private q: Float64Array;
  private a: Float64Array;
  private b: Float64Array;
  private d: Float64Array;
  // bounding box of air cells; everything outside is skipped
  x0 = 1;
  x1 = 0;
  y0 = 1;
  y1 = 0;
  steps = 0;

  constructor(s: SolverSetup) {
    this.w = s.w;
    this.h = s.h;
    this.dx = s.dx;
    this.dt = (s.dx * LAMBDA) / C;
    this.fs = 1 / this.dt;
    const n = s.w * s.h;
    this.p = new Float64Array(n);
    this.q = new Float64Array(n);
    this.a = new Float64Array(n);
    this.b = new Float64Array(n);
    this.d = new Float64Array(n);
    this.configure(s.mat, s.sigma, s.betaOf, s.active);
  }

  /** Rebuild update coefficients from a material grid. The outer ring is always treated as solid. */
  configure(mat: Uint8Array, sigma: number, betaOf?: (material: number) => number, active?: Uint8Array): void {
    const { w, h } = this;
    const beta = new Float32Array(256);
    for (let m = 1; m < 256; m++) beta[m] = betaOf ? betaOf(m) : betaFromAlpha(alphaOf(m));
    let x0 = w, x1 = 0, y0 = h, y1 = 0;
    const sdt = sigma * this.dt;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const edge = x === 0 || y === 0 || x === w - 1 || y === h - 1;
        if (edge || mat[i] !== AIR || (active && !active[i])) {
          this.a[i] = this.b[i] = this.d[i] = 0;
          this.p[i] = this.q[i] = 0;
          continue;
        }
        let k = 0;
        let adm = 0;
        const nb = [i - 1, i + 1, i - w, i + w];
        for (const j of nb) {
          const jx = j % w;
          const jy = (j / w) | 0;
          const jEdge = jx === 0 || jy === 0 || jx === w - 1 || jy === h - 1;
          if (!jEdge && mat[j] === AIR) k++;
          else adm += jEdge && mat[j] === AIR ? 1 : beta[mat[j]];
        }
        const g = sdt + (LAMBDA * adm) / 2;
        this.a[i] = (2 - k * L2) / (1 + g);
        this.b[i] = L2 / (1 + g);
        this.d[i] = (1 - g) / (1 + g);
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
    this.x0 = x0; this.x1 = x1; this.y0 = y0; this.y1 = y1;
  }

  reset(): void {
    this.p.fill(0);
    this.q.fill(0);
    this.steps = 0;
  }

  isAir(i: number): boolean {
    return this.b[i] !== 0;
  }

  /** Advance one time step, then add `amp` at cell `src` (a soft source). */
  step(src = -1, amp = 0): void {
    const { w, a, b, d, x0, x1, y0, y1 } = this;
    const p = this.p;
    const q = this.q; // holds p^{n-1}; overwritten in place with p^{n+1}
    for (let y = y0; y <= y1; y++) {
      let i = y * w + x0;
      const end = y * w + x1;
      for (; i <= end; i++) {
        q[i] = a[i] * p[i] + b[i] * (p[i - 1] + p[i + 1] + p[i - w] + p[i + w]) - d[i] * q[i];
      }
    }
    this.p = q;
    this.q = p;
    if (src >= 0 && amp !== 0 && this.b[src] !== 0) this.p[src] += amp;
    this.steps++;
  }

  /** Σp² over the active region — a cheap proxy for how much sound is left. */
  energy(): number {
    const { w, p, x0, x1, y0, y1 } = this;
    let e = 0;
    for (let y = y0; y <= y1; y++) {
      const end = y * w + x1;
      for (let i = y * w + x0; i <= end; i++) e += p[i] * p[i];
    }
    return e;
  }
}

/**
 * Excitation: the second difference of a sampled Gaussian (a Ricker wavelet).
 * Its samples and their first moment both sum to zero, so it leaves no static
 * pressure behind in a sealed room — a first-derivative pulse does.
 */
export const PULSE_TAU = 2.76; // samples; spectrum is ~−18 dB at six cells per wavelength
export const PULSE_DELAY = 18;
export const PULSE_LEN = 2 * PULSE_DELAY + 1;
const gauss = (n: number): number => Math.exp(-0.5 * ((n - PULSE_DELAY) / PULSE_TAU) ** 2);
export function pulseSample(n: number): number {
  if (n < 0 || n >= PULSE_LEN) return 0;
  return -(gauss(n + 1) - 2 * gauss(n) + gauss(n - 1)) * PULSE_TAU * PULSE_TAU;
}

/** Highest frequency we trust: six cells per wavelength. */
export const maxFrequency = (dx: number): number => C / (6 * dx);
