import '@fontsource/instrument-serif/400.css';
import '@fontsource/instrument-serif/400-italic.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/600.css';
import './style.css';

import { AudioEngine, type ListenMode, type SoundKey } from './audio';
import { PURPOSES, describeSegment, type AdvisorEvent, type PurposeKey } from './core/advisor';
import { CEILINGS, FLOORS, MATERIALS, OPEN, type CeilingKey, type FloorKey } from './core/materials';
import type { Measurement } from './core/measure';
import { PRESETS, blankPlan, clonePlan, decodePlan, encodePlan, nearestAir, type Plan } from './core/plan';
import { $, emit, esc, on, type State, type Tool, type View } from './state';
import { renderReport } from './ui/report';
import { Stage } from './ui/stage';
import type { Job, Reply } from './worker';

// ---------- persistence ----------

const KEY = 'roomtone:v1';
interface Saved {
  plan: string; purpose: PurposeKey; budget: number; material: number;
  autoPing: boolean; speed: number; coach: number; seenIntro: boolean;
}
/** `?sandbox` starts clean and saves nothing: for demos, kiosks and automated tests. */
const sandbox = new URLSearchParams(location.search).has('sandbox');
function loadSaved(): Partial<Saved> {
  if (sandbox) return {};
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Saved>;
  } catch {
    return {};
  }
}
const saved = loadSaved();
const shared = location.hash.startsWith('#r=') ? decodePlan(location.hash.slice(3)) : null;
const brokenLink = location.hash.startsWith('#r=') && !shared;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const s: State = {
  plan: shared ?? (saved.plan ? decodePlan(saved.plan) : null) ?? PRESETS[0].build(),
  tool: 'tap',
  material: MATERIALS.some((m) => m.id === saved.material) ? saved.material! : 2,
  view: 'waves',
  purpose: saved.purpose && saved.purpose in PURPOSES ? saved.purpose : 'voice',
  budget: Math.max(1, Math.min(8, saved.budget ?? 4)),
  speed: Math.max(1, Math.min(14, saved.speed ?? 3)),
  freq: 60,
  autoPing: saved.autoPing ?? !reducedMotion,
  measurement: null,
  stale: true,
  busy: 'idle',
  ref: null,
  coach: (saved.coach ?? 0) & 7,
  seenIntro: saved.seenIntro ?? false,
};

let saveTimer = 0;
function persist(): void {
  if (sandbox) return;
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    const data: Saved = {
      plan: encodePlan(s.plan), purpose: s.purpose, budget: s.budget, material: s.material,
      autoPing: s.autoPing, speed: s.speed, coach: s.coach, seenIntro: s.seenIntro,
    };
    try {
      localStorage.setItem(KEY, JSON.stringify(data));
    } catch {
      /* private mode or full: the app works without saving */
    }
  }, 400);
}

// ---------- small helpers ----------

let toastTimer = 0;
function toast(msg: string, ms = 3200): void {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove('on'), ms);
}

const undoStack: Plan[] = [];
const redoStack: Plan[] = [];
function pushUndo(): void {
  undoStack.push(clonePlan(s.plan));
  if (undoStack.length > 60) undoStack.shift();
  redoStack.length = 0;
  syncUndo();
}
function syncUndo(): void {
  $<HTMLButtonElement>('undo').disabled = !undoStack.length;
  $<HTMLButtonElement>('redo').disabled = !redoStack.length;
}
function swapPlan(from: Plan[], to: Plan[]): void {
  const p = from.pop();
  if (!p || s.busy === 'advising') return;
  to.push(clonePlan(s.plan));
  s.plan = p;
  syncUndo();
  planChanged();
}

function planChanged(): void {
  emit('plan');
  syncInputs();
  requestMeasure();
  persist();
}

// ---------- simulation worker ----------

let worker: Worker | null = null;
let jobId = 0;
let measureTimer = 0;

function freshWorker(): Worker {
  worker?.terminate();
  worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (ev: MessageEvent<Reply>) => onReply(ev.data);
  worker.onerror = (ev) => {
    setBusy('idle');
    stage.advisor = null;
    toast(`The simulation stopped unexpectedly${ev.message ? `: ${ev.message}` : ''}. Change anything to retry.`, 6000);
    worker = null;
  };
  return worker;
}

function setBusy(b: State['busy']): void {
  s.busy = b;
  emit('busy');
}

function requestMeasure(delay = 320): void {
  s.stale = true;
  emit('busy');
  clearTimeout(measureTimer);
  if (s.busy === 'advising') return;
  measureTimer = window.setTimeout(startMeasure, delay);
}

function startMeasure(): void {
  if (s.busy === 'advising') return;
  const w = s.busy === 'idle' && worker ? worker : freshWorker();
  jobId++;
  setProgress(0.02);
  setBusy('measuring');
  const job: Job = { type: 'measure', id: jobId, plan: s.plan };
  w.postMessage(job);
}

function setProgress(f: number): void {
  const bar = $('progress').firstElementChild as HTMLElement;
  bar.style.width = `${Math.round(f * 100)}%`;
}

function onReply(r: Reply): void {
  if (r.id !== jobId) return;
  if (r.type === 'progress') {
    setProgress(r.frac);
  } else if (r.type === 'measured') {
    s.measurement = r.result;
    s.stale = false;
    setProgress(0);
    setBusy('idle');
    emit('measurement');
    void audio.setResponse('room', r.result);
  } else if (r.type === 'advisor') {
    onAdvisor(r.event);
  } else {
    setBusy('idle');
    stage.advisor = null;
    setProgress(0);
    toast(`Simulation error: ${r.message}`, 6000);
  }
}

// ---------- stage ----------

const stage = new Stage(s, {
  beginEdit: pushUndo,
  commitEdit: () => { advanceCoach(2); planChanged(); },
  pointsMoved: () => { requestMeasure(120); persist(); },
  tapped: () => advanceCoach(0),
});
on('points', () => { s.stale = true; emit('busy'); });

// ---------- tools & materials ----------

const TOOLS: { key: Tool; label: string; hint: string; hot: string; icon: string }[] = [
  { key: 'tap', label: 'Tap', hot: 'v', hint: 'Click anywhere to drop a pulse of sound there.', icon: '<circle cx="11" cy="11" r="2" fill="currentColor"/><path d="M5.5 5.5a8 8 0 0 0 0 11M16.5 5.5a8 8 0 0 1 0 11"/>' },
  { key: 'wall', label: 'Wall', hot: 'w', hint: 'Drag to draw a wall. It snaps straight when you are close.', icon: '<path d="M3 18L19 4"/>' },
  { key: 'room', label: 'Room', hot: 'r', hint: 'Drag a rectangle to raise four walls at once.', icon: '<rect x="3.5" y="5" width="15" height="12"/>' },
  { key: 'block', label: 'Block', hot: 'b', hint: 'Drag a solid block: a sofa, a shelf, a column.', icon: '<rect x="4" y="6" width="14" height="10" fill="currentColor"/>' },
  { key: 'paint', label: 'Repaint', hot: 'p', hint: 'Brush over an existing surface to change what it is made of.', icon: '<path d="M4 18l4-1 10-10-3-3L5 14z"/>' },
  { key: 'erase', label: 'Erase', hot: 'e', hint: 'Brush away walls and furniture.', icon: '<path d="M8 18h10M5 14l7-9 6 5-6 8H8z"/>' },
];

function buildTools(): void {
  $('tools').innerHTML = TOOLS.map((t) =>
    `<button class="tool" role="radio" data-tool="${t.key}" aria-checked="false" title="${t.label} (${t.hot.toUpperCase()})"><svg viewBox="0 0 22 22" aria-hidden="true">${t.icon}</svg>${t.label}</button>`).join('');
  $('tools').addEventListener('click', (ev) => {
    const b = (ev.target as HTMLElement).closest<HTMLElement>('[data-tool]');
    if (b) setTool(b.dataset.tool as Tool);
  });
  $('materials').innerHTML = MATERIALS.map((m) =>
    `<button class="mat" role="radio" data-mat="${m.id}" aria-checked="false" title="${esc(m.hint)}">
      <span class="sw" style="background:${m.id === OPEN ? 'repeating-linear-gradient(45deg,transparent 0 2px,rgba(26,29,54,.35) 2px 3px)' : m.color}"></span>
      <span>${esc(m.label)}</span>
      <span class="a"><i style="--a:${Math.round(m.alpha * 100)}%"></i>${Math.round(m.alpha * 100)}%</span>
    </button>`).join('');
  $('materials').addEventListener('click', (ev) => {
    const b = (ev.target as HTMLElement).closest<HTMLElement>('[data-mat]');
    if (!b) return;
    s.material = +b.dataset.mat!;
    if (s.tool === 'tap' || s.tool === 'erase') setTool('paint');
    syncTools();
    persist();
  });
}

function setTool(t: Tool): void {
  s.tool = t;
  emit('tool');
  syncTools();
}

function syncTools(): void {
  for (const b of $('tools').querySelectorAll<HTMLElement>('[data-tool]')) b.setAttribute('aria-checked', String(b.dataset.tool === s.tool));
  for (const b of $('materials').querySelectorAll<HTMLElement>('[data-mat]')) b.setAttribute('aria-checked', String(+b.dataset.mat! === s.material));
  $('materials').classList.toggle('off', s.tool === 'tap' || s.tool === 'erase');
  $('tool-hint').textContent = TOOLS.find((t) => t.key === s.tool)!.hint;
}

// ---------- surroundings, name, presets ----------

function buildInputs(): void {
  $('floor').innerHTML = Object.entries(FLOORS).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('');
  $('ceiling').innerHTML = Object.entries(CEILINGS).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('');
  $('preset').innerHTML = `<option value="">Sample rooms…</option>` +
    PRESETS.map((p) => `<option value="${p.key}">${p.title}</option>`).join('') + `<option value="blank">Blank sheet</option>`;

  $<HTMLSelectElement>('floor').addEventListener('change', (e) => {
    pushUndo(); s.plan.floor = (e.target as HTMLSelectElement).value as FloorKey; planChanged();
  });
  $<HTMLSelectElement>('ceiling').addEventListener('change', (e) => {
    pushUndo(); s.plan.ceiling = (e.target as HTMLSelectElement).value as CeilingKey; planChanged();
  });
  const ceil = $<HTMLInputElement>('ceil');
  ceil.addEventListener('pointerdown', pushUndo);
  ceil.addEventListener('input', () => { s.plan.ceil = +ceil.value; $('ceil-out').textContent = `${s.plan.ceil.toFixed(1)} m`; });
  ceil.addEventListener('change', planChanged);
  $<HTMLInputElement>('room-name').addEventListener('input', (e) => {
    s.plan.name = (e.target as HTMLInputElement).value.slice(0, 40);
    persist();
  });
  $<HTMLSelectElement>('preset').addEventListener('change', (e) => {
    const sel = e.target as HTMLSelectElement;
    if (sel.value) loadPreset(sel.value);
    sel.value = '';
  });
}

function loadPreset(key: string): void {
  if (s.busy === 'advising') return;
  pushUndo();
  s.plan = key === 'blank' ? blankPlan() : (PRESETS.find((p) => p.key === key) ?? PRESETS[0]).build();
  s.ref = null;
  emit('ref');
  $('trace').innerHTML = '';
  planChanged();
  stage.refit();
  if (!reducedMotion) stage.ping();
}

function syncInputs(): void {
  const p = s.plan;
  $<HTMLSelectElement>('floor').value = p.floor;
  $<HTMLSelectElement>('ceiling').value = p.ceiling;
  $<HTMLInputElement>('ceil').value = String(p.ceil);
  $('ceil-out').textContent = `${p.ceil.toFixed(1)} m`;
  const name = $<HTMLInputElement>('room-name');
  if (document.activeElement !== name) name.value = p.name;
  $('budget-out').textContent = String(s.budget);
  $('budget-note').textContent =
    `One section is 0.6 m of wall treated floor to ceiling: about ${(0.6 * p.ceil).toFixed(1)} m² of panel at this height.`;
}

// ---------- views ----------

const fToSlider = (f: number): number => Math.round((1000 * Math.log(f / 30)) / Math.log(400 / 30));
const sliderToF = (v: number): number => 30 * Math.pow(400 / 30, v / 1000);

function setView(v: View): void {
  if (v === 'clarity' && !s.measurement) { toast('The clarity map appears after the first measurement.'); return; }
  s.view = v;
  for (const b of $('views').querySelectorAll<HTMLElement>('[data-view]')) b.setAttribute('aria-selected', String(b.dataset.view === v));
  $('ctl-waves').hidden = v !== 'waves';
  $('ctl-modes').hidden = v !== 'modes';
  $('ctl-clarity').hidden = v !== 'clarity';
  emit('view');
  seatReadout();
}

function setFreq(f: number): void {
  s.freq = Math.max(30, Math.min(400, f));
  $<HTMLInputElement>('freq').value = String(fToSlider(s.freq));
  $('freq-out').textContent = `${s.freq.toFixed(0)} Hz`;
  emit('freq');
}

function buildViews(): void {
  $('views').addEventListener('click', (ev) => {
    const b = (ev.target as HTMLElement).closest<HTMLElement>('[data-view]');
    if (b) setView(b.dataset.view as View);
  });
  const ap = $<HTMLInputElement>('autoping');
  ap.checked = s.autoPing;
  ap.addEventListener('change', () => { s.autoPing = ap.checked; persist(); });
  const sp = $<HTMLInputElement>('speed');
  sp.value = String(s.speed);
  sp.addEventListener('input', () => { s.speed = +sp.value; persist(); });
  $('ping').addEventListener('click', () => { stage.ping(); advanceCoach(0); });
  $('zoom').addEventListener('click', () => {
    stage.zoom = stage.zoom === 'room' ? 'sheet' : 'room';
    $('zoom').textContent = stage.zoom === 'room' ? 'Whole sheet' : 'Fit to room';
    $('zoom').setAttribute('aria-pressed', String(stage.zoom === 'sheet'));
    stage.refit();
  });
  $<HTMLInputElement>('freq').addEventListener('input', (e) => setFreq(sliderToF(+(e.target as HTMLInputElement).value)));
  $('modechips').addEventListener('click', (ev) => {
    const b = (ev.target as HTMLElement).closest<HTMLElement>('[data-f]');
    if (b) setFreq(+b.dataset.f!);
  });
  setFreq(s.freq);
  window.setInterval(seatReadout, 300);
}

function seatReadout(): void {
  if (s.view === 'modes') {
    const v = stage.seatLevel;
    $('seat-level').textContent = !isFinite(v) ? 'settling…'
      : `Listener: ${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(0)} dB vs room · ${v < -5 ? 'sitting in a null' : v > 4 ? 'a hot spot' : 'about average'}`;
  } else if (s.view === 'clarity' && s.measurement) {
    const p = s.plan, l = nearestAir(p, p.lis);
    const v = s.measurement.clarity[l.y * p.w + l.x];
    $('seat-clarity').textContent = isFinite(v)
      ? `Listener: ${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)} dB · drag the listener to explore`
      : 'No sound reaches the listener';
  }
}

function syncModeChips(): void {
  const modes = s.measurement?.metrics.modes.filter((m) => m.f <= 400) ?? [];
  $('modechips').innerHTML = modes.map((m) => `<button data-f="${m.f.toFixed(1)}" title="Tune to this resonance">${m.f.toFixed(0)} Hz</button>`).join('');
}

// ---------- report, purpose, status ----------

function buildPurposes(): void {
  $('purposes').innerHTML = (Object.keys(PURPOSES) as PurposeKey[]).map((k) =>
    `<button class="chip" role="radio" data-purpose="${k}" aria-checked="false" title="${esc(PURPOSES[k].blurb)}">${esc(PURPOSES[k].label)}</button>`).join('');
  $('purposes').addEventListener('click', (ev) => {
    const b = (ev.target as HTMLElement).closest<HTMLElement>('[data-purpose]');
    if (!b || s.busy === 'advising') return;
    s.purpose = b.dataset.purpose as PurposeKey;
    emit('purpose');
    persist();
  });
}

function syncStatus(): void {
  for (const b of $('purposes').querySelectorAll<HTMLElement>('[data-purpose]')) b.setAttribute('aria-checked', String(b.dataset.purpose === s.purpose));
  $('status').textContent =
    s.busy === 'advising' ? 'Advisor at work'
    : s.busy === 'measuring' ? 'Measuring…'
    : s.stale ? 'Changed' : s.measurement ? 'Up to date' : '';
  $<HTMLButtonElement>('advise').disabled = s.busy === 'advising';
  $<HTMLButtonElement>('pin').disabled = !s.measurement || s.stale;
  $('report').classList.toggle('stale', s.stale || !s.measurement);
}

on(['measurement', 'purpose', 'ref'], () => { renderReport(s); syncModeChips(); seatReadout(); });
on(['busy', 'measurement', 'purpose', 'ref'], syncStatus);

// ---------- advisor ----------

let roundGains: number[] = [];
let advisorBefore: Measurement | null = null;

function startAdvisor(): void {
  if (s.busy === 'advising') return;
  clearTimeout(measureTimer);
  advisorBefore = s.stale ? null : s.measurement;
  const w = s.busy === 'idle' && worker ? worker : freshWorker();
  jobId++;
  setBusy('advising');
  stage.advisor = { shortlist: [], tested: 0, chosen: [] };
  $('trace').innerHTML = `<li class="note">Listening to the room as it is…</li>`;
  const job: Job = { type: 'advise', id: jobId, plan: s.plan, purpose: s.purpose, budget: s.budget };
  w.postMessage(job);
  advanceCoach(2);
}

const sgn = (v: number): string => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}`;
const rtTxt = (v: number): string => (isFinite(v) ? `${v.toFixed(2)} s` : 'unmeasurable');

function onAdvisor(e: AdvisorEvent): void {
  const trace = $('trace');
  const adv = stage.advisor;
  if (e.type === 'baseline') {
    trace.innerHTML = `<li><div class="rnd"><span>As it stands</span><span>fit ${e.fit.score.toFixed(0)}</span></div>
      Reverb ${rtTxt(e.metrics.rt60)}, clarity ${sgn(e.metrics.c50)} dB. ${e.segments} stretches of bare wall could take a panel (glass, doors and furniture are left alone).</li>`;
  } else if (e.type === 'round') {
    roundGains = [];
    if (adv) { adv.shortlist = e.shortlist; adv.tested = 0; }
    trace.insertAdjacentHTML('beforeend',
      `<li id="rnd-${e.round}"><div class="rnd"><span>Section ${e.round}</span><span class="g"></span></div>
       <div class="bars">${e.shortlist.map(() => '<i class="pending"></i>').join('')}</div>
       <span class="t">Shortlisted the ${e.shortlist.length} places where sound hits the walls hardest. Simulating each…</span></li>`);
    trace.lastElementChild?.scrollIntoView({ block: 'nearest', behavior: reducedMotion ? 'auto' : 'smooth' });
  } else if (e.type === 'tested') {
    roundGains[e.index] = e.gain;
    if (adv) adv.tested = e.index + 1;
    const bars = trace.querySelectorAll<HTMLElement>(`#rnd-${e.round} .bars i`);
    const top = Math.max(1, ...roundGains.filter((g) => g !== undefined));
    roundGains.forEach((g, i) => {
      if (g === undefined || !bars[i]) return;
      bars[i].className = g <= 0 ? 'neg' : '';
      bars[i].style.height = `${Math.max(3, (Math.max(0, g) / top) * 100)}%`;
      bars[i].title = `${sgn(g)} points`;
    });
  } else if (e.type === 'chosen') {
    if (adv) { adv.chosen.push(e.segment); adv.shortlist = []; }
    const li = trace.querySelector<HTMLElement>(`#rnd-${e.round}`);
    li?.querySelectorAll<HTMLElement>('.bars i')[e.index]?.classList.add('win');
    if (li) {
      li.querySelector('.g')!.textContent = `${sgn(e.gain)} → fit ${e.fit.score.toFixed(0)}`;
      li.querySelector('.t')!.textContent =
        `Best of ${roundGains.length}: ${describeSegment(e.segment, s.plan)}. Reverb now ${rtTxt(e.metrics.rt60)}, clarity ${sgn(e.metrics.c50)} dB.`;
    }
  } else if (e.type === 'stopped') {
    if (adv) adv.shortlist = [];
    const last = trace.lastElementChild;
    if (last?.querySelector('.bars') && !last.querySelector('.win')) last.remove();
    trace.insertAdjacentHTML('beforeend', `<li class="note">${esc(e.reason)}</li>`);
  } else if (e.type === 'done') {
    stage.advisor = null;
    setBusy('idle');
    if (!e.panels.length) {
      if (s.stale) requestMeasure(0);
      return;
    }
    pushUndo();
    s.plan.mat = e.mat;
    if (advisorBefore) { s.ref = { m: advisorBefore, label: 'Before treatment' }; emit('ref'); }
    const pu = PURPOSES[s.purpose];
    const short = isFinite(e.after.rt60) && e.after.rt60 > pu.rt[1] * 1.12;
    trace.insertAdjacentHTML('beforeend',
      `<li class="sum"><b>${e.panels.length} section${e.panels.length > 1 ? 's' : ''} placed</b>
       ${e.sims} rooms simulated in ${(e.ms / 1000).toFixed(1)} s at half resolution: reverb ${rtTxt(e.before.rt60)} → ${rtTxt(e.after.rt60)},
       clarity ${sgn(e.before.c50)} → ${sgn(e.after.c50)} dB. The report above is now re-measuring at full resolution${advisorBefore ? ' and will show the change against Before' : ''}.
       ${short ? `<br>Still above the ${pu.rt[1].toFixed(2)} s target: this room needs more absorption than ${e.panels.length} sections. Raise the count, add a rug, or soften the ceiling.` : ''}
       <div class="acts"><button class="btn small" id="adv-undo">Remove these panels</button>${advisorBefore ? '<button class="btn small" id="adv-hear">Hear before / after</button>' : ''}</div></li>`);
    trace.lastElementChild?.scrollIntoView({ block: 'nearest', behavior: reducedMotion ? 'auto' : 'smooth' });
    $('adv-undo').addEventListener('click', (ev) => {
      swapPlan(undoStack, redoStack);
      (ev.target as HTMLButtonElement).disabled = true;
    });
    document.getElementById('adv-hear')?.addEventListener('click', () => {
      void hear(audio.mode === 'ref' ? 'room' : 'ref');
    });
    planChanged();
  }
}

function buildAdvisor(): void {
  $('advise').addEventListener('click', startAdvisor);
  const step = (d: number): void => {
    s.budget = Math.max(1, Math.min(8, s.budget + d));
    syncInputs();
    persist();
  };
  $('budget-dec').addEventListener('click', () => step(-1));
  $('budget-inc').addEventListener('click', () => step(1));
}

// ---------- listening ----------

const audio = new AudioEngine();
let sound: SoundKey = 'guitar';
const SOUNDS: { key: SoundKey; label: string; title: string }[] = [
  { key: 'guitar', label: 'Guitar', title: 'A plucked-string figure' },
  { key: 'clap', label: 'Clap', title: 'The classic room test' },
  { key: 'drums', label: 'Drums', title: 'Kick, snare and hats' },
  { key: 'voice', label: 'Your voice', title: 'Record up to 8 seconds, then hear yourself in this room' },
  { key: 'file', label: 'Open file…', title: 'Any audio file on this device; it stays on this device' },
];

function syncTransport(): void {
  for (const b of $('sounds').querySelectorAll<HTMLElement>('[data-sound]')) {
    const k = b.dataset.sound as SoundKey;
    b.setAttribute('aria-checked', String(k === sound));
    if (k === 'voice') {
      b.dataset.rec = audio.recording ? '1' : '0';
      b.innerHTML = audio.recording ? 'Recording… <small>tap to stop</small>' : audio.has('voice') ? 'Your voice <small>tap again to redo</small>' : 'Your voice <small>record</small>';
    }
  }
  const playing = audio.playing !== null;
  $('play').setAttribute('aria-pressed', String(playing));
  $('play-lbl').textContent = playing ? 'Stop' : 'Listen';
  const ab = $('ab');
  const refBtn = ab.querySelector<HTMLElement>('[data-mode="ref"]')!;
  refBtn.hidden = !s.ref;
  if (!s.ref && audio.mode === 'ref') audio.setMode('room');
  for (const b of ab.querySelectorAll<HTMLElement>('[data-mode]')) b.setAttribute('aria-checked', String(b.dataset.mode === audio.mode));
}

async function startPlayback(): Promise<void> {
  try {
    await audio.ensure();
    await audio.setResponse('room', s.measurement);
    await audio.setResponse('ref', s.ref?.m ?? null);
    await audio.play(sound);
    advanceCoach(1);
  } catch (err) {
    toast(err instanceof Error ? err.message : 'Audio could not start.');
  }
  syncTransport();
}

async function hear(mode: ListenMode): Promise<void> {
  audio.setMode(mode);
  if (!audio.playing) await startPlayback();
  syncTransport();
}

async function recordVoice(): Promise<void> {
  if (audio.recording) { audio.stopRecording(); return; }
  audio.stop();
  try {
    const take = audio.record(8);
    // the permission prompt resolves before recording actually starts
    window.setTimeout(syncTransport, 300);
    window.setTimeout(syncTransport, 1200);
    await take;
    sound = 'voice';
    await startPlayback();
  } catch (err) {
    const denied = err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'NotFoundError');
    toast(denied ? 'No microphone available or permission declined. You can still open an audio file.' : err instanceof Error ? err.message : 'Recording failed.', 5000);
  }
  syncTransport();
}

function buildTransport(): void {
  $('sounds').innerHTML = SOUNDS.map((x) =>
    `<button class="chip${x.key === 'voice' ? ' rec' : ''}" role="radio" data-sound="${x.key}" aria-checked="false" title="${esc(x.title)}">${x.label}</button>`).join('');
  $('sounds').addEventListener('click', (ev) => {
    const b = (ev.target as HTMLElement).closest<HTMLElement>('[data-sound]');
    if (!b) return;
    const k = b.dataset.sound as SoundKey;
    if (k === 'file') { $<HTMLInputElement>('file').click(); return; }
    if (k === 'voice' && (audio.recording || !audio.has('voice') || sound === 'voice')) { void recordVoice(); return; }
    sound = k;
    void startPlayback();
  });
  $<HTMLInputElement>('file').addEventListener('change', async (ev) => {
    const input = ev.target as HTMLInputElement;
    const f = input.files?.[0];
    input.value = '';
    if (!f) return;
    try {
      await audio.loadFile(f);
      sound = 'file';
      await startPlayback();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not open that file.');
    }
  });
  $('play').addEventListener('click', () => {
    if (audio.playing) { audio.stop(); syncTransport(); } else void startPlayback();
  });
  $('ab').addEventListener('click', (ev) => {
    const b = (ev.target as HTMLElement).closest<HTMLElement>('[data-mode]');
    if (b) void hear(b.dataset.mode as ListenMode);
  });
  $('pin').addEventListener('click', () => {
    if (!s.measurement) return;
    s.ref = { m: s.measurement, label: 'Pinned' };
    emit('ref');
    toast('Pinned as Before. Change the room, then flip between Before and Room.');
  });
  on('ref', () => { void audio.setResponse('ref', s.ref?.m ?? null); syncTransport(); });

  // output scope
  const cv = $<HTMLCanvasElement>('scope');
  const c = cv.getContext('2d')!;
  const buf = new Float32Array(1024);
  const draw = (): void => {
    requestAnimationFrame(draw);
    c.clearRect(0, 0, cv.width, cv.height);
    c.strokeStyle = '#1a1d36';
    c.lineWidth = 1.2;
    c.beginPath();
    if (audio.scope(buf)) {
      for (let x = 0; x < cv.width; x++) {
        const v = buf[Math.floor((x / cv.width) * buf.length)];
        const y = cv.height / 2 - v * cv.height * 0.9;
        if (x === 0) c.moveTo(x, y); else c.lineTo(x, y);
      }
    } else {
      c.moveTo(0, cv.height / 2);
      c.lineTo(cv.width, cv.height / 2);
    }
    c.stroke();
  };
  draw();
}

// ---------- onboarding ----------

const COACH = [
  'Tap anywhere in the room to drop a sound and watch where it goes.',
  'Press Listen below, then flip between Dry and Room to hear what the walls add.',
  'Now change the room: draw, repaint a wall, or ask the Advisor to place panels.',
];

const COACH_DONE = (1 << COACH.length) - 1;

/** `s.coach` is a bitmask of finished steps; the guide shows the first unfinished one. */
function syncCoach(): void {
  const el = $('coach');
  const next = COACH.findIndex((_, i) => !(s.coach & (1 << i)));
  const show = s.seenIntro && next >= 0;
  el.hidden = !show;
  if (!show) return;
  const done = COACH.filter((_, i) => s.coach & (1 << i)).length;
  $('coach-n').textContent = `${done + 1}/${COACH.length}`;
  $('coach-t').textContent = COACH[next];
}

/** Steps can be completed in any order: the guide follows the user, not the other way round. */
function advanceCoach(step: number): void {
  if (!s.seenIntro || s.coach & (1 << step)) return;
  s.coach |= 1 << step;
  if (s.coach === COACH_DONE) toast('That is the whole loop: see it, hear it, change it.');
  syncCoach();
  persist();
}

function drawThumb(cv: HTMLCanvasElement, p: Plan): void {
  cv.width = p.w;
  cv.height = p.h;
  const c = cv.getContext('2d')!;
  const colors = new Map(MATERIALS.map((m) => [m.id, m.color]));
  for (let y = 1; y < p.h - 1; y++) {
    for (let x = 1; x < p.w - 1; x++) {
      const m = p.mat[y * p.w + x];
      if (!m || m === OPEN) continue;
      c.fillStyle = colors.get(m) ?? '#1a1d36';
      c.fillRect(x, y, 1, 1);
    }
  }
  c.fillStyle = '#e2432b';
  c.beginPath(); c.arc(p.src.x, p.src.y, 3.5, 0, 7); c.fill();
  c.strokeStyle = '#1a1d36'; c.lineWidth = 1.5;
  c.beginPath(); c.arc(p.lis.x, p.lis.y, 3.5, 0, 7); c.stroke();
}

function openIntro(): void {
  const dlg = $<HTMLDialogElement>('intro');
  dlg.showModal();
  // showModal focuses the first room card, which on a short screen scrolls the title away
  dlg.scrollTop = 0;
  requestAnimationFrame(() => { dlg.scrollTop = 0; });
}

function buildIntro(): void {
  const dlg = $<HTMLDialogElement>('intro');
  const box = $('intro-presets');
  const cards = [...PRESETS.map((p) => ({ key: p.key, title: p.title, blurb: p.blurb, plan: p.build() })),
    { key: 'blank', title: 'Blank sheet', blurb: 'Open ground. Draw your own room from nothing.', plan: blankPlan() }];
  for (const card of cards) {
    const b = document.createElement('button');
    b.className = 'preset';
    b.innerHTML = `<canvas aria-hidden="true"></canvas><span>${esc(card.title)}</span><small>${esc(card.blurb)}</small>`;
    drawThumb(b.querySelector('canvas')!, card.plan);
    b.addEventListener('click', () => {
      s.seenIntro = true;
      s.coach = 0;
      dlg.close();
      loadPreset(card.key);
      undoStack.length = 0;
      syncUndo();
      if (card.key === 'blank') setTool('room');
      syncCoach();
    });
    box.append(b);
  }
  dlg.addEventListener('close', () => {
    s.seenIntro = true;
    syncCoach();
    persist();
  });
  $('coach-x').addEventListener('click', () => { s.coach = COACH_DONE; syncCoach(); persist(); });

  const about = $<HTMLDialogElement>('about');
  $('about-open').addEventListener('click', () => about.showModal());
  $('about-close').addEventListener('click', () => about.close());
  about.addEventListener('click', (ev) => { if (ev.target === about) about.close(); });
  $('replay-intro').addEventListener('click', () => { about.close(); openIntro(); });
}

// ---------- top bar & keys ----------

function buildBar(): void {
  $('undo').addEventListener('click', () => swapPlan(undoStack, redoStack));
  $('redo').addEventListener('click', () => swapPlan(redoStack, undoStack));
  $('share').addEventListener('click', async () => {
    const url = `${location.origin}${location.pathname}#r=${encodePlan(s.plan)}`;
    try {
      await navigator.clipboard.writeText(url);
      toast('Link copied. It contains the whole room; nothing is stored on a server.');
    } catch {
      history.replaceState(null, '', url);
      toast('Clipboard is blocked, so the link is now in the address bar.');
    }
  });

  window.addEventListener('keydown', (ev) => {
    const t = ev.target as HTMLElement;
    if (t.closest('input, select, textarea, dialog') || ev.altKey) return;
    const k = ev.key.toLowerCase();
    if ((ev.metaKey || ev.ctrlKey) && k === 'z') {
      ev.preventDefault();
      if (ev.shiftKey) swapPlan(redoStack, undoStack); else swapPlan(undoStack, redoStack);
      return;
    }
    if (ev.metaKey || ev.ctrlKey) return;
    const tool = TOOLS.find((x) => x.hot === k);
    if (tool) { setTool(tool.key); return; }
    if (k === '1') setView('waves');
    else if (k === '2') setView('modes');
    else if (k === '3') setView('clarity');
    else if (k === ' ' && !t.closest('button')) { ev.preventDefault(); $('play').click(); }
  });
}

// ---------- go ----------

buildTools();
buildInputs();
buildViews();
buildPurposes();
buildAdvisor();
buildTransport();
buildIntro();
buildBar();
syncTools();
syncInputs();
syncUndo();
syncTransport();
syncStatus();
syncCoach();
renderReport(s);
startMeasure();

// dev builds expose internals for inspection and automated checks
if (import.meta.env.DEV) (window as unknown as Record<string, unknown>).__roomtone = { s, audio, stage };

if (brokenLink) toast('That shared link was damaged, so here is your last room instead.', 6000);
if (shared) {
  s.seenIntro = true;
  history.replaceState(null, '', location.pathname + location.search);
  toast(`Opened shared room “${s.plan.name}”.`);
  syncCoach();
} else if (!s.seenIntro) {
  openIntro();
} else if (!reducedMotion) {
  stage.ping();
}
