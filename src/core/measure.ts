// One measurement: fire a pulse from the source, record what reaches the listener
// (centre, left ear, right ear), and accumulate early/late energy at every cell.

import { C, PULSE_DELAY, PULSE_LEN, Solver, maxFrequency, pulseSample } from './fdtd';
import { analyze, deconvolve, type Metrics } from './analysis';
import { AIR } from './materials';
import { nearestAir, reachable, sigmaOf, type Plan, type Pt } from './plan';

export interface MeasureOptions {
  maxDur?: number; // s
  minDur?: number;
  floorDb?: number; // stop once field energy has fallen this far
  mapStride?: number; // accumulate energy maps every n-th step
}

export interface Measurement {
  fs: number;
  dx: number;
  fHi: number;
  w: number;
  h: number;
  ir: Float32Array; // centre of the head
  irL: Float32Array;
  irR: Float32Array;
  metrics: Metrics;
  clarity: Float32Array; // per-cell C50 in dB, NaN where there is no air or no sound
  late: Float32Array; // per-cell late energy, used to find where the room holds sound
  early: Float32Array;
  ms: number; // wall-clock cost
  steps: number;
}

/** Left and right ear positions for a listener facing the source. */
export function ears(plan: Plan): { l: Pt; r: Pt } {
  const dx = plan.src.x - plan.lis.x, dy = plan.src.y - plan.lis.y;
  const len = Math.hypot(dx, dy) || 1;
  const off = Math.max(1, Math.round(0.085 / plan.dx));
  const lx = (dy / len) * off, ly = (-dx / len) * off;
  return {
    l: nearestAir(plan, { x: plan.lis.x + lx, y: plan.lis.y + ly }),
    r: nearestAir(plan, { x: plan.lis.x - lx, y: plan.lis.y - ly }),
  };
}

/** Shortest path length (in cells) from a point to every air cell, going around walls. */
export function travelDistance(plan: Plan, from: Pt): Float32Array {
  const { w, h, mat } = plan;
  const d = new Float32Array(w * h).fill(Infinity);
  d[Math.round(from.y) * w + Math.round(from.x)] = 0;
  const D = Math.SQRT2;
  for (let pass = 0; pass < 40; pass++) {
    let changed = false;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        if (mat[i] !== AIR) continue;
        const v = Math.min(d[i], d[i - 1] + 1, d[i - w] + 1, d[i - w - 1] + D, d[i - w + 1] + D);
        if (v < d[i]) { d[i] = v; changed = true; }
      }
    }
    for (let y = h - 2; y >= 1; y--) {
      for (let x = w - 2; x >= 1; x--) {
        const i = y * w + x;
        if (mat[i] !== AIR) continue;
        const v = Math.min(d[i], d[i + 1] + 1, d[i + w] + 1, d[i + w + 1] + D, d[i + w - 1] + D);
        if (v < d[i]) { d[i] = v; changed = true; }
      }
    }
    if (!changed) break;
  }
  return d;
}

export function measure(plan: Plan, opts: MeasureOptions = {}, onProgress?: (f: number) => void): Measurement {
  const t0 = performance.now();
  const { maxDur = 1.6, minDur = 0.25, floorDb = 52, mapStride = 3 } = opts;
  const { w, h, dx } = plan;
  const src = nearestAir(plan, plan.src);
  const lis = nearestAir(plan, plan.lis);
  const sim = new Solver({ w, h, dx, mat: plan.mat, sigma: sigmaOf(plan), active: reachable(plan, src) });
  const fs = sim.fs;
  const fHi = maxFrequency(dx);
  const maxSteps = Math.round(maxDur * fs);
  const minSteps = Math.round(minDur * fs);
  const e = ears({ ...plan, src, lis });
  const iS = src.y * w + src.x;
  const iC = lis.y * w + lis.x;
  const iL = e.l.y * w + e.l.x;
  const iR = e.r.y * w + e.r.x;

  const recC = new Float32Array(maxSteps);
  const recL = new Float32Array(maxSteps);
  const recR = new Float32Array(maxSteps);

  // per-cell step index at which "early" ends: arrival + 50 ms
  const dist = travelDistance(plan, src);
  const lim = new Float32Array(w * h);
  const n50 = 0.05 * fs + PULSE_DELAY;
  for (let i = 0; i < lim.length; i++) lim[i] = (dist[i] * dx * fs) / C + n50;
  const early = new Float32Array(w * h);
  const late = new Float32Array(w * h);

  const floor = Math.pow(10, -floorDb / 10);
  let ref = 0;
  let n = 0;
  for (; n < maxSteps; n++) {
    sim.step(iS, n < PULSE_LEN ? pulseSample(n) : 0);
    const p = sim.p;
    recC[n] = p[iC];
    recL[n] = p[iL];
    recR[n] = p[iR];
    if (n % mapStride === 0) {
      for (let y = sim.y0; y <= sim.y1; y++) {
        const end = y * w + sim.x1;
        for (let i = y * w + sim.x0; i <= end; i++) {
          const v = p[i] * p[i];
          if (n < lim[i]) early[i] += v;
          else late[i] += v;
        }
      }
    }
    if ((n & 255) === 255) {
      const en = sim.energy();
      if (en > ref) ref = en;
      if (n > minSteps && en < ref * floor) { n++; break; }
      onProgress?.(n / maxSteps);
    }
  }

  const ir = deconvolve(recC.subarray(0, n), fs, fHi);
  const irL = deconvolve(recL.subarray(0, n), fs, fHi);
  const irR = deconvolve(recR.subarray(0, n), fs, fHi);
  const metrics = analyze(ir, fs, fHi);

  // Energy at a single point is speckled by interference. The map reports clarity
  // over the patch a head actually occupies: energies averaged within ~25 cm.
  const valid = new Uint8Array(w * h);
  for (let i = 0; i < valid.length; i++) valid[i] = plan.mat[i] === AIR && isFinite(dist[i]) && early[i] > 0 ? 1 : 0;
  const r = Math.max(1, Math.round(0.24 / dx));
  const eS = blurMasked(early, valid, w, h, r);
  const lS = blurMasked(late, valid, w, h, r);
  const clarity = new Float32Array(w * h).fill(NaN);
  for (let i = 0; i < clarity.length; i++) {
    if (!valid[i]) continue;
    clarity[i] = lS[i] > eS[i] * 1e-4 ? 10 * Math.log10(eS[i] / lS[i]) : 40;
  }

  return {
    fs, dx, fHi, w, h, ir, irL, irR, metrics, clarity, late, early,
    ms: performance.now() - t0, steps: n,
  };
}

/** Box blur over valid cells only (two passes each way), so walls do not bleed into the room. */
function blurMasked(src: Float32Array, valid: Uint8Array, w: number, h: number, r: number): Float32Array {
  let num: Float64Array = Float64Array.from(src, (v, i) => (valid[i] ? v : 0));
  let den: Float64Array = Float64Array.from(valid);
  const pass = (a: Float64Array, stride: number, len: number, lines: number, lineStride: number): Float64Array => {
    const out = new Float64Array(a.length);
    for (let l = 0; l < lines; l++) {
      const base = l * lineStride;
      let acc = 0;
      for (let k = 0; k <= r && k < len; k++) acc += a[base + k * stride];
      for (let k = 0; k < len; k++) {
        out[base + k * stride] = acc;
        if (k + r + 1 < len) acc += a[base + (k + r + 1) * stride];
        if (k - r >= 0) acc -= a[base + (k - r) * stride];
      }
    }
    return out;
  };
  for (let n = 0; n < 2; n++) {
    num = pass(pass(num, 1, w, h, w), w, h, w, 1);
    den = pass(pass(den, 1, w, h, w), w, h, w, 1);
  }
  const out = new Float32Array(src.length);
  for (let i = 0; i < out.length; i++) out[i] = den[i] > 0 ? num[i] / den[i] : 0;
  return out;
}
