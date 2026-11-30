// The advisor: a greedy counterfactual search for where acoustic panels do the
// most good. It listens for where the room holds late energy, shortlists the wall
// sections that energy hits hardest, then actually simulates each option at half
// resolution and keeps the one that improves the room most. Nothing here is a
// language model; every number in its trace comes from a wave simulation.

import type { Metrics } from './analysis';
import { PANEL } from './materials';
import { measure, type Measurement } from './measure';
import { clonePlan, downsample, nearestAir, reachable, roomStats, type Plan } from './plan';

export type PurposeKey = 'voice' | 'mix' | 'music' | 'social';

export interface Purpose {
  label: string;
  blurb: string;
  rt: [number, number]; // target reverb time, s
  c50: number; // clarity we would like to reach, dB
  wFlutter: number;
  wBass: number;
}

export const PURPOSES: Record<PurposeKey, Purpose> = {
  voice: { label: 'Voice & calls', blurb: 'Podcasts, meetings, voice-over', rt: [0.25, 0.45], c50: 12, wFlutter: 1, wBass: 0 },
  mix: { label: 'Mixing & listening', blurb: 'Speakers you need to trust', rt: [0.25, 0.4], c50: 12, wFlutter: 1.2, wBass: 1.5 },
  music: { label: 'Playing music', blurb: 'Rehearsal, piano, acoustic sets', rt: [0.5, 0.9], c50: 4, wFlutter: 1, wBass: 0.5 },
  social: { label: 'Café & gathering', blurb: 'Many voices at once', rt: [0.45, 0.7], c50: 6, wFlutter: 0.5, wBass: 0 },
};

export interface Lite { rt60: number; edt: number; c50: number; flutter: number; bassDev: number }
export const lite = (m: Metrics): Lite => ({
  rt60: m.rt60, edt: m.edt, c50: m.c50, flutter: m.flutter.strength, bassDev: m.bassDev,
});

/** Reverb time to score against: an unmeasurable decay is either very dead or very live. */
export const effectiveRT = (m: Lite): number => (isFinite(m.rt60) ? m.rt60 : m.c50 > 18 ? 0.05 : 3);

/** `score` is clamped to 0–100 for display; `raw` is not, so the search still sees a slope in a very bad room. */
export interface Fit { score: number; raw: number; rt: number; clarity: number; flutter: number; bass: number }

/**
 * A 0–100 heuristic for "how well does this room suit this purpose". It is a
 * ranking device for the search, not a standard: points come off for reverb time
 * outside the target band (60 per octave), clarity short of target (2.5 per dB),
 * flutter echo, and uneven bass.
 */
export function fitScore(m: Lite, key: PurposeKey): Fit {
  const p = PURPOSES[key];
  const rtv = effectiveRT(m);
  const rt = 60 * Math.abs(Math.log2(rtv / Math.min(p.rt[1], Math.max(p.rt[0], rtv))));
  const clarity = 2.5 * Math.max(0, p.c50 - m.c50);
  const flutter = (p.wFlutter * 30 * Math.max(0, m.flutter - 0.3)) / 0.7;
  const bass = p.wBass * 1.5 * Math.max(0, m.bassDev - 5);
  const raw = 100 - rt - clarity - flutter - bass;
  return { score: Math.max(0, Math.min(100, raw)), raw, rt, clarity, flutter, bass };
}

export interface Segment {
  cells: number[]; // wall cells that would become panel
  face: number[]; // air cells in front of it
  x: number; // centre, in cells
  y: number;
  horizontal: boolean;
  side: 'N' | 'S' | 'W' | 'E'; // which side of the air the wall is on
}

// Only structural wall is a candidate: nobody wants a panel proposed across a
// window, a door or the side of a desk.
const TREATABLE = new Set([1, 2]); // concrete / brick, plasterboard
const hard = (m: number): boolean => TREATABLE.has(m);

/** Every stretch of hard wall facing the room, cut into panel-sized sections. */
export function wallSegments(plan: Plan, len = 15, depth = 2): Segment[] {
  const { w, h, mat } = plan;
  const reach = reachable(plan, nearestAir(plan, plan.src));
  const out: Segment[] = [];
  const dirs: [number, number, Segment['side']][] = [[0, -1, 'N'], [0, 1, 'S'], [-1, 0, 'W'], [1, 0, 'E']];
  for (const [ddx, ddy, side] of dirs) {
    const step = ddy * w + ddx;
    const horizontal = ddx === 0;
    const outer = horizontal ? h : w;
    const inner = horizontal ? w : h;
    for (let a = 1; a < outer - 1; a++) {
      let run: number[] = [];
      for (let b = 1; b <= inner - 1; b++) {
        const i = horizontal ? a * w + b : b * w + a;
        const ok = b < inner - 1 && reach[i] === 1 && hard(mat[i + step]);
        if (ok) { run.push(i); continue; }
        if (run.length >= Math.round(len * 0.6)) {
          const cl = Math.min(len, run.length);
          const n = Math.max(1, Math.floor(run.length / len));
          const off = Math.floor((run.length - n * cl) / 2);
          for (let k = 0; k < n; k++) {
            const face = run.slice(off + k * cl, off + (k + 1) * cl);
            const cells: number[] = [];
            for (const f of face) {
              for (let d = 1; d <= depth; d++) {
                const j = f + step * d;
                const jx = j % w, jy = (j / w) | 0;
                if (jx < 1 || jy < 1 || jx >= w - 1 || jy >= h - 1 || !hard(mat[j])) break;
                cells.push(j);
              }
            }
            const mid = face[face.length >> 1];
            out.push({ cells, face, x: mid % w, y: (mid / w) | 0, horizontal, side });
          }
        }
        run = [];
      }
    }
  }
  return out;
}

export type AdvisorEvent =
  | { type: 'baseline'; metrics: Lite; fit: Fit; segments: number }
  | { type: 'round'; round: number; shortlist: Segment[] }
  | { type: 'tested'; round: number; index: number; metrics: Lite; fit: Fit; gain: number }
  | { type: 'chosen'; round: number; index: number; segment: Segment; metrics: Lite; fit: Fit; gain: number }
  | { type: 'stopped'; reason: string }
  | { type: 'done'; mat: Uint8Array; panels: Segment[]; before: Lite; after: Lite; fitBefore: Fit; fitAfter: Fit; sims: number; ms: number };

const QUICK = { maxDur: 1.2, floorDb: 42, mapStride: 4 };

/** "north wall, 1.4 m from the west corner" — measured inside the room, not on the sheet. */
export function describeSegment(s: Segment, plan: Plan): string {
  const wall = { N: 'north', S: 'south', W: 'west', E: 'east' }[s.side];
  const { bbox } = roomStats(plan);
  const along = Math.max(0, (s.horizontal ? s.x - bbox.x0 : s.y - bbox.y0) * plan.dx);
  return `${wall} wall, ${along.toFixed(1)} m from the ${s.horizontal ? 'west' : 'north'} corner`;
}

export function runAdvisor(plan: Plan, purpose: PurposeKey, budget: number, emit: (e: AdvisorEvent) => void): void {
  const t0 = performance.now();
  let sims = 0;
  const run = (p: Plan): Measurement => { sims++; return measure(downsample(p), QUICK); };

  let cur = clonePlan(plan);
  let curRes = run(cur);
  const before = lite(curRes.metrics);
  const fitBefore = fitScore(before, purpose);
  let curFit = fitBefore;
  let curLite = before;
  const panels: Segment[] = [];
  emit({ type: 'baseline', metrics: before, fit: fitBefore, segments: wallSegments(cur).length });

  for (let round = 1; round <= budget; round++) {
    const segs = wallSegments(cur);
    if (!segs.length) { emit({ type: 'stopped', reason: 'No bare concrete or plasterboard wall left to treat.' }); break; }
    const cw = curRes.w;
    const heat = (s: Segment, map: Float32Array): number => {
      let e = 0;
      for (const f of s.face) e += map[(((f / cur.w) | 0) >> 1) * cw + ((f % cur.w) >> 1)];
      return e / s.face.length;
    };
    const byLate = segs.map((s) => ({ s, v: heat(s, curRes.late) })).sort((a, b) => b.v - a.v);
    const shortlist = byLate.slice(0, 6).map((x) => x.s);
    // first-reflection points show up as early energy, which late energy alone would miss
    const byEarly = segs.filter((s) => !shortlist.includes(s))
      .map((s) => ({ s, v: heat(s, curRes.early) })).sort((a, b) => b.v - a.v);
    for (const x of byEarly.slice(0, 2)) shortlist.push(x.s);
    emit({ type: 'round', round, shortlist });

    let best = -1, bestFit = curFit, bestRes = curRes, bestPlan = cur;
    for (let i = 0; i < shortlist.length; i++) {
      const trial = clonePlan(cur);
      for (const c of shortlist[i].cells) trial.mat[c] = PANEL;
      const res = run(trial);
      const m = lite(res.metrics);
      const f = fitScore(m, purpose);
      emit({ type: 'tested', round, index: i, metrics: m, fit: f, gain: f.raw - curFit.raw });
      if (f.raw > bestFit.raw) { best = i; bestFit = f; bestRes = res; bestPlan = trial; }
    }
    if (best < 0 || bestFit.raw - curFit.raw < 0.4) {
      emit({
        type: 'stopped',
        reason: round === 1
          ? 'No single panel improves this seat measurably. The room may already suit this purpose, or its problem is not one a wall panel fixes.'
          : `A panel ${round} would add less than half a point. Stopping at ${round - 1}.`,
      });
      break;
    }
    const gain = bestFit.raw - curFit.raw;
    cur = bestPlan; curRes = bestRes; curFit = bestFit; curLite = lite(bestRes.metrics);
    panels.push(shortlist[best]);
    emit({ type: 'chosen', round, index: best, segment: shortlist[best], metrics: curLite, fit: curFit, gain });
  }

  emit({
    type: 'done', mat: cur.mat, panels, before, after: curLite, fitBefore, fitAfter: curFit,
    sims, ms: performance.now() - t0,
  });
}
