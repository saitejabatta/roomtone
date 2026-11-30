import { describe, expect, test } from 'vitest';
import { C, PULSE_LEN, Solver, pulseSample } from '../src/core/fdtd';
import { analyze } from '../src/core/analysis';
import { fft, nextPow2 } from '../src/core/fft';
import { betaFromAlpha, diffuseAlpha2D } from '../src/core/materials';
import { measure } from '../src/core/measure';
import { blankPlan, decodePlan, downsample, encodePlan, fillRect, PRESETS, roomStats, strokeRect } from '../src/core/plan';

const RIGID = 200;
const WALL = 201;

/**
 * Send a pulse down a one-cell-wide rigid duct and compare reflected to incident
 * energy at a probe. (Energy, not peak: the scheme is dispersive off the diagonal,
 * so a pulse spreads as it travels but keeps its energy.)
 */
function ductReflection(beta: number): number {
  const w = 1400, h = 3;
  const mat = new Uint8Array(w * h).fill(RIGID);
  for (let x = 1; x < 1200; x++) mat[w + x] = 0;
  mat[w + 1200] = WALL;
  const sim = new Solver({ w, h, dx: 0.04, mat, sigma: 0, betaOf: (m) => (m === WALL ? beta : 0) });
  const probe = w + 900;
  let inc = 0, ref = 0;
  // incident reaches the probe near step 566, the wall echo near 1414, the far-end echo near 1980
  for (let n = 0; n < 1900; n++) {
    sim.step(w + 500, pulseSample(n));
    const v = sim.p[probe] ** 2;
    if (n < 1100) inc += v;
    else if (n > 1200) ref += v;
  }
  return Math.sqrt(ref / inc);
}

describe('wave solver', () => {
  test('pulse is zero-mean with zero first moment (no static pressure left behind)', () => {
    let s0 = 0, s1 = 0;
    for (let n = 0; n < PULSE_LEN; n++) { s0 += pulseSample(n); s1 += n * pulseSample(n); }
    expect(Math.abs(s0)).toBeLessThan(1e-7);
    expect(Math.abs(s1)).toBeLessThan(1e-6);
  });

  test.each([[0, 1], [0.2, 0.8 / 1.2], [0.5, 0.5 / 1.5]])(
    'wall of admittance %f reflects with |R| ≈ %f at normal incidence', (beta, expected) => {
      expect(ductReflection(beta)).toBeCloseTo(expected, 1);
    });

  test('a matched opening returns under 4% of the energy (it is second-order, not perfect)', () => {
    expect(ductReflection(1)).toBeLessThan(0.2);
  });

  test('a sealed rigid room neither gains nor loses energy', () => {
    const w = 80, h = 60;
    const mat = new Uint8Array(w * h).fill(RIGID);
    for (let y = 5; y < 55; y++) for (let x = 5; x < 75; x++) mat[y * w + x] = 0;
    const sim = new Solver({ w, h, dx: 0.04, mat, sigma: 0, betaOf: () => 0 });
    // discrete energy of the leapfrog scheme is conserved on average; sample it over windows
    const windowMean = (): number => {
      let e = 0;
      for (let n = 0; n < 400; n++) { sim.step(); e += sim.energy(); }
      return e / 400;
    };
    for (let n = 0; n < PULSE_LEN; n++) sim.step(20 * w + 20, pulseSample(n));
    for (let n = 0; n < 600; n++) sim.step();
    const e1 = windowMean();
    for (let n = 0; n < 8000; n++) sim.step();
    const e2 = windowMean();
    expect(e2 / e1).toBeGreaterThan(0.9);
    expect(e2 / e1).toBeLessThan(1.1);
  });

  test('room modes land on the analytic frequencies of a rectangle', () => {
    const p = blankPlan();
    // interior 100 × 75 cells = 4.0 m × 3.0 m
    strokeRect(p, 37, 27, 37 + 105, 27 + 80, 1);
    p.src = { x: 44, y: 33 };
    p.lis = { x: 135, y: 100 };
    const m = measure(p, { maxDur: 1.6 });
    const n = nextPow2(m.ir.length * 2);
    const re = new Float64Array(n), im = new Float64Array(n);
    re.set(m.ir);
    fft(re, im);
    const peakNear = (f: number): number => {
      let best = 0, bf = 0;
      for (let k = Math.floor(((f - 5) * n) / m.fs); k <= Math.ceil(((f + 5) * n) / m.fs); k++) {
        const mag = re[k] * re[k] + im[k] * im[k];
        if (mag > best) { best = mag; bf = (k * m.fs) / n; }
      }
      return bf;
    };
    const mode = (a: number, b: number): number => (C / 2) * Math.hypot(a / 4.0, b / 3.0);
    for (const [a, b] of [[0, 1], [1, 1], [2, 0], [2, 1], [0, 2]]) {
      expect(Math.abs(peakNear(mode(a, b)) - mode(a, b))).toBeLessThan(1.5);
    }
  });

  test('free field: the direct sound arrives on time as one compact pulse', () => {
    const p = blankPlan();
    p.src = { x: 90, y: 80 };
    p.lis = { x: 130, y: 80 }; // 1.6 m
    const m = measure(p, { maxDur: 0.012, minDur: 0.012 }); // stop before the sheet edge answers
    let peak = 0, at = 0, total = 0;
    for (let i = 0; i < m.ir.length; i++) {
      total += m.ir[i] ** 2;
      if (Math.abs(m.ir[i]) > peak) { peak = Math.abs(m.ir[i]); at = i; }
    }
    expect(Math.abs(at / m.fs - 1.6 / C)).toBeLessThan(0.0003);
    let near = 0;
    const half = Math.round(0.0015 * m.fs);
    for (let i = at - half; i <= at + half; i++) near += m.ir[i] ** 2;
    expect(near / total).toBeGreaterThan(0.9);
  });
});

describe('calibration against Sabine', () => {
  test('admittance mapping inverts the 2D diffuse absorption', () => {
    for (const a of [0.03, 0.1, 0.3, 0.6, 0.9]) {
      expect(diffuseAlpha2D(betaFromAlpha(a))).toBeCloseTo((Math.PI / 4) * a, 4);
    }
    expect(betaFromAlpha(1)).toBe(1);
  });

  test.each([[1, 'concrete'], [2, 'plasterboard'], [5, 'bookshelf'], [6, 'curtain']])(
    'uniform box lined with material %i (%s) decays within 20%% of Sabine', (mat) => {
      const p = blankPlan();
      strokeRect(p, 40, 30, 160, 120, mat);
      p.src = { x: 60, y: 50 };
      p.lis = { x: 130, y: 95 };
      const sab = roomStats(p).sabineRT;
      const rt = measure(p).metrics.rt60;
      expect(rt / sab).toBeGreaterThan(0.8);
      expect(rt / sab).toBeLessThan(1.2);
    });

  test('half-resolution runs agree with full resolution closely enough to rank options', () => {
    for (const pr of PRESETS) {
      const p = pr.build();
      const fine = measure(p).metrics.rt60;
      const coarse = measure(downsample(p)).metrics.rt60;
      expect(coarse / fine).toBeGreaterThan(0.75);
      expect(coarse / fine).toBeLessThan(1.25);
    }
  });
});

describe('analysis', () => {
  test('recovers RT60 and clarity from a synthetic exponential decay', () => {
    const fs = 12000, rt = 0.5;
    const ir = new Float32Array(fs);
    let seed = 7;
    const rnd = (): number => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
    for (let i = 0; i < ir.length; i++) ir[i] = rnd() * Math.exp((-6.908 * i) / fs / rt);
    const m = analyze(ir, fs, 1400);
    expect(m.rt60).toBeGreaterThan(0.47);
    expect(m.rt60).toBeLessThan(0.53);
    // C50 of a pure exponential: 10·log10(e^{13.8·0.05/RT} − 1)
    expect(m.c50).toBeCloseTo(10 * Math.log10(Math.exp((13.816 * 0.05) / rt) - 1), 0);
  });

  test('two bare parallel walls flutter at their round-trip time; a furnished room does not', () => {
    const p = blankPlan();
    fillRect(p, 40, 40, 180, 42, 1);
    fillRect(p, 40, 115, 180, 117, 1); // faces 72 cells = 2.88 m apart
    p.src = { x: 100, y: 70 };
    p.lis = { x: 120, y: 85 };
    const f = measure(p).metrics.flutter;
    expect(f.spacing).toBeGreaterThan(2.7);
    expect(f.spacing).toBeLessThan(3.05);
    expect(f.strength).toBeGreaterThan(0.5);
    expect(measure(PRESETS[0].build()).metrics.flutter.strength).toBeLessThan(0.35);
    expect(measure(PRESETS[2].build()).metrics.flutter.strength).toBeLessThan(0.35);
  });
});

describe('plans', () => {
  test('share links round-trip and reject garbage', () => {
    for (const pr of PRESETS) {
      const p = pr.build();
      const q = decodePlan(encodePlan(p))!;
      expect(q).not.toBeNull();
      expect(Array.from(q.mat)).toEqual(Array.from(p.mat));
      expect(q.src).toEqual(p.src);
      expect(q.name).toBe(p.name);
    }
    expect(decodePlan('nonsense')).toBeNull();
    expect(decodePlan('2.220.160.1.1.1.1.25.hard.plaster.x~AAAA')).toBeNull();
    expect(decodePlan('2.9999.9999.1.1.1.1.25.hard.plaster.x~AAAA')).toBeNull();
    // truncated and tampered bodies must not produce a half-filled room
    const good = encodePlan(PRESETS[0].build());
    expect(decodePlan(good.slice(0, good.length - 8))).toBeNull();
    expect(decodePlan(good + 'AAAA')).toBeNull();
    // names with dots survive; links stay short enough to paste anywhere
    const named = PRESETS[1].build();
    named.name = 'Flat 2.b / v1.3';
    expect(decodePlan(encodePlan(named))!.name).toBe('Flat 2.b / v1.3');
    for (const pr of PRESETS) expect(encodePlan(pr.build()).length).toBeLessThan(900);
  });

  test('every preset is a closed-enough room with source and listener in the same air', () => {
    for (const pr of PRESETS) {
      const p = pr.build();
      const st = roomStats(p);
      expect(st.area).toBeGreaterThan(8);
      expect(isFinite(st.sabineRT)).toBe(true);
      expect(isFinite(measure(downsample(p)).metrics.c50)).toBe(true);
    }
  });
});
