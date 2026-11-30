// Turning a recorded pressure trace into an impulse response, and an impulse
// response into the numbers an acoustician would ask for.

import { fft, nextPow2 } from './fft';
import { C, PULSE_LEN, pulseSample } from './fdtd';

const smooth = (x: number, a: number, b: number): number => {
  if (x <= a) return 0;
  if (x >= b) return 1;
  return 0.5 - 0.5 * Math.cos((Math.PI * (x - a)) / (b - a));
};

/**
 * Recorded trace → band-limited impulse response.
 *  - divides out the excitation pulse,
 *  - applies √(iω): a point source in a plane radiates a wake (spectrum ∝ ω^-½)
 *    that a point source in space does not, and this removes it,
 *  - keeps 45 Hz … fHi only.
 */
export function deconvolve(raw: Float32Array, fs: number, fHi: number): Float32Array {
  const n = nextPow2(raw.length + PULSE_LEN);
  const yr = new Float64Array(n), yi = new Float64Array(n);
  const sr = new Float64Array(n), si = new Float64Array(n);
  yr.set(raw);
  for (let k = 0; k < PULSE_LEN; k++) sr[k] = pulseSample(k);
  fft(yr, yi);
  fft(sr, si);
  let smax = 0;
  for (let k = 0; k <= n / 2; k++) smax = Math.max(smax, sr[k] * sr[k] + si[k] * si[k]);
  const eps = smax * 1e-7;
  const c45 = Math.SQRT1_2;
  for (let k = 0; k <= n / 2; k++) {
    const f = (k * fs) / n;
    const win = smooth(f, 25, 45) * (1 - smooth(f, 0.8 * fHi, 1.05 * fHi));
    if (win === 0) {
      yr[k] = yi[k] = 0;
    } else {
      const den = sr[k] * sr[k] + si[k] * si[k] + eps;
      const hr = (yr[k] * sr[k] + yi[k] * si[k]) / den;
      const hi = (yi[k] * sr[k] - yr[k] * si[k]) / den;
      const g = win * Math.sqrt(f / 500);
      yr[k] = g * c45 * (hr - hi);
      yi[k] = g * c45 * (hr + hi);
    }
    if (k > 0 && k < n / 2) {
      yr[n - k] = yr[k];
      yi[n - k] = -yi[k];
    }
  }
  fft(yr, yi, true);
  const out = new Float32Array(raw.length);
  for (let i = 0; i < out.length; i++) out[i] = yr[i];
  return out;
}

export interface Flutter { strength: number; periodMs: number; spacing: number }
export interface Mode { f: number; db: number }

export interface Metrics {
  rt60: number; // s; NaN when the decay never became measurable
  rtRange: number; // dB of decay the fit used (20, 10, or 0)
  edt: number;
  c50: number;
  onset: number; // s
  duration: number; // s simulated
  edc: Float32Array; // dB, one value per millisecond
  respF: Float32Array;
  respDb: Float32Array;
  modes: Mode[];
  bassDev: number; // dB standard deviation, 45–300 Hz
  flutter: Flutter;
}

function fitDecay(edcDb: Float64Array, fs: number, from: number, to: number): number {
  let i0 = -1, i1 = -1;
  for (let i = 0; i < edcDb.length; i++) {
    if (i0 < 0 && edcDb[i] <= from) i0 = i;
    if (edcDb[i] <= to) { i1 = i; break; }
  }
  if (i0 < 0 || i1 <= i0 + 4) return NaN;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  const m = i1 - i0 + 1;
  for (let i = i0; i <= i1; i++) {
    const t = i / fs;
    sx += t; sy += edcDb[i]; sxx += t * t; sxy += t * edcDb[i];
  }
  const slope = (m * sxy - sx * sy) / (m * sxx - sx * sx);
  return slope < 0 ? -60 / slope : NaN;
}

export function analyze(ir: Float32Array, fs: number, fHi: number): Metrics {
  const n = ir.length;
  let peak = 0;
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(ir[i]));
  let on = 0;
  if (peak > 0) while (on < n && Math.abs(ir[on]) < 0.25 * peak) on++;
  on = Math.max(0, on - Math.round(0.001 * fs));

  // Schroeder backward integration
  const edc = new Float64Array(n);
  let acc = 0;
  for (let i = n - 1; i >= 0; i--) {
    acc += ir[i] * ir[i];
    edc[i] = acc;
  }
  const total = edc[on] || 1e-30;
  const edcDb = new Float64Array(n - on);
  for (let i = on; i < n; i++) edcDb[i - on] = 10 * Math.log10(Math.max(edc[i] / total, 1e-12));

  let rtRange = 20;
  let rt60 = fitDecay(edcDb, fs, -5, -25);
  if (!isFinite(rt60)) { rt60 = fitDecay(edcDb, fs, -5, -15); rtRange = 10; }
  if (!isFinite(rt60)) rtRange = 0;
  const edt = fitDecay(edcDb, fs, -0.5, -10.5);

  const n50 = Math.min(n, on + Math.round(0.05 * fs));
  const late = edc[n50] ?? 0;
  const early = total - late;
  const c50 = late <= total * 1e-6 ? 30 : Math.max(-30, 10 * Math.log10(early / late));

  const msStep = fs / 1000;
  const edcOut = new Float32Array(Math.floor((n - on) / msStep));
  for (let i = 0; i < edcOut.length; i++) edcOut[i] = edcDb[Math.floor(i * msStep)];

  const { respF, respDb } = response(ir, fs, fHi);
  const { modes, bassDev } = findModes(respF, respDb);
  const flutter = findFlutter(ir, fs, on, rt60);

  return {
    rt60, rtRange, edt, c50, onset: on / fs, duration: n / fs,
    edc: edcOut, respF, respDb, modes, bassDev, flutter,
  };
}

/** Magnitude response, 1/12-octave power smoothing, 24 points per octave, median at 0 dB. */
function response(ir: Float32Array, fs: number, fHi: number): { respF: Float32Array; respDb: Float32Array } {
  const n = nextPow2(ir.length);
  const re = new Float64Array(n), im = new Float64Array(n);
  re.set(ir);
  fft(re, im);
  const top = 0.85 * fHi;
  const pts = Math.max(2, Math.floor(24 * Math.log2(top / 45)));
  const respF = new Float32Array(pts), respDb = new Float32Array(pts);
  const hw = Math.pow(2, 1 / 24);
  for (let j = 0; j < pts; j++) {
    const f = 45 * Math.pow(2, j / 24);
    const k0 = Math.max(1, Math.floor(((f / hw) * n) / fs));
    const k1 = Math.max(k0, Math.ceil((f * hw * n) / fs));
    let s = 0;
    for (let k = k0; k <= k1; k++) s += re[k] * re[k] + im[k] * im[k];
    respF[j] = f;
    respDb[j] = 10 * Math.log10(s / (k1 - k0 + 1) + 1e-30);
  }
  const med = Float32Array.from(respDb).sort()[pts >> 1];
  for (let j = 0; j < pts; j++) respDb[j] -= med;
  return { respF, respDb };
}

function findModes(f: Float32Array, db: Float32Array): { modes: Mode[]; bassDev: number } {
  let hi = 0;
  while (hi < f.length && f[hi] <= 300) hi++;
  let mean = 0;
  for (let i = 0; i < hi; i++) mean += db[i];
  mean /= Math.max(1, hi);
  let v = 0;
  for (let i = 0; i < hi; i++) v += (db[i] - mean) * (db[i] - mean);
  const bassDev = Math.sqrt(v / Math.max(1, hi));
  const modes: (Mode & { prom: number })[] = [];
  for (let i = 1; i < hi - 1; i++) {
    if (db[i] <= db[i - 1] || db[i] < db[i + 1]) continue;
    // prominence against the octave around it
    let base = 0, cnt = 0;
    for (let j = Math.max(0, i - 12); j <= Math.min(f.length - 1, i + 12); j++) { base += db[j]; cnt++; }
    const prom = db[i] - base / cnt;
    if (prom >= 4) modes.push({ f: f[i], db: db[i], prom });
  }
  modes.sort((a, b) => b.prom - a.prom);
  return { modes: modes.slice(0, 6).sort((a, b) => a.f - b.f).map(({ f, db }) => ({ f, db })), bassDev };
}

/**
 * Flutter echo: a reflection that keeps coming back at a fixed interval. We flatten
 * the decay, then look for a dominant period in the envelope's autocorrelation.
 */
function findFlutter(ir: Float32Array, fs: number, on: number, rt60: number): Flutter {
  const bin = Math.max(1, Math.round(fs * 0.0005));
  const start = on + Math.round(0.012 * fs);
  const span = Math.min(isFinite(rt60) ? rt60 * 0.6 : 0.4, 0.45);
  const m = Math.floor(Math.min(ir.length - start, span * fs) / bin);
  const none = { strength: 0, periodMs: 0, spacing: 0 };
  if (m < 160) return none;
  const k = isFinite(rt60) ? 6.908 / rt60 : 0; // amplitude decay rate
  const env = new Float64Array(m);
  let mean = 0;
  for (let j = 0; j < m; j++) {
    let s = 0;
    for (let i = 0; i < bin; i++) { const x = ir[start + j * bin + i]; s += x * x; }
    env[j] = Math.sqrt(s) * Math.exp((k * j * bin) / fs);
    mean += env[j];
  }
  mean /= m;
  let r0 = 0;
  for (let j = 0; j < m; j++) { env[j] -= mean; r0 += env[j] * env[j]; }
  if (r0 <= 0) return none;
  let best = 0, bestLag = 0;
  const lagMin = 6, lagMax = Math.min(120, m >> 2); // 3 ms … 60 ms
  let prev = Infinity;
  let rising = false;
  for (let lag = lagMin; lag <= lagMax; lag++) {
    let r = 0;
    for (let j = 0; j + lag < m; j++) r += env[j] * env[j + lag];
    r /= r0;
    if (r > prev) rising = true; // only accept peaks after the first dip
    if (rising && r > best) { best = r; bestLag = lag; }
    prev = r;
  }
  const period = (bestLag * bin) / fs;
  return { strength: Math.max(0, best), periodMs: period * 1000, spacing: (C * period) / 2 };
}
