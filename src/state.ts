// Shared application state and a very small event bus.

import type { PurposeKey } from './core/advisor';
import type { Measurement } from './core/measure';
import type { Plan } from './core/plan';

export type Tool = 'tap' | 'wall' | 'room' | 'block' | 'paint' | 'erase';
export type View = 'waves' | 'modes' | 'clarity';

export interface State {
  plan: Plan;
  tool: Tool;
  material: number;
  view: View;
  purpose: PurposeKey;
  budget: number;
  speed: number;
  freq: number; // Hz, standing-wave view
  autoPing: boolean;
  measurement: Measurement | null;
  stale: boolean;
  busy: 'idle' | 'measuring' | 'advising';
  ref: { m: Measurement; label: string } | null;
  coach: number; // bitmask of finished guide steps
  seenIntro: boolean;
}

export type Evt =
  | 'plan' // geometry or surroundings changed
  | 'points' // source or listener moved
  | 'tool'
  | 'view'
  | 'measurement'
  | 'busy'
  | 'ref'
  | 'purpose'
  | 'coach'
  | 'freq';

const listeners = new Map<Evt, Set<() => void>>();

export const on = (evt: Evt | Evt[], fn: () => void): void => {
  for (const e of Array.isArray(evt) ? evt : [evt]) {
    if (!listeners.has(e)) listeners.set(e, new Set());
    listeners.get(e)!.add(fn);
  }
};

export const emit = (evt: Evt): void => {
  listeners.get(evt)?.forEach((fn) => fn());
};

export const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};

export const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
