// The drawing: plan rendering, the live wave field, and the editing tools.

import type { Segment } from '../core/advisor';
import { PULSE_TAU, Solver } from '../core/fdtd';
import { AIR, MATERIALS, OPEN } from '../core/materials';
import { brush, clonePlan, fillRect, nearestAir, roomStats, sigmaOf, strokeLine, strokeRect, type Plan, type Pt } from '../core/plan';
import { $, emit, on, type State } from '../state';

const INK = '#1a1d36';
const RED = [226, 67, 43];
const BLUE = [40, 72, 208];

export interface StageHooks {
  beginEdit(): void; // snapshot for undo
  commitEdit(): void; // geometry changed
  pointsMoved(): void;
  tapped(): void;
}

export interface AdvisorOverlay {
  shortlist: Segment[];
  tested: number; // how many of the shortlist are done
  chosen: Segment[];
}

/** Live-view excitation: a Ricker pulse a little broader than the measurement one, so rings read clearly. */
const VIS_TAU = PULSE_TAU * 1.5;
const VIS_DELAY = Math.round(VIS_TAU * 6.5);
const VIS_LEN = 2 * VIS_DELAY + 1;
const visGauss = (n: number): number => Math.exp(-0.5 * ((n - VIS_DELAY) / VIS_TAU) ** 2);
const PULSE_REF = 0.09; // wavefront amplitude one metre from a live-view pulse
const visPulse = (n: number): number => -(visGauss(n + 1) - 2 * visGauss(n) + visGauss(n - 1)) * VIS_TAU * VIS_TAU;

export class Stage {
  private canvas = $<HTMLCanvasElement>('plan');
  private box = $('planbox');
  private wrap = $('wrap');
  private hSrc = $<HTMLButtonElement>('h-src');
  private hLis = $<HTMLButtonElement>('h-lis');
  private ctx = this.canvas.getContext('2d')!;
  private field = document.createElement('canvas');
  private fctx = this.field.getContext('2d')!;
  private img: ImageData;
  private stat = document.createElement('canvas');
  private map = document.createElement('canvas'); // clarity map
  private sim: Solver;
  private cs = 4; // CSS px per cell
  private dpr = 1;
  // the part of the sheet on screen, in cells
  private vx = 0;
  private vy = 0;
  private vw = 220;
  private vh = 160;
  zoom: 'room' | 'sheet' = 'room';
  private pulses: { i: number; n: number }[] = [];
  private env = 0;
  private quiet = 0; // frames since the field went silent
  private sincePing = 0; // frames since the last pulse was dropped
  private lut = new Uint8ClampedArray(512);
  private preview: { kind: 'line' | 'rect' | 'fill'; a: Pt; b: Pt } | null = null;
  private drag: { a: Pt; last: Pt } | null = null;
  private toneStep = 0;
  private toneTarget = 0;
  private seatAcc = 0;
  private roomAcc = 0;
  private seatN = 0;
  private samples: number[] = [];
  private reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  advisor: AdvisorOverlay | null = null;
  seatLevel = NaN; // dB, listener vs room average in the standing-wave view

  constructor(private s: State, private hooks: StageHooks) {
    const p = s.plan;
    this.field.width = this.map.width = p.w;
    this.field.height = this.map.height = p.h;
    this.img = this.fctx.createImageData(p.w, p.h);
    // index 255 = the loudest thing on screen; the curve is compressive so faint late reflections still print
    for (let i = 0; i < 512; i++) this.lut[i] = 238 * (1 - Math.exp(-2.3 * Math.pow(i / 255, 0.85)));
    this.sim = new Solver({ w: p.w, h: p.h, dx: p.dx, mat: p.mat, sigma: sigmaOf(p) });
    this.hSrc.dataset.tag = 'source';
    this.hLis.dataset.tag = 'listener';

    new ResizeObserver(() => this.resize()).observe(this.wrap);
    this.bindPointer();
    this.bindHandle(this.hSrc, 'src');
    this.bindHandle(this.hLis, 'lis');

    on('plan', () => this.planChanged());
    on('points', () => { this.placeHandles(); this.pickSamples(); });
    on('measurement', () => this.paintClarity());
    on('view', () => { this.resetTone(); this.env = 0; });
    on('freq', () => this.resetTone());
    on('tool', () => { this.box.dataset.tool = this.s.tool; });
    this.box.dataset.tool = s.tool;

    this.resize();
    this.pickSamples();
    requestAnimationFrame(() => this.frame());
  }

  // ---- geometry ----

  private resize(): void {
    const r = this.wrap.getBoundingClientRect();
    const pad = parseFloat(getComputedStyle(this.wrap).paddingLeft) * 2;
    const narrow = window.matchMedia('(max-width: 760px)').matches;
    const cw = Math.floor(Math.max(200, r.width - pad));
    const ch = Math.floor(narrow ? Math.min(cw * 0.8, window.innerHeight * 0.62) : Math.max(160, r.height - pad));
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.style.width = `${cw}px`;
    this.canvas.style.height = `${ch}px`;
    this.canvas.width = this.stat.width = Math.round(cw * this.dpr);
    this.canvas.height = this.stat.height = Math.round(ch * this.dpr);
    this.refit();
  }

  /** Bounding box of everything drawn, plus the source and listener. */
  private contentBox(): { x0: number; y0: number; x1: number; y1: number } | null {
    const p = this.s.plan;
    let x0 = p.w, y0 = p.h, x1 = -1, y1 = -1;
    for (let y = 1; y < p.h - 1; y++) {
      for (let x = 1; x < p.w - 1; x++) {
        if (p.mat[y * p.w + x] === AIR) continue;
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
    }
    if (x1 < 0) return null;
    for (const q of [p.src, p.lis]) {
      x0 = Math.min(x0, q.x); x1 = Math.max(x1, q.x);
      y0 = Math.min(y0, q.y); y1 = Math.max(y1, q.y);
    }
    return { x0, y0, x1: x1 + 1, y1: y1 + 1 };
  }

  /** Choose what part of the sheet to show, then redraw everything that depends on it. */
  refit(): void {
    const p = this.s.plan;
    const cw = this.canvas.clientWidth || 200, ch = this.canvas.clientHeight || 160;
    const aspect = cw / ch;
    const box = this.zoom === 'room' ? this.contentBox() : null;
    const margin = 20;
    let x0 = box ? box.x0 - margin : 0, y0 = box ? box.y0 - margin : 0;
    let w = box ? box.x1 - box.x0 + 2 * margin : p.w, h = box ? box.y1 - box.y0 + 2 * margin : p.h;
    if (w / h < aspect) { x0 -= (h * aspect - w) / 2; w = h * aspect; } else { y0 -= (w / aspect - h) / 2; h = w / aspect; }
    // stay on the sheet where the sheet is big enough, otherwise centre it
    x0 = w <= p.w ? Math.max(0, Math.min(p.w - w, x0)) : (p.w - w) / 2;
    y0 = h <= p.h ? Math.max(0, Math.min(p.h - h, y0)) : (p.h - h) / 2;
    this.vx = x0; this.vy = y0; this.vw = w; this.vh = h;
    this.cs = cw / w;
    this.paintStatic();
    this.placeHandles();
  }

  private planChanged(): void {
    const p = this.s.plan;
    this.sim.configure(p.mat, sigmaOf(p));
    // an undo or a new room can put content outside the current view
    const b = this.contentBox();
    const out = b && (b.x0 < this.vx || b.y0 < this.vy || b.x1 > this.vx + this.vw || b.y1 > this.vy + this.vh);
    if (out) this.refit();
    else { this.paintStatic(); this.placeHandles(); }
    this.pickSamples();
    this.resetTone();
    // start the wave view afresh in the new geometry rather than leaving a severed wavefront behind
    if (this.s.view === 'waves') {
      this.sim.reset();
      this.pulses = [];
      if (this.s.autoPing && !this.reduced) this.ping();
    }
  }

  private placeHandles(): void {
    const { src, lis } = this.s.plan;
    const put = (el: HTMLElement, pt: Pt): void => {
      el.style.left = `${(pt.x + 0.5 - this.vx) * this.cs}px`;
      el.style.top = `${(pt.y + 0.5 - this.vy) * this.cs}px`;
    };
    put(this.hSrc, src);
    put(this.hLis, lis);
    const ang = (Math.atan2(src.y - lis.y, src.x - lis.x) * 180) / Math.PI + 90;
    this.hLis.querySelector<SVGGElement>('#head')!.setAttribute('transform', `rotate(${ang.toFixed(1)} 16 16)`);
  }

  /** A sparse set of air cells for cheap whole-room level estimates. */
  private pickSamples(): void {
    const p = this.s.plan;
    this.samples = [];
    for (let y = 3; y < p.h - 3; y += 5) {
      for (let x = 3; x < p.w - 3; x += 5) {
        const i = y * p.w + x;
        if (p.mat[i] === AIR) this.samples.push(i);
      }
    }
  }

  private cellAt(ev: PointerEvent): Pt {
    const r = this.canvas.getBoundingClientRect();
    const p = this.s.plan;
    return {
      x: Math.max(1, Math.min(p.w - 2, Math.floor(this.vx + (ev.clientX - r.left) / this.cs))),
      y: Math.max(1, Math.min(p.h - 2, Math.floor(this.vy + (ev.clientY - r.top) / this.cs))),
    };
  }

  // ---- pulses ----

  ping(at?: Pt): void {
    const p = this.s.plan;
    const pt = nearestAir(p, at ?? p.src);
    this.pulses.push({ i: pt.y * p.w + pt.x, n: 0 });
    this.quiet = 0;
    this.sincePing = 0;
  }

  private resetTone(): void {
    this.toneStep = 0;
    this.toneTarget = 0;
    this.seatAcc = this.roomAcc = this.seatN = 0;
    this.seatLevel = NaN;
    if (this.s.view === 'modes') this.sim.reset();
  }

  // ---- editing ----

  private bindPointer(): void {
    const c = this.canvas;
    const snap = (a: Pt, b: Pt): Pt => {
      const dx = Math.abs(b.x - a.x), dy = Math.abs(b.y - a.y);
      if (dx > 3 * dy) return { x: b.x, y: a.y };
      if (dy > 3 * dx) return { x: a.x, y: b.y };
      return b;
    };
    c.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      const pt = this.cellAt(ev);
      const tool = this.s.tool;
      if (tool === 'tap') {
        if (this.s.view === 'waves') this.ping(pt);
        this.hooks.tapped();
        return;
      }
      capture(c, ev);
      this.drag = { a: pt, last: pt };
      if (tool === 'paint' || tool === 'erase') {
        this.hooks.beginEdit();
        this.dab(pt, pt);
      } else {
        this.preview = { kind: tool === 'wall' ? 'line' : tool === 'room' ? 'rect' : 'fill', a: pt, b: pt };
      }
    });
    c.addEventListener('pointermove', (ev) => {
      if (!this.drag) return;
      const pt = this.cellAt(ev);
      if (this.preview) this.preview.b = this.preview.kind === 'line' ? snap(this.drag.a, pt) : pt;
      else this.dab(this.drag.last, pt);
      this.drag.last = pt;
    });
    const finish = (ev: PointerEvent, cancelled: boolean): void => {
      if (!this.drag) return;
      if (c.hasPointerCapture(ev.pointerId)) c.releasePointerCapture(ev.pointerId);
      const pv = this.preview;
      this.drag = null;
      this.preview = null;
      if (pv) {
        const tiny = Math.abs(pv.a.x - pv.b.x) + Math.abs(pv.a.y - pv.b.y) < 2;
        if (cancelled || (tiny && pv.kind !== 'fill')) return;
        this.hooks.beginEdit();
        const p = this.s.plan;
        const m = this.s.material;
        if (pv.kind === 'line') strokeLine(p, pv.a.x, pv.a.y, pv.b.x, pv.b.y, m);
        else if (pv.kind === 'rect') strokeRect(p, pv.a.x, pv.a.y, pv.b.x, pv.b.y, m);
        else fillRect(p, pv.a.x, pv.a.y, pv.b.x, pv.b.y, m);
      }
      this.keepPointsInAir();
      this.hooks.commitEdit();
    };
    c.addEventListener('pointerup', (ev) => finish(ev, false));
    c.addEventListener('pointercancel', (ev) => finish(ev, true));
  }

  private dab(a: Pt, b: Pt): void {
    const p = this.s.plan;
    const erase = this.s.tool === 'erase';
    const n = Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y), 1);
    for (let k = 0; k <= n; k++) {
      const x = Math.round(a.x + ((b.x - a.x) * k) / n), y = Math.round(a.y + ((b.y - a.y) * k) / n);
      brush(p, x, y, erase ? 3 : 2, erase ? AIR : this.s.material, !erase);
    }
    // live feedback while the stroke is in progress; measurement waits for pointer-up
    this.sim.configure(p.mat, sigmaOf(p));
    this.paintStatic();
  }

  private keepPointsInAir(): void {
    const p = this.s.plan;
    p.src = nearestAir(p, p.src);
    p.lis = nearestAir(p, p.lis);
  }

  private bindHandle(el: HTMLButtonElement, which: 'src' | 'lis'): void {
    let active = false;
    const move = (pt: Pt): void => {
      const p = this.s.plan;
      const q = nearestAir(p, pt);
      if (q.x === p[which].x && q.y === p[which].y) return;
      p[which] = q;
      emit('points');
    };
    el.addEventListener('pointerdown', (ev) => {
      active = true;
      capture(el, ev);
      ev.preventDefault();
      el.focus();
    });
    el.addEventListener('pointermove', (ev) => { if (active) move(this.cellAt(ev)); });
    const end = (ev: PointerEvent): void => {
      if (!active) return;
      active = false;
      if (el.hasPointerCapture(ev.pointerId)) el.releasePointerCapture(ev.pointerId);
      this.hooks.pointsMoved();
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('keydown', (ev) => {
      const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[ev.key];
      if (!d) return;
      ev.preventDefault();
      const k = ev.shiftKey ? 5 : 1;
      const p = this.s.plan;
      move({ x: p[which].x + d[0] * k, y: p[which].y + d[1] * k });
      this.hooks.pointsMoved();
    });
  }

  // ---- static layer: grid, walls, dimensions, title block ----

  private paintStatic(): void {
    const p = this.s.plan;
    const c = this.stat.getContext('2d')!;
    const k = this.dpr * this.cs;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, this.stat.width, this.stat.height);

    // the sheet, and its metre grid
    c.setTransform(k, 0, 0, k, -this.vx * k, -this.vy * k);
    c.fillStyle = 'rgba(255,253,247,0.55)';
    c.fillRect(0, 0, p.w, p.h);
    c.lineWidth = 1 / k;
    c.strokeStyle = 'rgba(26,29,54,0.09)';
    c.beginPath();
    const m = 1 / p.dx;
    for (let x = m; x < p.w; x += m) { c.moveTo(x, 0); c.lineTo(x, p.h); }
    for (let y = m; y < p.h; y += m) { c.moveTo(0, y); c.lineTo(p.w, y); }
    c.stroke();

    // surfaces, one run-length pass per material
    for (const mat of MATERIALS) {
      c.beginPath();
      for (let y = 1; y < p.h - 1; y++) {
        let x = 1;
        while (x < p.w - 1) {
          if (p.mat[y * p.w + x] !== mat.id) { x++; continue; }
          const x0 = x;
          while (x < p.w - 1 && p.mat[y * p.w + x] === mat.id) x++;
          c.rect(x0, y, x - x0, 1);
        }
      }
      if (mat.id === OPEN) {
        c.fillStyle = 'rgba(26,29,54,0.10)';
      } else {
        c.fillStyle = mat.color;
      }
      c.fill();
    }

    // dimensions of the room the source is in
    const st = roomStats(p);
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    c.fillStyle = INK;
    c.strokeStyle = INK;
    c.lineWidth = 1;
    c.font = `500 10px 'IBM Plex Mono', ui-monospace, monospace`;
    c.textBaseline = 'middle';
    if (st.area > 0.5 && st.enclosed) {
      const { x0, y0, x1, y1 } = st.bbox;
      const cs = this.cs;
      const px = (x: number): number => (x - this.vx) * cs, py = (y: number): number => (y - this.vy) * cs;
      const top = Math.max(12, py(y0 - 3) - 12), left = Math.max(12, px(x0 - 3) - 12);
      const ax = px(x0), bx = px(x1 + 1), ay = py(y0), by = py(y1 + 1);
      c.beginPath();
      c.moveTo(ax, top); c.lineTo(bx, top);
      c.moveTo(ax, top - 4); c.lineTo(ax, top + 4);
      c.moveTo(bx, top - 4); c.lineTo(bx, top + 4);
      c.moveTo(left, ay); c.lineTo(left, by);
      c.moveTo(left - 4, ay); c.lineTo(left + 4, ay);
      c.moveTo(left - 4, by); c.lineTo(left + 4, by);
      c.stroke();
      const label = (text: string, x: number, y: number, rot: boolean): void => {
        c.save();
        c.translate(x, y);
        if (rot) c.rotate(-Math.PI / 2);
        const w = c.measureText(text).width + 8;
        c.fillStyle = '#f4efe5';
        c.fillRect(-w / 2, -7, w, 14);
        c.fillStyle = INK;
        c.textAlign = 'center';
        c.fillText(text, 0, 0.5);
        c.restore();
      };
      label(`${st.width.toFixed(2)} m`, (ax + bx) / 2, top, false);
      label(`${st.depth.toFixed(2)} m`, left, (ay + by) / 2, true);
    }

    // title block and scale
    const W = this.stat.width / this.dpr, H = this.stat.height / this.dpr;
    if (W > 520) {
      c.textAlign = 'right';
      c.fillStyle = 'rgba(26,29,54,0.55)';
      c.font = `500 9px 'IBM Plex Mono', ui-monospace, monospace`;
      c.fillText(`PLAN AT EAR HEIGHT  ·  GRID 1 M  ·  CELL ${(p.dx * 100).toFixed(0)} CM`, W - 10, H - 11);
      c.textAlign = 'left';
      const bar = this.cs / p.dx; // one metre in px
      c.fillStyle = INK;
      c.fillRect(10, H - 13, bar, 3);
      c.fillRect(10 + bar, H - 13, bar, 1);
      c.fillRect(10 + 2 * bar - 1, H - 15, 1, 5);
      c.fillStyle = 'rgba(26,29,54,0.55)';
      c.fillText('0        1        2 m', 10, H - 22);
    }
  }

  // ---- clarity map ----

  private paintClarity(): void {
    const m = this.s.measurement;
    const c = this.map.getContext('2d')!;
    c.clearRect(0, 0, this.map.width, this.map.height);
    if (!m) return;
    const im = c.createImageData(m.w, m.h);
    const stops = [[226, 67, 43], [227, 179, 65], [46, 122, 87]];
    for (let i = 0; i < m.clarity.length; i++) {
      const v = m.clarity[i];
      if (!isFinite(v)) continue;
      const t = Math.max(0, Math.min(1, (v + 6) / 18)) * 2; // −6 dB … +12 dB
      const a = stops[Math.min(1, t | 0)], b = stops[Math.min(1, t | 0) + 1];
      const f = t - Math.min(1, t | 0);
      im.data[4 * i] = a[0] + (b[0] - a[0]) * f;
      im.data[4 * i + 1] = a[1] + (b[1] - a[1]) * f;
      im.data[4 * i + 2] = a[2] + (b[2] - a[2]) * f;
      im.data[4 * i + 3] = 215;
      // contour line wherever the 2 dB band changes towards the right or below
      const band = Math.floor(v / 2);
      const r = m.clarity[i + 1], d = m.clarity[i + m.w];
      if ((isFinite(r) && Math.floor(r / 2) !== band) || (isFinite(d) && Math.floor(d / 2) !== band)) {
        im.data[4 * i] = 26; im.data[4 * i + 1] = 29; im.data[4 * i + 2] = 54; im.data[4 * i + 3] = 150;
      }
    }
    c.putImageData(im, 0, 0);
  }

  // ---- per frame ----

  private loopFrames(): number {
    return 1100 / this.s.speed;
  }

  private advance(): void {
    const s = this.s, p = s.plan, sim = this.sim;
    if (s.view === 'waves') {
      // "Pulse on repeat": start over once the room has gone quiet, or after ~0.2 s of
      // simulated sound, whichever comes first, so the loop stays readable in a live room.
      this.sincePing++;
      if (s.autoPing && !this.reduced && !this.drag && this.pulses.length === 0) {
        const over = this.sincePing > this.loopFrames();
        if (over) sim.reset();
        if (over || this.quiet > 40) this.ping();
      }
      const steps = s.speed;
      for (let k = 0; k < steps; k++) {
        sim.step();
        for (const pl of this.pulses) {
          if (sim.isAir(pl.i)) sim.p[pl.i] += visPulse(pl.n);
          pl.n++;
        }
        if (this.pulses.length && this.pulses[0].n >= VIS_LEN) this.pulses = this.pulses.filter((q) => q.n < VIS_LEN);
      }
    } else if (s.view === 'modes') {
      // Stroboscope: run whole periods as fast as the frame allows, plus 1/90 of a
      // period, so the pattern settles quickly but appears to breathe slowly.
      const period = sim.fs / s.freq;
      const src = nearestAir(p, p.src);
      const lis = nearestAir(p, p.lis);
      const iS = src.y * p.w + src.x, iL = lis.y * p.w + lis.x;
      const w = (2 * Math.PI * s.freq) / sim.fs;
      const t0 = performance.now();
      this.toneTarget += 1 / 90;
      let first = true;
      while (first || performance.now() - t0 < 7) {
        const until = Math.round(this.toneTarget * period);
        while (this.toneStep < until) {
          const ramp = Math.min(1, this.toneStep / (3 * period));
          sim.step(iS, 0.08 * ramp * Math.sin(w * this.toneStep));
          this.toneStep++;
          if ((this.toneStep & 3) === 0) {
            this.seatAcc += sim.p[iL] ** 2;
            let e = 0;
            for (const i of this.samples) e += sim.p[i] ** 2;
            this.roomAcc += e / Math.max(1, this.samples.length);
            this.seatN++;
          }
        }
        this.toneTarget += 1;
        first = false;
      }
      this.toneTarget -= 1;
      if (this.seatN > (period * 6) / 4) {
        this.seatLevel = 10 * Math.log10((this.seatAcc + 1e-30) / (this.roomAcc + 1e-30));
        this.seatAcc *= 0.5; this.roomAcc *= 0.5; this.seatN = Math.floor(this.seatN / 2);
      }
    }
  }

  private paintField(): void {
    const { w, h } = this.s.plan;
    const p = this.sim.p;
    // follow the loudest thing on screen so late reflections stay visible
    let peak = 0;
    for (const i of this.samples) { const v = Math.abs(p[i]); if (v > peak) peak = v; }
    // a standing wave passes through zero twice a cycle; hold its level across the dip
    this.env = Math.max(peak, this.env * (this.s.view === 'modes' ? 0.995 : 0.97));
    this.quiet = this.env < 0.004 ? this.quiet + 1 : 0;
    // A tone is shown relative to its own level. A pulse is shown on a fixed scale
    // (255 = a wavefront one metre from the source), so the room visibly dies away.
    const gain = this.s.view === 'modes' ? 255 / Math.max(this.env, 1e-5) : 255 / PULSE_REF;
    const d = this.img.data, lut = this.lut;
    for (let i = 0, j = 0, n = w * h; i < n; i++, j += 4) {
      const v = p[i] * gain;
      if (v > 0) {
        d[j] = RED[0]; d[j + 1] = RED[1]; d[j + 2] = RED[2];
        d[j + 3] = lut[v > 511 ? 511 : v | 0];
      } else {
        d[j] = BLUE[0]; d[j + 1] = BLUE[1]; d[j + 2] = BLUE[2];
        d[j + 3] = lut[v < -511 ? 511 : -v | 0];
      }
    }
    this.fctx.putImageData(this.img, 0, 0);
  }

  private frame(): void {
    requestAnimationFrame(() => this.frame());
    const s = this.s, p = s.plan;
    const c = this.ctx;
    const W = this.canvas.width, H = this.canvas.height;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, W, H);
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = 'high';

    const k = this.dpr * this.cs;
    const cells = (): void => c.setTransform(k, 0, 0, k, -this.vx * k, -this.vy * k);
    cells();
    if (s.view === 'clarity') {
      c.drawImage(this.map, 0, 0);
    } else {
      this.advance();
      this.paintField();
      if (s.view === 'waves' && s.autoPing) c.globalAlpha = Math.max(0, Math.min(1, (this.loopFrames() - this.sincePing) / 24));
      c.drawImage(this.field, 0, 0);
      c.globalAlpha = 1;
    }
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.drawImage(this.stat, 0, 0);
    cells();

    // line of sight
    c.strokeStyle = 'rgba(26,29,54,0.45)';
    c.lineWidth = 1 / k;
    c.setLineDash([4 / this.cs, 4 / this.cs]);
    c.beginPath();
    c.moveTo(p.src.x + 0.5, p.src.y + 0.5);
    c.lineTo(p.lis.x + 0.5, p.lis.y + 0.5);
    c.stroke();
    c.setLineDash([]);

    // shape being drawn
    const pv = this.preview;
    if (pv) {
      const mat = MATERIALS.find((m) => m.id === s.material)!;
      c.globalAlpha = 0.7;
      const tmp = clonePreview(p, pv, s.material);
      c.fillStyle = mat.color;
      for (const r of tmp) c.fillRect(r[0], r[1], r[2], r[3]);
      c.globalAlpha = 1;
      // running dimension
      const len = Math.hypot(pv.b.x - pv.a.x, pv.b.y - pv.a.y) * p.dx;
      const txt = pv.kind === 'line'
        ? `${len.toFixed(2)} m`
        : `${(Math.abs(pv.b.x - pv.a.x) * p.dx).toFixed(2)} × ${(Math.abs(pv.b.y - pv.a.y) * p.dx).toFixed(2)} m`;
      c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      c.font = `500 11px 'IBM Plex Mono', ui-monospace, monospace`;
      const tw = c.measureText(txt).width + 10;
      const tx = (pv.b.x - this.vx) * this.cs + 12, ty = (pv.b.y - this.vy) * this.cs - 14;
      c.fillStyle = INK;
      c.fillRect(tx, ty - 9, tw, 18);
      c.fillStyle = '#f1ece1';
      c.textBaseline = 'middle';
      c.textAlign = 'left';
      c.fillText(txt, tx + 5, ty + 0.5);
      cells();
    }

    // advisor at work
    const adv = this.advisor;
    if (adv) {
      const box = (seg: Segment): [number, number, number, number] => {
        let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
        for (const cell of seg.cells) {
          const x = cell % p.w, y = (cell / p.w) | 0;
          x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
        }
        return [x0, y0, x1 - x0 + 1, y1 - y0 + 1];
      };
      c.lineWidth = 1.5 / this.cs;
      adv.shortlist.forEach((seg, i) => {
        const [x, y, w, h] = box(seg);
        const testing = i === adv.tested;
        c.fillStyle = testing ? 'rgba(217,165,33,0.95)' : i < adv.tested ? 'rgba(217,165,33,0.35)' : 'rgba(241,236,225,0.85)';
        c.strokeStyle = INK;
        c.fillRect(x - 0.6, y - 0.6, w + 1.2, h + 1.2);
        c.strokeRect(x - 0.6, y - 0.6, w + 1.2, h + 1.2);
      });
      for (const seg of adv.chosen) {
        const [x, y, w, h] = box(seg);
        c.fillStyle = '#d9a521';
        c.strokeStyle = INK;
        c.fillRect(x - 0.3, y - 0.3, w + 0.6, h + 0.6);
        c.strokeRect(x - 0.3, y - 0.3, w + 0.6, h + 0.6);
      }
    }
  }
}

/** Pointer capture is a nicety (drags keep tracking outside the element); never let it abort a gesture. */
function capture(el: Element, ev: PointerEvent): void {
  try {
    el.setPointerCapture(ev.pointerId);
  } catch {
    /* pointer already gone, or a synthetic event */
  }
}

/** Rectangles (in cells) that a preview shape would cover, without touching the plan. */
function clonePreview(p: Plan, pv: { kind: 'line' | 'rect' | 'fill'; a: Pt; b: Pt }, m: number): number[][] {
  const tmp = clonePlan(p);
  tmp.mat.fill(0);
  if (pv.kind === 'line') strokeLine(tmp, pv.a.x, pv.a.y, pv.b.x, pv.b.y, m || 1);
  else if (pv.kind === 'rect') strokeRect(tmp, pv.a.x, pv.a.y, pv.b.x, pv.b.y, m || 1);
  else fillRect(tmp, pv.a.x, pv.a.y, pv.b.x, pv.b.y, m || 1);
  const rects: number[][] = [];
  for (let y = 1; y < p.h - 1; y++) {
    let x = 1;
    while (x < p.w - 1) {
      if (tmp.mat[y * p.w + x] === 0) { x++; continue; }
      const x0 = x;
      while (x < p.w - 1 && tmp.mat[y * p.w + x] !== 0) x++;
      rects.push([x0, y, x - x0, 1]);
    }
  }
  return rects;
}
