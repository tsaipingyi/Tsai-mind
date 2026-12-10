import type { ISODate, ISOTime, Metric } from './types.js';
import { MAX_METRICS, MAX_METRIC_HISTORY } from './store.js';

export interface MetricInput {
  /** Existing metric to update; without it the metric is found by name, or created. */
  id?: string;
  name?: string;
  /** New value. `null` clears it; leave it out to change only unit / target / name. */
  value?: number | null;
  unit?: string | null;
  target?: number | null;
  /** Day the value belongs to (default: today). */
  date?: ISODate;
}

export interface MetricContext {
  now: ISOTime;
  today: ISODate;
  newId: () => string;
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Record a KPI value. Returns a new array (the input is not modified); throws when the input cannot
 * be applied. One history point is kept per day, the most recent MAX_METRIC_HISTORY days.
 */
export function recordMetric(metrics: Metric[] | undefined, input: MetricInput, ctx: MetricContext): Metric[] {
  const list = (metrics ?? []).map((m) => ({ ...m, history: [...(m.history ?? [])] }));
  let m = input.id ? list.find((x) => x.id === input.id) : undefined;
  if (!m && input.name) m = list.find((x) => sameName(x.name, input.name!));
  if (!m) {
    const name = (input.name ?? '').trim();
    if (!name) throw new Error(input.id ? `metric ${input.id} not found` : 'a metric needs a name');
    if (list.length >= MAX_METRICS) throw new Error(`at most ${MAX_METRICS} metrics on one node`);
    m = { id: ctx.newId(), name, unit: null, target: null, value: null, updatedAt: null, history: [] };
    list.push(m);
  } else if (input.id && input.name !== undefined && input.name.trim()) m.name = input.name.trim();
  if (input.unit !== undefined) m.unit = input.unit === null || input.unit.trim() === '' ? null : input.unit.trim();
  if (input.target !== undefined) {
    if (input.target !== null && !Number.isFinite(input.target)) throw new Error('target must be a number');
    m.target = input.target;
  }
  if (input.value !== undefined) {
    if (input.value !== null && !Number.isFinite(input.value)) throw new Error('value must be a number');
    m.value = input.value;
    m.updatedAt = ctx.now;
    if (input.value !== null) {
      const date = input.date ?? ctx.today;
      const history = m.history.filter((h) => h.date !== date);
      history.push({ date, value: input.value });
      history.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      m.history = history.slice(-MAX_METRIC_HISTORY);
      // a backfilled older day must not replace the headline value
      const last = m.history[m.history.length - 1]!;
      m.value = last.value;
    }
  }
  return list;
}

export function removeMetric(metrics: Metric[] | undefined, id: string): Metric[] {
  return (metrics ?? []).filter((m) => m.id !== id);
}

/** value / target (may exceed 1), or null when either is missing or the target is 0. */
export function metricRatio(m: Pick<Metric, 'value' | 'target'>): number | null {
  if (m.value == null || m.target == null || m.target === 0) return null;
  return m.value / m.target;
}

/** "1,500 台" / "63.5%" / "—": a metric value with its unit. */
export function formatMetric(value: number | null, unit: string | null): string {
  if (value == null) return '—';
  const n = Math.abs(value) >= 1000 ? value.toLocaleString('en-US', { maximumFractionDigits: 2 }) : String(Math.round(value * 100) / 100);
  if (!unit) return n;
  return /^[%％]/.test(unit) ? `${n}${unit}` : `${n} ${unit}`;
}
