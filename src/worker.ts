// Heavy lifting off the main thread. One job at a time; the page cancels a job
// by terminating this worker and starting a fresh one.

import { runAdvisor, type AdvisorEvent, type PurposeKey } from './core/advisor';
import { measure, type Measurement } from './core/measure';
import type { Plan } from './core/plan';

export type Job =
  | { type: 'measure'; id: number; plan: Plan }
  | { type: 'advise'; id: number; plan: Plan; purpose: PurposeKey; budget: number };

export type Reply =
  | { type: 'progress'; id: number; frac: number }
  | { type: 'measured'; id: number; result: Measurement }
  | { type: 'advisor'; id: number; event: AdvisorEvent }
  | { type: 'error'; id: number; message: string };

const post = (r: Reply, transfer: Transferable[] = []): void =>
  (self as unknown as Worker).postMessage(r, transfer);

self.onmessage = (ev: MessageEvent<Job>) => {
  const job = ev.data;
  try {
    if (job.type === 'measure') {
      const result = measure(job.plan, {}, (frac) => post({ type: 'progress', id: job.id, frac }));
      post({ type: 'measured', id: job.id, result }, [
        result.ir.buffer, result.irL.buffer, result.irR.buffer,
        result.clarity.buffer, result.late.buffer, result.early.buffer,
      ]);
    } else {
      runAdvisor(job.plan, job.purpose, job.budget, (event) => post({ type: 'advisor', id: job.id, event }));
    }
  } catch (err) {
    post({ type: 'error', id: job.id, message: err instanceof Error ? err.message : String(err) });
  }
};
