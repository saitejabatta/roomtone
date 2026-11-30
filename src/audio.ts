// Listening. The simulated impulse response becomes a stereo convolution reverb.
// Below fHi it is the wave solve itself, one response per ear. Above fHi, where
// the grid cannot follow, the direct sound is a plain impulse and the tail is
// noise shaped by the simulated decay — an extension, not a simulation.

import type { Measurement } from './core/measure';

export type SoundKey = 'clap' | 'drums' | 'guitar' | 'voice' | 'file';
export type ListenMode = 'dry' | 'room' | 'ref';

const SR_FALLBACK = 48000;

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- dry source material, synthesised so nothing has to be downloaded ----

function synthClap(sr: number): Float32Array {
  const out = new Float32Array(Math.round(sr * 2.4));
  const r = rng(11);
  for (const at of [0.05, 1.25]) {
    for (const [off, g] of [[0, 0.7], [0.011, 0.85], [0.021, 1]] as const) {
      let lp = 0, bp = 0;
      const start = Math.round((at + off) * sr);
      for (let i = 0; i < sr * 0.12; i++) {
        const n = r() * 2 - 1;
        lp += 0.35 * (n - lp); // tame the top
        bp += 0.08 * (lp - bp); // and take the bottom out
        out[start + i] += (lp - bp) * g * Math.exp(-i / (sr * (off === 0.021 ? 0.018 : 0.004)));
      }
    }
  }
  return out;
}

function synthDrums(sr: number): Float32Array {
  const beat = 60 / 96;
  const out = new Float32Array(Math.round(sr * beat * 8));
  const r = rng(5);
  const kick = (t: number): void => {
    const s = Math.round(t * sr);
    let ph = 0;
    for (let i = 0; i < sr * 0.32; i++) {
      const tt = i / sr;
      ph += (2 * Math.PI * (46 + 110 * Math.exp(-tt * 28))) / sr;
      out[s + i] += Math.sin(ph) * Math.exp(-tt * 9) * 0.95;
    }
  };
  const snare = (t: number): void => {
    const s = Math.round(t * sr);
    let hp = 0, last = 0;
    for (let i = 0; i < sr * 0.22; i++) {
      const tt = i / sr;
      const n = r() * 2 - 1;
      hp = 0.82 * (hp + n - last); last = n;
      out[s + i] += hp * Math.exp(-tt * 22) * 0.5 + Math.sin(2 * Math.PI * 190 * tt) * Math.exp(-tt * 30) * 0.4;
    }
  };
  const hat = (t: number, g: number): void => {
    const s = Math.round(t * sr);
    let hp = 0, last = 0;
    for (let i = 0; i < sr * 0.05; i++) {
      const n = r() * 2 - 1;
      hp = 0.5 * (hp + n - last); last = n;
      if (s + i < out.length) out[s + i] += hp * Math.exp(-i / (sr * 0.012)) * g;
    }
  };
  for (let bar = 0; bar < 2; bar++) {
    const b = bar * 4 * beat;
    kick(b); kick(b + 2.5 * beat); if (bar) kick(b + 1.75 * beat);
    snare(b + beat); snare(b + 3 * beat);
    for (let k = 0; k < 8; k++) hat(b + k * beat * 0.5, k % 2 ? 0.16 : 0.28);
  }
  return out;
}

function synthGuitar(sr: number): Float32Array {
  const step = 0.3;
  const notes = [110, 164.8, 220, 261.6, 329.6, 261.6, 220, 164.8, 87.3, 130.8, 174.6, 220, 261.6, 220, 174.6, 130.8];
  const out = new Float32Array(Math.round(sr * step * notes.length));
  const r = rng(3);
  notes.forEach((f, k) => {
    const n = Math.round(sr / f);
    const buf = new Float32Array(n);
    for (let i = 0; i < n; i++) buf[i] = r() * 2 - 1;
    // soften the pick
    for (let pass = 0; pass < 3; pass++) for (let i = 1; i < n; i++) buf[i] = 0.5 * (buf[i] + buf[i - 1]);
    const start = Math.round(k * step * sr);
    let idx = 0;
    const len = Math.round(sr * 1.6);
    for (let i = 0; i < len; i++) {
      const nxt = (idx + 1) % n;
      const v = buf[idx];
      buf[idx] = 0.996 * 0.5 * (buf[idx] + buf[nxt]);
      idx = nxt;
      out[(start + i) % out.length] += v * 0.5 * Math.min(1, (len - i) / (sr * 0.2));
    }
  });
  return out;
}

export class AudioEngine {
  ctx: AudioContext | null = null;
  private srcNode: AudioBufferSourceNode | null = null;
  private dry!: GainNode;
  private wet: Record<'room' | 'ref', GainNode> = {} as never;
  private conv: Record<'room' | 'ref', ConvolverNode> = {} as never;
  private analyser!: AnalyserNode;
  private buffers = new Map<SoundKey, AudioBuffer>();
  private recorder: MediaRecorder | null = null;
  private built: Record<'room' | 'ref', Measurement | null> = { room: null, ref: null };
  mode: ListenMode = 'room';
  playing: SoundKey | null = null;

  /** Must be called from a user gesture. */
  async ensure(): Promise<AudioContext> {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') await this.ctx.resume();
      return this.ctx;
    }
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) throw new Error('This browser has no Web Audio support.');
    const ctx = new Ctor();
    this.ctx = ctx;
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -6; limiter.knee.value = 6; limiter.ratio.value = 12;
    limiter.attack.value = 0.003; limiter.release.value = 0.2;
    const master = ctx.createGain();
    master.gain.value = 0.55;
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    master.connect(limiter).connect(this.analyser).connect(ctx.destination);
    this.dry = ctx.createGain();
    this.dry.connect(master);
    for (const k of ['room', 'ref'] as const) {
      this.conv[k] = ctx.createConvolver();
      this.conv[k].normalize = false;
      this.wet[k] = ctx.createGain();
      this.conv[k].connect(this.wet[k]).connect(master);
    }
    this.applyMode(0);
    return ctx;
  }

  private buffer(key: SoundKey): AudioBuffer | null {
    const ctx = this.ctx!;
    const hit = this.buffers.get(key);
    if (hit) return hit;
    const make = { clap: synthClap, drums: synthDrums, guitar: synthGuitar }[key as 'clap'];
    if (!make) return null;
    const data = make(ctx.sampleRate);
    const buf = ctx.createBuffer(1, data.length, ctx.sampleRate);
    buf.copyToChannel(data as Float32Array<ArrayBuffer>, 0);
    this.buffers.set(key, buf);
    return buf;
  }

  has(key: SoundKey): boolean {
    return key === 'clap' || key === 'drums' || key === 'guitar' || this.buffers.has(key);
  }

  async play(key: SoundKey): Promise<void> {
    const ctx = await this.ensure();
    const buf = this.buffer(key);
    if (!buf) throw new Error('Nothing recorded yet.');
    this.stop();
    const n = ctx.createBufferSource();
    n.buffer = buf;
    n.loop = true;
    n.connect(this.dry);
    n.connect(this.conv.room);
    n.connect(this.conv.ref);
    n.start();
    this.srcNode = n;
    this.playing = key;
  }

  stop(): void {
    try { this.srcNode?.stop(); } catch { /* already stopped */ }
    this.srcNode?.disconnect();
    this.srcNode = null;
    this.playing = null;
  }

  setMode(mode: ListenMode): void {
    this.mode = mode;
    this.applyMode(0.07);
  }

  private applyMode(fade: number): void {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const set = (g: GainNode, on: boolean): void => {
      g.gain.cancelScheduledValues(t);
      g.gain.setTargetAtTime(on ? 1 : 0, t, Math.max(0.001, fade / 3));
    };
    set(this.dry, this.mode === 'dry');
    set(this.wet.room, this.mode === 'room');
    set(this.wet.ref, this.mode === 'ref');
  }

  /** Install a measurement as the reverb for 'room' or 'ref'. Cheap to call repeatedly. */
  async setResponse(which: 'room' | 'ref', m: Measurement | null): Promise<void> {
    if (!this.ctx || this.built[which] === m) return;
    this.built[which] = m;
    if (!m) return;
    const buf = await buildResponse(this.ctx.sampleRate, m);
    if (this.built[which] === m) this.conv[which].buffer = buf;
  }

  // ---- your own sound ----

  get recording(): boolean {
    return this.recorder?.state === 'recording';
  }

  /** Record up to `maxSec` from the microphone. Resolves when the take is ready to play. */
  async record(maxSec = 8): Promise<void> {
    const ctx = await this.ensure();
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Microphone access is not available here.');
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    const rec = new MediaRecorder(stream);
    this.recorder = rec;
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => chunks.push(e.data);
    const done = new Promise<void>((resolve, reject) => {
      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        try {
          const raw = await new Blob(chunks, { type: rec.mimeType }).arrayBuffer();
          this.buffers.set('voice', toMono(ctx, await ctx.decodeAudioData(raw), 12));
          resolve();
        } catch {
          reject(new Error('Could not read that recording.'));
        }
      };
    });
    rec.start();
    window.setTimeout(() => this.stopRecording(), maxSec * 1000);
    return done;
  }

  stopRecording(): void {
    if (this.recorder?.state === 'recording') this.recorder.stop();
  }

  async loadFile(file: File): Promise<void> {
    const ctx = await this.ensure();
    if (file.size > 40 * 1024 * 1024) throw new Error('That file is over 40 MB.');
    let decoded: AudioBuffer;
    try {
      decoded = await ctx.decodeAudioData(await file.arrayBuffer());
    } catch {
      throw new Error('That file is not audio this browser can decode.');
    }
    this.buffers.set('file', toMono(ctx, decoded, 30));
  }

  /** Fill `out` with the current output waveform; returns false when nothing is playing. */
  scope(out: Float32Array<ArrayBuffer>): boolean {
    if (!this.ctx || !this.playing) return false;
    this.analyser.getFloatTimeDomainData(out);
    return true;
  }
}

function toMono(ctx: AudioContext, b: AudioBuffer, maxSec: number): AudioBuffer {
  const len = Math.min(b.length, Math.round(maxSec * b.sampleRate));
  const out = ctx.createBuffer(1, len, b.sampleRate);
  const d = out.getChannelData(0);
  let peak = 1e-6;
  for (let c = 0; c < b.numberOfChannels; c++) {
    const s = b.getChannelData(c);
    for (let i = 0; i < len; i++) d[i] += s[i] / b.numberOfChannels;
  }
  for (let i = 0; i < len; i++) peak = Math.max(peak, Math.abs(d[i]));
  const g = Math.min(8, 0.8 / peak);
  for (let i = 0; i < len; i++) d[i] *= g;
  return out;
}

/**
 * Simulated IR (fs ≈ 12 kHz, band-limited to fHi) → full-rate stereo reverb.
 * Scaled so the direct sound is a unit impulse: "Dry" then means the same source
 * at the same distance with no room around it.
 */
export async function buildResponse(sampleRate: number, m: Measurement): Promise<AudioBuffer> {
  const sr = sampleRate || SR_FALLBACK;
  const n = m.irL.length;
  const outLen = Math.ceil((n / m.fs) * sr) + 64;
  const off = new OfflineAudioContext(2, outLen, sr);
  const low = off.createBuffer(2, n, m.fs);
  const high = off.createBuffer(2, outLen, sr);
  const band = 0.925 * m.fHi - 35; // effective width of the simulated band, Hz
  const rt = isFinite(m.metrics.rt60) ? m.metrics.rt60 : 1.5;
  const hfRate = 13.8 / rt / 6; // highs die ~25% sooner than mids: air and fabric
  const rand = rng(977);
  let directAmp = 0;

  [m.irL, m.irR].forEach((ir, ch) => {
    low.copyToChannel(ir as Float32Array<ArrayBuffer>, ch);
    let peak = 0;
    for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(ir[i]));
    let on = 0;
    while (on < n && Math.abs(ir[on]) < 0.25 * peak) on++;
    // the direct sound: strongest sample within 2 ms of onset
    let at = on;
    const reach = Math.min(n, on + Math.round(0.002 * m.fs));
    for (let i = on; i < reach; i++) if (Math.abs(ir[i]) > Math.abs(ir[at])) at = i;
    const d0 = Math.max(0, at - Math.round(0.001 * m.fs));
    const d1 = Math.min(n, at + Math.round(0.0025 * m.fs));
    let eDirect = 0;
    for (let i = d0; i < d1; i++) eDirect += ir[i] * ir[i];
    // impulse whose spectral density matches the simulated direct pulse
    const amp = Math.sign(ir[at] || 1) * sr * Math.sqrt(eDirect / (m.fs * 2 * band));
    directAmp = Math.max(directAmp, Math.abs(amp));

    // 4 ms energy envelope of the simulated response
    const win = Math.max(1, Math.round(0.004 * m.fs));
    const env = new Float32Array(n);
    let acc = 0;
    for (let i = 0; i < n; i++) {
      acc += ir[i] * ir[i];
      if (i >= win) acc -= ir[i - win] * ir[i - win];
      env[i] = Math.max(0, acc) / win;
    }
    const h = high.getChannelData(ch);
    const tailFrom = d1 + win; // envelope no longer contains the direct pulse
    const k = Math.sqrt(sr / (2 * band));
    for (let j = 0; j < outLen; j++) {
      const i = (j / sr) * m.fs;
      if (i < tailFrom || i >= n - 1) continue;
      const fade = Math.min(1, (i - tailFrom) / (0.002 * m.fs));
      const t = (i - at) / m.fs;
      h[j] = (rand() * 2 - 1) * 1.732 * Math.sqrt(env[i | 0]) * k * fade * Math.exp(-hfRate * t);
    }
    h[Math.round((at / m.fs) * sr)] += amp;
  });

  const a = off.createBufferSource();
  a.buffer = low;
  a.connect(off.destination);
  a.start();
  const b = off.createBufferSource();
  b.buffer = high;
  const hp1 = off.createBiquadFilter();
  const hp2 = off.createBiquadFilter();
  hp1.type = hp2.type = 'highpass';
  hp1.frequency.value = hp2.frequency.value = 0.92 * m.fHi;
  hp1.Q.value = 0.541; hp2.Q.value = 1.307; // 4th-order Butterworth
  b.connect(hp1).connect(hp2).connect(off.destination);
  b.start();

  const out = await off.startRendering();
  const g = directAmp > 0 ? 1 / directAmp : 0;
  for (let ch = 0; ch < 2; ch++) {
    const d = out.getChannelData(ch);
    for (let i = 0; i < d.length; i++) d[i] *= g;
  }
  return out;
}
