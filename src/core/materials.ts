// Surface materials. `alpha` is an approximate mid-band (≈500 Hz) Sabine absorption
// coefficient taken from typical handbook ranges. The solver is frequency-independent,
// so one number per material is all it can honour.

export interface Material {
  id: number;
  key: string;
  label: string;
  alpha: number;
  color: string;
  hint: string;
}

export const AIR = 0;
export const OPEN = 9;
export const PANEL = 8;

export const MATERIALS: Material[] = [
  { id: 1, key: 'concrete', label: 'Concrete / brick', alpha: 0.03, color: '#1a1d36', hint: 'Almost a mirror for sound' },
  { id: 2, key: 'drywall', label: 'Plasterboard', alpha: 0.08, color: '#4a4e70', hint: 'Typical interior wall' },
  { id: 3, key: 'glass', label: 'Glass', alpha: 0.05, color: '#6d8fe6', hint: 'Windows, hard and bright' },
  { id: 4, key: 'wood', label: 'Wood', alpha: 0.1, color: '#9a6a48', hint: 'Desks, doors, panelling' },
  { id: 5, key: 'shelf', label: 'Full bookshelf', alpha: 0.3, color: '#6f5433', hint: 'Absorbs a little, scatters a lot' },
  { id: 6, key: 'curtain', label: 'Heavy curtain', alpha: 0.5, color: '#b0688c', hint: 'Draped, floor to ceiling' },
  { id: 7, key: 'sofa', label: 'Upholstery', alpha: 0.6, color: '#5a7d6b', hint: 'Sofas, beds, armchairs' },
  { id: PANEL, key: 'panel', label: 'Acoustic panel', alpha: 0.9, color: '#d9a521', hint: '5 cm mineral wool' },
  { id: OPEN, key: 'open', label: 'Opening', alpha: 1, color: '#c9c2b2', hint: 'Doorway or open edge — sound leaves' },
];

const BY_ID = new Map(MATERIALS.map((m) => [m.id, m]));
export const materialOf = (id: number): Material | undefined => BY_ID.get(id);
export const alphaOf = (id: number): number => BY_ID.get(id)?.alpha ?? 0;

export const FLOORS = {
  hard: { label: 'Hard floor', alpha: 0.05 },
  rug: { label: 'Rug / carpet', alpha: 0.3 },
} as const;
export const CEILINGS = {
  plaster: { label: 'Plaster', alpha: 0.05 },
  tile: { label: 'Acoustic tile', alpha: 0.65 },
} as const;
export type FloorKey = keyof typeof FLOORS;
export type CeilingKey = keyof typeof CEILINGS;

/**
 * Absorption a locally reacting wall of specific admittance `beta` presents to a
 * diffuse *two-dimensional* field: reflection R(θ) = (cosθ − β)/(cosθ + β), averaged
 * over incidence angle with the cosθ flux weighting.
 */
export function diffuseAlpha2D(beta: number): number {
  const N = 400;
  let sum = 0;
  for (let i = 0; i < N; i++) {
    const th = ((i + 0.5) / N) * (Math.PI / 2);
    const c = Math.cos(th);
    sum += (4 * beta * c * c) / ((beta + c) * (beta + c));
  }
  // ∫α(θ)cosθ dθ / ∫cosθ dθ over a half-range of width π/2, where ∫cosθ = 1
  return sum * (Math.PI / 2 / N);
}

const betaCache = new Map<number, number>();

/**
 * Wall admittance for a given Sabine coefficient.
 *
 * A plan-view slice differs from the real room in two ways: sound meets the walls
 * 4/π times more often (2D mean free path πA/L versus 3D 4V/S), and a wall's
 * diffuse absorption is not its normal-incidence absorption. We therefore solve
 * for the admittance whose 2D diffuse absorption equals (π/4)·α, so that the
 * simulated decay rate lands on what Sabine predicts for the walls of the 3D room.
 */
export function betaFromAlpha(alpha: number): number {
  if (alpha >= 0.999) return 1; // a true opening: matched impedance
  if (alpha <= 0) return 0;
  const hit = betaCache.get(alpha);
  if (hit !== undefined) return hit;
  const target = (Math.PI / 4) * alpha;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (diffuseAlpha2D(mid) < target) lo = mid;
    else hi = mid;
  }
  const beta = (lo + hi) / 2;
  betaCache.set(alpha, beta);
  return beta;
}
