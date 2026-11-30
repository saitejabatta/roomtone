// The room: a grid of material ids seen from above, plus a source, a listener,
// and what the floor and ceiling are made of.

import { AIR, OPEN, PANEL, alphaOf, CEILINGS, FLOORS, type CeilingKey, type FloorKey } from './materials';
import { C } from './fdtd';

export const GRID_W = 220;
export const GRID_H = 160;
export const DX = 0.04; // metres per cell
export const WALL = 3; // default wall thickness in cells

export interface Pt { x: number; y: number }

export interface Plan {
  w: number;
  h: number;
  dx: number;
  mat: Uint8Array;
  src: Pt;
  lis: Pt;
  ceil: number; // ceiling height, metres
  floor: FloorKey;
  ceiling: CeilingKey;
  name: string;
}

export function blankPlan(name = 'Blank sheet'): Plan {
  const mat = new Uint8Array(GRID_W * GRID_H);
  const p: Plan = {
    w: GRID_W, h: GRID_H, dx: DX, mat,
    src: { x: 70, y: 80 }, lis: { x: 150, y: 80 },
    ceil: 2.5, floor: 'hard', ceiling: 'plaster', name,
  };
  sealBorder(p);
  return p;
}

export function clonePlan(p: Plan): Plan {
  return { ...p, mat: p.mat.slice(), src: { ...p.src }, lis: { ...p.lis } };
}

/** The outermost ring is always an opening: the sheet edge behaves like outdoors. */
export function sealBorder(p: Plan): void {
  const { w, h, mat } = p;
  for (let x = 0; x < w; x++) {
    if (mat[x] === AIR) mat[x] = OPEN;
    if (mat[(h - 1) * w + x] === AIR) mat[(h - 1) * w + x] = OPEN;
  }
  for (let y = 0; y < h; y++) {
    if (mat[y * w] === AIR) mat[y * w] = OPEN;
    if (mat[y * w + w - 1] === AIR) mat[y * w + w - 1] = OPEN;
  }
}

export const sigmaOf = (p: Plan): number =>
  (C * (FLOORS[p.floor].alpha + CEILINGS[p.ceiling].alpha)) / (8 * p.ceil);

// ---- drawing primitives (all coordinates in cells) ----

export function fillRect(p: Plan, x0: number, y0: number, x1: number, y1: number, m: number): void {
  const ax = Math.max(0, Math.min(x0, x1)), bx = Math.min(p.w - 1, Math.max(x0, x1));
  const ay = Math.max(0, Math.min(y0, y1)), by = Math.min(p.h - 1, Math.max(y0, y1));
  for (let y = ay; y <= by; y++) p.mat.fill(m, y * p.w + ax, y * p.w + bx + 1);
  sealBorder(p);
}

export function strokeRect(p: Plan, x0: number, y0: number, x1: number, y1: number, m: number, t = WALL): void {
  const ax = Math.min(x0, x1), bx = Math.max(x0, x1);
  const ay = Math.min(y0, y1), by = Math.max(y0, y1);
  fillRect(p, ax, ay, bx, ay + t - 1, m);
  fillRect(p, ax, by - t + 1, bx, by, m);
  fillRect(p, ax, ay, ax + t - 1, by, m);
  fillRect(p, bx - t + 1, ay, bx, by, m);
}

export function strokeLine(p: Plan, x0: number, y0: number, x1: number, y1: number, m: number, t = WALL): void {
  const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
  const r0 = -Math.floor((t - 1) / 2);
  for (let s = 0; s <= n; s++) {
    const cx = Math.round(x0 + ((x1 - x0) * s) / n);
    const cy = Math.round(y0 + ((y1 - y0) * s) / n);
    fillRect(p, cx + r0, cy + r0, cx + r0 + t - 1, cy + r0 + t - 1, m);
  }
}

/** Brush. With `onlySolid` it repaints existing surfaces and leaves air alone. */
export function brush(p: Plan, cx: number, cy: number, r: number, m: number, onlySolid = false): void {
  for (let y = cy - r; y <= cy + r; y++) {
    for (let x = cx - r; x <= cx + r; x++) {
      if (x < 1 || y < 1 || x >= p.w - 1 || y >= p.h - 1) continue;
      if ((x - cx) * (x - cx) + (y - cy) * (y - cy) > r * r + 1) continue;
      const i = y * p.w + x;
      if (onlySolid && p.mat[i] === AIR) continue;
      p.mat[i] = m;
    }
  }
}

/** Nudge a point to the nearest air cell so the source or listener is never inside a wall. */
export function nearestAir(p: Plan, pt: Pt): Pt {
  const x = Math.max(2, Math.min(p.w - 3, Math.round(pt.x)));
  const y = Math.max(2, Math.min(p.h - 3, Math.round(pt.y)));
  if (p.mat[y * p.w + x] === AIR) return { x, y };
  for (let r = 1; r < 60; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const xx = x + dx, yy = y + dy;
        if (xx < 2 || yy < 2 || xx >= p.w - 2 || yy >= p.h - 2) continue;
        if (p.mat[yy * p.w + xx] === AIR) return { x: xx, y: yy };
      }
    }
  }
  return { x, y };
}

// ---- geometry ----

/** Air cells reachable from a point (4-connected). */
export function reachable(p: Plan, from: Pt): Uint8Array {
  const { w, h, mat } = p;
  const seen = new Uint8Array(w * h);
  const start = Math.round(from.y) * w + Math.round(from.x);
  if (mat[start] !== AIR) return seen;
  const stack = [start];
  seen[start] = 1;
  while (stack.length) {
    const i = stack.pop()!;
    for (const j of [i - 1, i + 1, i - w, i + w]) {
      if (!seen[j] && mat[j] === AIR) {
        seen[j] = 1;
        stack.push(j);
      }
    }
  }
  return seen;
}

export interface RoomStats {
  area: number; // m² of floor reachable from the source
  volume: number;
  perimeter: number; // m of wall face
  absorption: number; // m² Sabine, walls + floor + ceiling
  sabineRT: number; // s
  width: number; // m, bounding box
  depth: number;
  bbox: { x0: number; y0: number; x1: number; y1: number };
  enclosed: boolean;
}

/** Classical Sabine estimate for the 3D room this plan implies. Used as a cross-check, not as the result. */
export function roomStats(p: Plan): RoomStats {
  const { w, h, mat, dx } = p;
  const seen = reachable(p, nearestAir(p, p.src));
  let cells = 0, faces = 0, wallAbs = 0, openFaces = 0;
  let x0 = w, x1 = 0, y0 = h, y1 = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (!seen[i]) continue;
      cells++;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (const j of [i - 1, i + 1, i - w, i + w]) {
        if (mat[j] !== AIR) {
          faces++;
          wallAbs += alphaOf(mat[j]);
          if (mat[j] === OPEN) openFaces++;
        }
      }
    }
  }
  const area = cells * dx * dx;
  const volume = area * p.ceil;
  const absorption = wallAbs * dx * p.ceil + area * (FLOORS[p.floor].alpha + CEILINGS[p.ceiling].alpha);
  return {
    area, volume,
    perimeter: faces * dx,
    absorption,
    sabineRT: absorption > 0 ? (0.161 * volume) / absorption : Infinity,
    width: Math.max(0, x1 - x0 + 1) * dx,
    depth: Math.max(0, y1 - y0 + 1) * dx,
    bbox: { x0, y0, x1, y1 },
    enclosed: faces > 0 && openFaces / faces < 0.5,
  };
}

/**
 * Halve the resolution for fast what-if runs. A 2×2 block is solid when at least
 * two of its cells are; the most absorbent material in the block wins, so a thin
 * panel on a wall is never averaged away.
 */
export function downsample(p: Plan): Plan {
  const w = p.w >> 1, h = p.h >> 1;
  const mat = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let solid = 0, best = 0, bestA = -1;
      for (let k = 0; k < 4; k++) {
        const m = p.mat[(2 * y + (k >> 1)) * p.w + 2 * x + (k & 1)];
        if (m === AIR) continue;
        solid++;
        const a = alphaOf(m);
        if (a > bestA) { bestA = a; best = m; }
      }
      mat[y * w + x] = solid >= 2 ? best : AIR;
    }
  }
  const out: Plan = {
    ...p, w, h, dx: p.dx * 2, mat,
    src: { x: p.src.x / 2, y: p.src.y / 2 },
    lis: { x: p.lis.x / 2, y: p.lis.y / 2 },
  };
  sealBorder(out);
  out.src = nearestAir(out, out.src);
  out.lis = nearestAir(out, out.lis);
  return out;
}

// ---- serialisation (localStorage + share links) ----

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64url(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const SAME_ROW = 255;

export function encodePlan(p: Plan): string {
  // Row by row. A row identical to the one above costs nothing extra: [255, count].
  // Otherwise run-length within the row: [material, runLength] with runs under 255.
  const out: number[] = [];
  const same = (y: number): boolean => {
    for (let x = 0; x < p.w; x++) if (p.mat[y * p.w + x] !== p.mat[(y - 1) * p.w + x]) return false;
    return true;
  };
  let y = 0;
  while (y < p.h) {
    if (y > 0 && same(y)) {
      let n = 1;
      while (y + n < p.h && n < 254 && same(y + n)) n++;
      out.push(SAME_ROW, n);
      y += n;
      continue;
    }
    let x = 0;
    while (x < p.w) {
      const m = p.mat[y * p.w + x];
      let n = 1;
      while (x + n < p.w && n < 254 && p.mat[y * p.w + x + n] === m) n++;
      out.push(m, n);
      x += n;
    }
    y++;
  }
  const meta = [
    2, p.w, p.h, Math.round(p.src.x), Math.round(p.src.y), Math.round(p.lis.x), Math.round(p.lis.y),
    Math.round(p.ceil * 10), p.floor, p.ceiling, encodeURIComponent(p.name.slice(0, 40)),
  ].join('.');
  return `${meta}~${b64url(Uint8Array.from(out))}`;
}

/** Returns null for anything malformed: share links are untrusted input. */
export function decodePlan(s: string): Plan | null {
  try {
    const [meta, body] = s.split('~');
    const f = meta.split('.');
    if ((f[0] !== '2' && f[0] !== '1') || !body) return null;
    const w = +f[1], h = +f[2];
    if (w !== GRID_W || h !== GRID_H) return null;
    const bytes = unb64url(body);
    const mat = new Uint8Array(w * h);
    let y = 0, k = 0;
    if (f[0] === '1') {
      // first format: one run-length stream over the whole grid, [material, lo, hi]
      let i = 0;
      for (; k + 2 < bytes.length; k += 3) {
        const n = bytes[k + 1] | (bytes[k + 2] << 8);
        if (i + n > mat.length) return null;
        mat.fill(bytes[k] <= OPEN ? bytes[k] : AIR, i, i + n);
        i += n;
      }
      if (i !== mat.length) return null;
      y = h;
    }
    while (y < h) {
      if (k + 1 >= bytes.length) return null;
      if (bytes[k] === SAME_ROW) {
        const n = bytes[k + 1];
        if (y === 0 || n === 0 || y + n > h) return null;
        for (let r = 0; r < n; r++, y++) mat.copyWithin(y * w, (y - 1) * w, y * w);
        k += 2;
        continue;
      }
      let x = 0;
      while (x < w) {
        if (k + 1 >= bytes.length) return null;
        const m = bytes[k] <= OPEN ? bytes[k] : AIR;
        const n = bytes[k + 1];
        if (n === 0 || x + n > w) return null;
        mat.fill(m, y * w + x, y * w + x + n);
        x += n;
        k += 2;
      }
      y++;
    }
    if (k !== bytes.length) return null;
    const floor = (f[8] in FLOORS ? f[8] : 'hard') as FloorKey;
    const ceiling = (f[9] in CEILINGS ? f[9] : 'plaster') as CeilingKey;
    const ceil = Math.max(2, Math.min(5, +f[7] / 10 || 2.5));
    const p: Plan = {
      w, h, dx: DX, mat, src: { x: +f[3] || 60, y: +f[4] || 80 }, lis: { x: +f[5] || 150, y: +f[6] || 80 },
      ceil, floor, ceiling, name: decodeURIComponent(f.slice(10).join('.') || 'Shared room').slice(0, 40),
    };
    sealBorder(p);
    p.src = nearestAir(p, p.src);
    p.lis = nearestAir(p, p.lis);
    return p;
  } catch {
    return null;
  }
}

// ---- presets ----

const m2c = (m: number): number => Math.round(m / DX);

export interface Preset { key: string; title: string; blurb: string; build: () => Plan }

export const PRESETS: Preset[] = [
  {
    key: 'studio',
    title: 'Spare-room studio',
    blurb: 'Plasterboard box, one window, a desk. Rings more than you would guess.',
    build() {
      const p = blankPlan('Spare-room studio');
      const x0 = m2c(2.2), y0 = m2c(1.3), x1 = m2c(6.6), y1 = m2c(4.9);
      strokeRect(p, x0, y0, x1, y1, 2);
      fillRect(p, m2c(3.4), y0, m2c(5.0), y0 + WALL - 1, 3); // window
      fillRect(p, x1 - WALL + 1, m2c(3.6), x1, m2c(4.4), 4); // door
      fillRect(p, x0 + WALL, m2c(2.4), x0 + WALL + m2c(0.7), m2c(3.9), 4); // desk
      fillRect(p, m2c(5.0), y1 - WALL - m2c(0.8), m2c(6.3), y1 - WALL, 7); // sofa
      p.src = { x: x0 + WALL + m2c(0.7) + 4, y: m2c(2.75) };
      p.lis = { x: m2c(4.3), y: m2c(3.15) };
      return p;
    },
  },
  {
    key: 'loft',
    title: 'Concrete loft',
    blurb: 'Brick, glass and nothing soft. Beautiful to look at, hard to talk in.',
    build() {
      const p = blankPlan('Concrete loft');
      const x0 = m2c(0.8), y0 = m2c(0.8), x1 = m2c(8.0), y1 = m2c(5.6);
      strokeRect(p, x0, y0, x1, y1, 1);
      fillRect(p, m2c(1.6), y0, m2c(6.4), y0 + WALL - 1, 3); // glazing
      fillRect(p, m2c(5.2), m2c(3.3), m2c(5.2) + WALL - 1, y1, 1); // partition
      fillRect(p, m2c(2.2), m2c(3.6), m2c(4.0), m2c(4.3), 4); // table
      fillRect(p, x0 + WALL, m2c(2.0), x0 + WALL + m2c(0.4), m2c(3.6), 5); // shelf
      p.src = { x: m2c(2.0), y: m2c(2.0) };
      p.lis = { x: m2c(6.6), y: m2c(2.4) };
      p.ceil = 3.4;
      return p;
    },
  },
  {
    key: 'cafe',
    title: 'Corner café',
    blurb: 'An L-shaped room open to the street, with a long wooden counter.',
    build() {
      const p = blankPlan('Corner café');
      const x0 = m2c(1.0), y0 = m2c(0.8), x1 = m2c(7.8), y1 = m2c(5.6);
      strokeRect(p, x0, y0, x1, y1, 2);
      fillRect(p, m2c(4.6), m2c(3.4), x1, y1, 2); // cut the L
      fillRect(p, m2c(4.6) + WALL, m2c(3.4) + WALL, x1, y1, AIR); // outside the L: not part of the room
      fillRect(p, x0, m2c(2.0), x0 + WALL - 1, m2c(3.4), OPEN); // street door
      fillRect(p, m2c(2.2), y0, m2c(4.4), y0 + WALL - 1, 3); // shopfront
      fillRect(p, m2c(5.4), m2c(1.5), m2c(7.2), m2c(1.9), 4); // counter
      fillRect(p, m2c(1.8), m2c(4.3), m2c(3.6), m2c(4.9), 7); // banquette
      p.src = { x: m2c(6.3), y: m2c(2.5) };
      p.lis = { x: m2c(2.7), y: m2c(3.7) };
      p.ceil = 3.0;
      return p;
    },
  },
];

export { AIR, OPEN, PANEL };
