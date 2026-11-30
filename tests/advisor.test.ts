import { describe, expect, test } from 'vitest';
import { describeSegment, fitScore, runAdvisor, wallSegments, type AdvisorEvent } from '../src/core/advisor';
import { PANEL } from '../src/core/materials';
import { measure } from '../src/core/measure';
import { PRESETS, clonePlan } from '../src/core/plan';

describe('advisor', () => {
  test('wall sections face the room and only cover structural wall, never glass, doors or furniture', () => {
    const p = PRESETS[0].build();
    const segs = wallSegments(p);
    expect(segs.length).toBeGreaterThan(8);
    for (const s of segs) {
      expect(s.cells.length).toBeGreaterThan(0);
      for (const f of s.face) expect(p.mat[f]).toBe(0);
      for (const c of s.cells) expect([1, 2]).toContain(p.mat[c]);
    }
  });

  test('positions are described from the room corner, inside the room', () => {
    const p = PRESETS[0].build(); // 4.2 m × 3.4 m inside
    for (const s of wallSegments(p)) {
      const m = /([\d.]+) m from/.exec(describeSegment(s, p));
      expect(m).not.toBeNull();
      expect(+m![1]).toBeLessThanOrEqual(4.5);
    }
  });

  test('fit score prefers a room inside the target band', () => {
    const good = fitScore({ rt60: 0.35, edt: 0.3, c50: 13, flutter: 0.1, bassDev: 4 }, 'voice').score;
    const live = fitScore({ rt60: 1.4, edt: 1.3, c50: 0, flutter: 0.1, bassDev: 4 }, 'voice').score;
    expect(good).toBe(100);
    expect(live).toBeLessThan(30);
  });

  test.each([['studio', 0], ['loft', 1]])('improves the %s for voice, and the gain survives a full-resolution check', (_n, idx) => {
    const p = PRESETS[idx as number].build();
    const events: AdvisorEvent[] = [];
    runAdvisor(p, 'voice', 4, (e) => events.push(e));
    const done = events.find((e) => e.type === 'done');
    if (done?.type !== 'done') throw new Error('advisor did not finish');
    console.log(_n, 'panels', done.panels.length, 'sims', done.sims, 'ms', done.ms.toFixed(0),
      'rt', done.before.rt60.toFixed(2), '→', done.after.rt60.toFixed(2),
      'c50', done.before.c50.toFixed(1), '→', done.after.c50.toFixed(1),
      'fit', done.fitBefore.score.toFixed(0), '→', done.fitAfter.score.toFixed(0));
    expect(done.panels.length).toBeGreaterThan(0);
    expect(done.fitAfter.raw).toBeGreaterThan(done.fitBefore.raw);
    expect(Array.from(done.mat).filter((m) => m === PANEL).length).toBeGreaterThan(0);

    // the search ran at half resolution; confirm at full resolution
    const after = clonePlan(p);
    after.mat = done.mat;
    const fine0 = measure(p).metrics, fine1 = measure(after).metrics;
    console.log('  full-res rt', fine0.rt60.toFixed(2), '→', fine1.rt60.toFixed(2), 'c50', fine0.c50.toFixed(1), '→', fine1.c50.toFixed(1));
    expect(fine1.rt60).toBeLessThan(fine0.rt60);
  });
});
