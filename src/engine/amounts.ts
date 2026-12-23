/**
 * Amounts that change on a date. An item's `amount` is the latest one; `was` keeps the earlier ones, oldest first, each
 * used for dates before its `before`. So a change can start with the next payment and leave the past as it was.
 * Bills, budgets, extra income and paychecks use dates (YYYY-MM-DD); the monthly savings use months (YYYY-MM).
 */
import type { IsoDate, MonthKey } from './dates';
import { round2 } from './money';
import type { PastAmount, RecurringItem, Settings } from './types';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/, MONTH_RE = /^\d{4}-\d{2}$/;

/** Saved earlier amounts that make sense, oldest first (undefined when there are none). */
export function cleanPast(v: unknown, by: 'day' | 'month' = 'day'): PastAmount[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const re = by === 'day' ? DAY_RE : MONTH_RE;
  const out = new Map<string, PastAmount>();
  for (const p of v as Array<Partial<PastAmount> | null>) {
    if (!p || typeof p.before !== 'string' || !re.test(p.before) || typeof p.amount !== 'number' || !Number.isFinite(p.amount) || p.amount < 0) continue;
    out.set(p.before, { amount: round2(p.amount), before: p.before, ...(typeof p.made === 'string' && DAY_RE.test(p.made) ? { made: p.made } : {}) });
  }
  return out.size ? [...out.values()].sort((a, b) => a.before.localeCompare(b.before)) : undefined;
}

/** The amount used on a date (or in a month): the first earlier one that still applied then, else the latest. */
export const amountAt = (latest: number, past: PastAmount[] | undefined, on: string): number => past?.find((p) => on < p.before)?.amount ?? latest;

/** What a bill, budget or extra income costs on a date, before any one-time amount of its own. */
export const amountOn = (x: Pick<RecurringItem, 'amount' | 'was'>, iso: string): number => amountAt(round2(Number(x.amount) || 0), x.was ? cleanPast(x.was) : undefined, iso);

/** Every usual amount it has had, the latest first (a bank charge can be for any of them). */
export const amountsOf = (x: Pick<RecurringItem, 'amount' | 'was'>): number[] => [round2(Number(x.amount) || 0), ...(cleanPast(x.was) ?? []).map((p) => p.amount)];

/** The savings goal of a month. */
export const savingsGoalFor = (s: Pick<Settings, 'savings'>, mk: MonthKey): number => amountAt(Number(s.savings?.monthlyGoal || 0), s.savings?.was ? cleanPast(s.savings.was, 'month') : undefined, mk);

export interface Dated { amount: number; was?: PastAmount[] }
const dated = (amount: number, was: PastAmount[]): Dated => (was.length ? { amount, was } : { amount });
const same = (a: number, b: number) => Math.abs(a - b) < 0.005;

/**
 * The new amount from `from` on; everything before keeps what it had. `made`: the day you changed it. `keepLater`: a
 * change already known to start after `from` still starts then (an old charge can't undo a newer price).
 */
export function startAmount(x: Dated, amount: number, from: string, made?: IsoDate, keepLater = false): Dated {
  const past = x.was ?? [];
  const until = amountAt(x.amount, past.filter((p) => p.before >= from), '');
  const was = past.filter((p) => p.before < from);
  if (!same(until, amount)) was.push({ amount: until, before: from, ...(made ? { made } : {}) });
  const later = keepLater ? past.filter((p) => p.before > from) : [];
  if (later.length) return dated(x.amount, [...was, { ...later[0], amount }, ...later.slice(1)]);
  return dated(amount, was);
}

/** It was always this: the past is corrected too, back to the last change that already started (if any). */
export function correctAmount(x: Dated, amount: number, now: string): Dated {
  return dated(amount, (x.was ?? []).filter((p) => p.before <= now));
}

/** The amounts as they were known on `day`: changes made that day or later are taken back. */
export function knownOn(x: Dated, day: IsoDate): Dated {
  let amount = x.amount;
  const was: PastAmount[] = [];
  // From the newest back: without a change, what came before it simply went on.
  for (const p of [...(x.was ?? [])].reverse()) {
    if ((p.made ?? p.before) < day) { was.unshift(p); continue; }
    if (was.length) was[0] = { ...was[0], amount: p.amount }; else amount = p.amount;
  }
  return dated(amount, was);
}
