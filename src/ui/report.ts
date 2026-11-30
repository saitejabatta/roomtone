// The acoustic report: headline numbers, a plain-language reading of them, and two plots.

import type { Metrics } from '../core/analysis';
import { PURPOSES, effectiveRT, fitScore, lite } from '../core/advisor';
import { roomStats } from '../core/plan';
import { $, esc, type State } from '../state';

type Tone = 'good' | 'warn' | 'bad' | 'note';

const fmtS = (v: number): string => (isFinite(v) ? v.toFixed(2) : '—');
const fmtDb = (v: number): string => (isFinite(v) ? `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}` : '—');

function rtWord(rt: number, lo: number, hi: number): [string, Tone] {
  if (rt > hi * 1.6) return ['far too live', 'bad'];
  if (rt > hi * 1.12) return ['too live', 'warn'];
  if (rt < lo * 0.7) return ['very dead', 'warn'];
  if (rt < lo * 0.9) return ['on the dry side', 'note'];
  return ['in the pocket', 'good'];
}
function clarityWord(c: number, target: number): [string, Tone] {
  if (c >= target) return ['crisp', 'good'];
  if (c >= target - 4) return ['clear enough', 'note'];
  if (c >= target - 9) return ['smeared', 'warn'];
  return ['muddy', 'bad'];
}

export function renderReport(s: State): void {
  const root = $('report');
  const m = s.measurement;
  root.classList.toggle('stale', s.stale || !m);
  if (!m) {
    $('heads').innerHTML = `<div class="head"><p class="lbl">Reverb time</p><div class="num">—</div></div><div class="head"><p class="lbl">Clarity</p><div class="num">—</div></div>`;
    $('verdict').innerHTML = `<li class="note">Listening to the room for the first time…</li>`;
    return;
  }
  const mt = m.metrics;
  const pu = PURPOSES[s.purpose];
  const st = roomStats(s.plan);
  const ref = s.ref?.m.metrics;
  const silent = !(m.ir.some((v) => v !== 0));

  // headline numbers
  const rt = mt.rt60;
  const [rw, rtone] = rtWord(effectiveRT(lite(mt)), pu.rt[0], pu.rt[1]);
  const [cw, ctone] = clarityWord(mt.c50, pu.c50);
  const delta = (now: number, was: number | undefined, unit: string, lowerIsBetter: boolean): string => {
    if (was === undefined || !isFinite(now) || !isFinite(was) || Math.abs(now - was) < 0.005) return '';
    const d = now - was;
    const good = lowerIsBetter ? d < 0 : d > 0;
    return `<div class="delta tone-${good ? 'good' : 'bad'}">${d > 0 ? '▲' : '▼'} ${Math.abs(d).toFixed(unit === 's' ? 2 : 1)} ${unit} vs before</div>`;
  };
  const rtLive = effectiveRT(lite(mt)) > pu.rt[1];
  $('heads').innerHTML = silent
    ? `<div class="head"><p class="lbl">Reverb time</p><div class="num">—</div><div class="word">no sound arrives</div></div><div class="head"><p class="lbl">Clarity</p><div class="num">—</div></div>`
    : `<div class="head">
        <p class="lbl">Reverb time · RT60</p>
        <div class="num">${isFinite(rt) ? rt.toFixed(2) : rw === 'very dead' ? '&lt;0.1' : '&gt;3'}<small>s</small></div>
        <div class="word tone-${rtone}">${rw}</div>
        ${delta(rt, ref?.rt60, 's', rtLive || (ref ? ref.rt60 > pu.rt[1] : true))}
      </div>
      <div class="head">
        <p class="lbl">Clarity · C50</p>
        <div class="num">${fmtDb(mt.c50)}<small>dB</small></div>
        <div class="word tone-${ctone}">${cw}</div>
        ${delta(mt.c50, ref?.c50, 'dB', false)}
      </div>`;

  // reading
  const lines: [Tone, string][] = [];
  if (silent) {
    lines.push(['bad', 'Nothing from the source reaches the listener. They are in separate, sealed spaces — open a doorway or move one of them.']);
  } else {
    if (!st.enclosed) lines.push(['note', 'Most of this boundary is open, so sound simply leaves. Draw walls to make a room.']);
    const band = `${pu.rt[0].toFixed(2)}–${pu.rt[1].toFixed(2)} s`;
    const ert = effectiveRT(lite(mt));
    if (ert > pu.rt[1] * 1.12) {
      lines.push([rtone, `Sound hangs for ${isFinite(rt) ? rt.toFixed(2) : 'over 3'} s. For ${pu.label.toLowerCase()} you want ${band}: each syllable is still ringing when the next one starts.`]);
    } else if (ert < pu.rt[0] * 0.9) {
      lines.push([rtone, `Reverb is ${isFinite(rt) ? rt.toFixed(2) + ' s' : 'almost absent'}, drier than the ${band} usually wanted for ${pu.label.toLowerCase()}. Great for recording; it can feel lifeless to be in.`]);
    } else {
      lines.push(['good', `Reverb time sits inside the ${band} band for ${pu.label.toLowerCase()}.`]);
    }
    if (mt.c50 < pu.c50 - 4) {
      lines.push([ctone, `At this seat the direct sound and first 50 ms carry only ${fmtDb(mt.c50)} dB against the wash that follows. Move closer, or absorb the surfaces the Clarity map shows in red.`]);
    } else if (ctone === 'good') {
      lines.push(['good', `Speech arrives cleanly at this seat (${fmtDb(mt.c50)} dB early-to-late).`]);
    }
    if (mt.flutter.strength > 0.4) {
      lines.push(['bad', `Flutter echo: a reflection returns every ${mt.flutter.periodMs.toFixed(0)} ms, which is what two bare parallel surfaces about ${mt.flutter.spacing.toFixed(1)} m apart do. Treat or angle one of them.`]);
    }
    if (mt.modes.length && mt.bassDev > 5.5) {
      const list = mt.modes.slice(0, 3).map((x) => `${x.f.toFixed(0)} Hz`).join(', ');
      lines.push([mt.bassDev > 8 ? 'warn' : 'note', `Bass is uneven at this seat (±${mt.bassDev.toFixed(0)} dB). Strongest resonances: ${list}. Open Standing waves and pick one to see where it piles up.`]);
    }
    if (isFinite(rt) && isFinite(st.sabineRT) && st.enclosed && Math.abs(rt - st.sabineRT) / st.sabineRT > 0.3) {
      lines.push(['note', `Sabine's formula says ${st.sabineRT.toFixed(2)} s for this room. The wave solve disagrees. That formula assumes absorption spread evenly around the room, and this model is a flat slice, so expect a gap when furniture or openings concentrate the absorption. Trust comparisons more than either number.`]);
    }
  }
  $('verdict').innerHTML = lines.map(([t, x]) => `<li class="${t}">${esc(x)}</li>`).join('');

  // small print numbers
  const fit = fitScore(lite(mt), s.purpose);
  const flut = mt.flutter.strength > 0.4 ? `${mt.flutter.periodMs.toFixed(0)} ms` : mt.flutter.strength > 0.3 ? 'faint' : 'none';
  const facts: [string, string][] = [
    ['Early decay (EDT)', `${fmtS(mt.edt)} s`],
    ['Sabine cross-check', isFinite(st.sabineRT) ? `${st.sabineRT.toFixed(2)} s` : '—'],
    ['Bass evenness', `±${mt.bassDev.toFixed(1)} dB`],
    ['Flutter echo', flut],
    ['Floor area', `${st.area.toFixed(1)} m²`],
    ['Volume', `${st.volume.toFixed(0)} m³`],
    ['Fit for purpose', `${fit.score.toFixed(0)} / 100`],
    ['Direct path', `${(Math.hypot(s.plan.src.x - s.plan.lis.x, s.plan.src.y - s.plan.lis.y) * s.plan.dx).toFixed(2)} m`],
  ];
  $('facts').innerHTML = facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('');

  $('plot-decay').innerHTML = decayPlot(mt, ref, pu.rt);
  $('decay-note').textContent = mt.rtRange ? `fit over ${mt.rtRange} dB` : 'too short to fit';
  $('plot-resp').innerHTML = responsePlot(mt, ref);
  $('resp-note').textContent = `1/12 octave · valid to ${(m.fHi * 0.85).toFixed(0)} Hz`;
  $('model-note').textContent =
    `Simulated: ${m.steps.toLocaleString()} time steps on a ${(m.dx * 100).toFixed(0)} cm grid in ${(m.ms / 1000).toFixed(1)} s. ` +
    `A 2D slice at ear height; compare options with it rather than quoting its numbers.`;
}

// ---- plots (SVG strings; values are numbers we computed, never user text) ----

const PW = 336, PH = 132, ML = 30, MR = 6, MT = 6, MB = 18;

function decayPlot(m: Metrics, ref: Metrics | undefined, band: [number, number]): string {
  const rt = isFinite(m.rt60) ? m.rt60 : 1;
  const tMax = Math.max(0.3, Math.min(Math.max(rt, ref && isFinite(ref.rt60) ? ref.rt60 : 0) * 1.15, 3.2));
  const x = (t: number): number => ML + ((PW - ML - MR) * t) / tMax;
  const y = (db: number): number => MT + ((PH - MT - MB) * -db) / 60;
  const path = (edc: Float32Array): string => {
    let d = '';
    const stepMs = Math.max(1, Math.floor(edc.length / 300));
    for (let i = 0; i < edc.length; i += stepMs) {
      const t = i / 1000;
      if (t > tMax || edc[i] < -60) break;
      d += `${d ? 'L' : 'M'}${x(t).toFixed(1)} ${y(edc[i]).toFixed(1)}`;
    }
    return d;
  };
  let g = `<rect class="band" x="${x(Math.min(band[0], tMax))}" y="${MT}" width="${Math.max(0, x(Math.min(band[1], tMax)) - x(Math.min(band[0], tMax)))}" height="${PH - MT - MB}"/>`;
  for (const db of [0, -20, -40, -60]) {
    g += `<line class="ax" x1="${ML}" x2="${PW - MR}" y1="${y(db)}" y2="${y(db)}"/><text x="${ML - 5}" y="${y(db) + 3}" text-anchor="end">${db}</text>`;
  }
  const ticks = tMax > 1.6 ? 0.5 : tMax > 0.7 ? 0.2 : 0.1;
  for (let t = 0; t <= tMax + 1e-6; t += ticks) {
    g += `<text x="${x(t)}" y="${PH - 5}" text-anchor="middle">${t.toFixed(1)}</text>`;
  }
  g += `<text x="${PW - MR}" y="${PH - 5}" text-anchor="end">s</text>`;
  if (ref) g += `<path class="ref" d="${path(ref.edc)}"/>`;
  if (isFinite(m.rt60) && m.rt60 <= tMax) g += `<line class="fit" x1="${x(0)}" y1="${y(0)}" x2="${x(m.rt60)}" y2="${y(-60)}"/>`;
  g += `<path class="cur" d="${path(m.edc)}"/>`;
  return `<svg viewBox="0 0 ${PW} ${PH}" role="img" aria-label="Energy decay curve. Reverb time ${fmtS(m.rt60)} seconds. Shaded band is the target.">${g}</svg>`;
}

function responsePlot(m: Metrics, ref: Metrics | undefined): string {
  const f0 = 45, f1 = m.respF[m.respF.length - 1] || 1200;
  const x = (f: number): number => ML + ((PW - ML - MR) * Math.log(f / f0)) / Math.log(f1 / f0);
  const y = (db: number): number => MT + ((PH - MT - MB) * (18 - Math.max(-24, Math.min(18, db)))) / 42;
  const path = (mm: Metrics): string => {
    let d = '';
    for (let i = 0; i < mm.respF.length; i++) {
      if (mm.respF[i] > f1) break;
      d += `${d ? 'L' : 'M'}${x(mm.respF[i]).toFixed(1)} ${y(mm.respDb[i]).toFixed(1)}`;
    }
    return d;
  };
  let g = '';
  for (const db of [12, 0, -12, -24]) {
    g += `<line class="ax" x1="${ML}" x2="${PW - MR}" y1="${y(db)}" y2="${y(db)}"/><text x="${ML - 5}" y="${y(db) + 3}" text-anchor="end">${db > 0 ? '+' : ''}${db}</text>`;
  }
  for (const f of [50, 100, 200, 500, 1000]) {
    if (f > f1) continue;
    g += `<line class="ax" x1="${x(f)}" x2="${x(f)}" y1="${MT}" y2="${PH - MB}"/><text x="${x(f)}" y="${PH - 5}" text-anchor="middle">${f >= 1000 ? '1k' : f}</text>`;
  }
  g += `<text x="${PW - MR}" y="${PH - 5}" text-anchor="end">Hz</text>`;
  if (ref) g += `<path class="ref" d="${path(ref)}"/>`;
  g += `<path class="cur" d="${path(m)}"/>`;
  for (const md of m.modes) {
    g += `<line class="mode" x1="${x(md.f)}" x2="${x(md.f)}" y1="${y(md.db) - 4}" y2="${y(md.db) - 11}"/>`;
  }
  return `<svg viewBox="0 0 ${PW} ${PH}" role="img" aria-label="Frequency response at the listener, 45 hertz to ${f1.toFixed(0)} hertz. ${m.modes.length} resonances marked.">${g}</svg>`;
}
