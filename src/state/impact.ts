/**
 * What a change does to Unassigned (the spending money left after budgets) in the coming pay periods, worked out by
 * running the whole plan with and without the change, so bill timing, the cushion and the month's carry all count.
 * Used for live previews while you edit a bill, a budget, savings, a paycheck or a loan.
 */
import { isoDate, type IsoDate } from '../engine/dates';
import { amountOn, savingsGoalFor } from '../engine/amounts';
import { round2 } from '../engine/money';
import { PlanEngine } from '../engine/plan';
import { nextPeriod, periodForDate, snapshotForRange } from '../engine/spending';
import { getPaydaysForMonth } from '../engine/schedule';
import { ALL_FIXES, MISC_ID, type AppData, type RecurringItem } from '../engine/types';
import { paydayInfo } from './models';

export interface ImpactRow { startMs: number; endMs: number; before: number; after: number; diff: number }
export interface Suggestion { label: string; amount: number; per: 'paycheck' | 'month'; /** Lowering it this much covers the whole shortfall. */ covers: boolean }
export interface Impact {
  rows: ImpactRow[];
  /** Any pay period changed by at least a cent. */
  changed: boolean;
  /** The most any pay period would be short (Unassigned below zero), 0 when none. */
  shortBy: number;
  worst?: ImpactRow;
  /** Ways to make up the shortfall: lower savings or a per-paycheck budget by this much. */
  suggestions: Suggestion[];
}

/** Same engine options as the app's screens (all fixes on). */
const engineFor = (data: AppData, today: IsoDate) => new PlanEngine(data, { today, fixes: ALL_FIXES });

/** Unassigned for a pay period: spending money minus that period's budgets. */
function unassigned(engine: PlanEngine, startMs: number, endMs: number): number {
  const info = paydayInfo(engine, startMs);
  if (info) return round2(info.free);
  const misc = snapshotForRange(engine, startMs, endMs).items.find((r) => r.id === MISC_ID);
  return round2(misc ? misc.budget : 0);
}

export function unassignedImpact(before: AppData, after: AppData, today: IsoDate, opts: { count?: number; skipBudgetId?: string; skipSavings?: boolean } = {}): Impact {
  const eb = engineFor(before, today), ea = engineFor(after, today);
  const rows: ImpactRow[] = [];
  let p = periodForDate(eb, today);
  for (let i = 0; i < (opts.count ?? 4); i++) {
    const b = unassigned(eb, p.startMs, p.endMs), a = unassigned(ea, p.startMs, p.endMs);
    rows.push({ startMs: p.startMs, endMs: p.endMs, before: b, after: a, diff: round2(a - b) });
    p = nextPeriod(eb, p);
  }
  const changed = rows.some((r) => Math.abs(r.diff) >= 0.005);
  const worst = rows.reduce<ImpactRow | undefined>((w, r) => (r.after < 0 && (!w || r.after < w.after) ? r : w), undefined);
  const shortBy = worst ? round2(-worst.after) : 0;
  const suggestions: Suggestion[] = [];
  if (worst && shortBy > 0) {
    // Savings are split across the month's paydays, so each dollar a paycheck is that many dollars a month.
    const n = Math.max(1, getPaydaysForMonth(isoDate(worst.startMs).slice(0, 7), after.settings).length);
    const start = isoDate(worst.startMs);
    const goal = savingsGoalFor(after.settings, start.slice(0, 7));
    const needMonthly = round2(shortBy * n);
    if (!opts.skipSavings && goal > 0) suggestions.push({ label: 'Savings', amount: Math.min(goal, needMonthly), per: 'month', covers: goal >= needMonthly });
    const perPay = after.extras.filter((x: RecurringItem) => x.rule?.type === 'perpay' && x.id !== opts.skipBudgetId).map((x) => ({ name: x.name, amount: amountOn(x, start) })).filter((x) => x.amount > 0);
    for (const x of perPay.sort((a, b) => b.amount - a.amount)) {
      suggestions.push({ label: x.name || 'Budget', amount: Math.min(x.amount, shortBy), per: 'paycheck', covers: x.amount >= shortBy });
    }
  }
  return { rows, changed, shortBy, worst, suggestions };
}

/** A copy of the data with one bill, budget or extra income added or replaced. */
export function withItem(data: AppData, kind: 'bill' | 'budget' | 'income', item: RecurringItem): AppData {
  const put = (list: RecurringItem[]) => (list.some((x) => x.id === item.id) ? list.map((x) => (x.id === item.id ? item : x)) : [...list, item]);
  if (kind === 'bill') return { ...data, bills: put(data.bills) };
  if (kind === 'budget') return { ...data, extras: put(data.extras), order: { ...data.order, extras: data.order.extras.includes(item.id) ? data.order.extras : [...data.order.extras, item.id] } };
  return { ...data, settings: { ...data.settings, otherIncomes: put(data.settings.otherIncomes || []) } };
}
