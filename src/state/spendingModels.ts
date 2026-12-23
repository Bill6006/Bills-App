/** View models for the Spending screen. */
import { addDaysMs, addMonthsKey, fmtMonthLong, fmtRange, isoDate, monthEndMs, monthStartMs, parseISOToMs, type IsoDate, type MonthKey } from '../engine/dates';
import { round2 } from '../engine/money';
import type { PlanEngine } from '../engine/plan';
import {
  entriesInRange, monthSpendingLimit, monthSummary, nextPeriod, periodForDate, periodSpendingLimit, prevPeriod, snapshotForRange, transfersInRange, type CategoryRow, type Period, type Snapshot,
} from '../engine/spending';
import { MISC_ID, type AppData, type SpendEntry, type SpendTransfer } from '../engine/types';

export type Scope = { kind: 'period'; period: Period } | { kind: 'month'; mk: MonthKey };

/**
 * Overall spending for a pay period or month: the spending limit (the real spending money, see periodSpendingLimit),
 * what's logged, what's left of it, and how far the budgets go past it (0 when they fit). Budget allocations are
 * per budget and stay in the snapshot.
 */
export interface SpendTotals { limit: number; spent: number; remaining: number; budgets: number; overBudgeted: number }

export function spendTotals(snapshot: Snapshot, limit: number): SpendTotals {
  const spent = round2(snapshot.totals.spent);
  const budgets = round2(snapshot.totals.budget);
  const over = round2(budgets - limit);
  return { limit: round2(limit), spent, remaining: round2(limit - spent), budgets, overBudgeted: over > 0.004 ? over : 0 };
}

export function scopeRange(engine: PlanEngine, scope: Scope): { startMs: number; endMs: number; title: string; snapshot: Snapshot; totals: SpendTotals } {
  if (scope.kind === 'period') {
    const snapshot = snapshotForRange(engine, scope.period.startMs, scope.period.endMs);
    const limit = periodSpendingLimit(engine, scope.period.startMs, scope.period.endMs, snapshot.totals.budget);
    return { startMs: scope.period.startMs, endMs: scope.period.endMs, title: fmtRange(scope.period.startMs, scope.period.endMs), snapshot, totals: spendTotals(snapshot, limit) };
  }
  // v117 "Month": pay periods that end in the month (its budgets add up per period, and so does its spending money).
  const snapshot = monthSummary(engine, scope.mk);
  return { startMs: monthStartMs(scope.mk), endMs: monthEndMs(scope.mk), title: fmtMonthLong(scope.mk), snapshot, totals: spendTotals(snapshot, monthSpendingLimit(engine, scope.mk)) };
}

export function shiftScope(engine: PlanEngine, scope: Scope, dir: -1 | 1): Scope {
  if (scope.kind === 'period') return { kind: 'period', period: dir < 0 ? prevPeriod(engine, scope.period) : nextPeriod(engine, scope.period) };
  return { kind: 'month', mk: addMonthsKey(scope.mk, dir) };
}

export function currentScope(engine: PlanEngine, kind: 'period' | 'month'): Scope {
  return kind === 'period' ? { kind: 'period', period: periodForDate(engine, engine.today()) } : { kind: 'month', mk: engine.today().slice(0, 7) };
}

export interface BudgetOption { id: string; name: string; archived?: boolean }

/** Budgets you can log against: your budgets in order, then Unassigned. */
export function budgetOptions(data: AppData, includeId?: string): BudgetOption[] {
  const byId = new Map(data.extras.map((x) => [x.id, x]));
  const ordered = data.order.extras.map((id) => byId.get(id)).filter(Boolean) as AppData['extras'];
  for (const x of data.extras) if (!ordered.includes(x)) ordered.push(x);
  const out: BudgetOption[] = ordered.map((x) => ({ id: x.id, name: x.name || 'Budget' }));
  out.push({ id: MISC_ID, name: 'Unassigned' });
  if (includeId && !out.some((o) => o.id === includeId)) {
    const e = data.spendEntries.find((x) => x.extraId === includeId);
    out.push({ id: includeId, name: e?.extraName || 'Archived budget', archived: true });
  }
  return out;
}

export function displayName(data: AppData, id: string, fallback?: string): string {
  if (id === MISC_ID) return 'Unassigned';
  return data.extras.find((x) => x.id === id)?.name || fallback || 'Archived budget';
}

export function isArchived(data: AppData, id: string): boolean {
  return id !== MISC_ID && !data.extras.some((x) => x.id === id);
}

/** Budgets in display order (your order, Unassigned last, archived after). */
export function orderedRows(data: AppData, snap: Snapshot): CategoryRow[] {
  const pos = new Map(data.order.extras.map((id, i) => [id, i]));
  const rank = (r: CategoryRow) => (r.id === MISC_ID ? 10_000 : isArchived(data, r.id) ? 20_000 : pos.get(r.id) ?? 5_000);
  return [...snap.items].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

export function meterTone(row: CategoryRow): 'bad' | 'warn' | 'good' | undefined {
  const budget = Math.max(0, row.budget), spent = Math.max(0, row.spent);
  if (budget <= 0) return spent > 0 ? 'bad' : undefined;
  if (spent > budget + 0.004) return 'bad';
  if (spent >= budget * 0.9) return 'warn';
  return undefined;
}

export function rangeEntries(data: AppData, startMs: number, endMs: number): SpendEntry[] {
  return entriesInRange(data.spendEntries, startMs, endMs);
}

export function rangeTransfers(data: AppData, startMs: number, endMs: number): SpendTransfer[] {
  return transfersInRange(data.spendTransfers, startMs, endMs).sort((a, b) => b.date.localeCompare(a.date) || String(b.createdAt).localeCompare(String(a.createdAt)));
}

/** Remaining in each budget for the pay period containing `iso` (used to cap budget moves). */
export function availableOn(engine: PlanEngine, iso: IsoDate): Map<string, number> {
  const p = periodForDate(engine, iso);
  const snap = snapshotForRange(engine, p.startMs, p.endMs);
  return new Map(snap.items.map((r) => [r.id, r.remaining]));
}

export interface HistoryGroup { key: string; title: string; startMs: number; endMs: number; total: number; entries: SpendEntry[] }

/** All logs grouped by pay period, newest first; optional case-insensitive search on note or budget. */
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

/** What a search finds in History: words in the note or budget, an amount ("45.10", "$45", "1,200") or a date ("dec 10", "12/10"). */
export function historyMatch(query: string): (e: { note: string; amount: number; date: string }, budget: string) => boolean {
  const q = query.trim().toLowerCase();
  if (!q) return () => true;
  const tests: Array<(e: { amount: number; date: string }) => boolean> = [];
  const num = q.replace(/[,\s]/g, '');
  if (/^\$\d*\.?\d*$/.test(num) && num.length > 1) {
    // With a dollar sign: that amount, or that many whole dollars.
    const n = num.slice(1);
    tests.push((e) => { const a = Math.abs(e.amount).toFixed(2); return n.includes('.') ? a.startsWith(n) : a.split('.')[0] === n; });
  } else if (/^\d*\.?\d+$|^\d+\.$/.test(num)) tests.push((e) => Math.abs(e.amount).toFixed(2).includes(num));
  const word = /^([a-z]{3,9})\.?(?:\s+(\d{1,2}))?(?:,?\s+(\d{4}))?$/.exec(q);
  const slash = /^(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2}|\d{4}))?$/.exec(q);
  const month = word ? MONTHS.findIndex((m) => m.startsWith(word[1])) + 1 : slash ? Number(slash[1]) : 0;
  if (month) {
    const day = Number((word ?? slash)![2] || 0), y = (word ?? slash)![3], year = y ? (y.length === 2 ? `20${y}` : y) : '';
    tests.push((e) => Number(e.date.slice(5, 7)) === month && (!day || Number(e.date.slice(8, 10)) === day) && (!year || e.date.startsWith(year)));
  }
  if (/^\d{4}-\d{2}(-\d{2})?$/.test(q)) tests.push((e) => e.date.startsWith(q));
  return (e, budget) => e.note.toLowerCase().includes(q) || budget.toLowerCase().includes(q) || tests.some((t) => t(e));
}

export function historyGroups(engine: PlanEngine, query: string): HistoryGroup[] {
  const data = engine.data;
  const match = historyMatch(query);
  const list = data.spendEntries
    .filter((e) => match(e, displayName(data, e.extraId, e.extraName)))
    .sort((a, b) => b.date.localeCompare(a.date) || String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const groups = new Map<string, HistoryGroup>();
  const periodCache = new Map<string, Period>();
  for (const e of list) {
    let p = periodCache.get(e.date);
    if (!p) { p = periodForDate(engine, e.date); periodCache.set(e.date, p); }
    let g = groups.get(p.key);
    if (!g) { g = { key: p.key, title: fmtRange(p.startMs, p.endMs), startMs: p.startMs, endMs: p.endMs, total: 0, entries: [] }; groups.set(p.key, g); }
    g.entries.push(e);
    g.total = round2(g.total + e.amount);
  }
  return [...groups.values()].sort((a, b) => b.startMs - a.startMs);
}

/** A pay period's status against its spending limit: over it, at 90%+ of it, or current ('' when under). */
export function periodStatus(limit: number, spent: number, isCurrent: boolean): '' | 'bad' | 'warn' | 'save' {
  const lim = Math.max(0, Number(limit || 0));
  if (lim > 0 && spent > lim + 0.004) return 'bad';
  if (lim > 0 && spent >= round2(lim * 0.9)) return 'warn';
  if (lim <= 0 && spent > 0.004) return 'bad';
  if (isCurrent) return 'save';
  return '';
}

export interface PeriodBalance { kind: 'leftover' | 'remaining' | 'over' | 'even'; label: string; amount: number; note?: string }

/**
 * A pay period's spending limit minus what was logged: left over (a finished period, which could go to savings),
 * still remaining (a period not finished yet), over the limit, or exactly spent. Informational only.
 */
export function periodBalance(limit: number, spent: number, finished: boolean): PeriodBalance {
  const diff = round2(Number(limit || 0) - Number(spent || 0));
  if (diff < -0.004) return { kind: 'over', label: 'Over limit', amount: round2(-diff) };
  if (diff > 0.004) return finished ? { kind: 'leftover', label: 'Leftover', amount: diff, note: 'Potential additional savings' } : { kind: 'remaining', label: 'Remaining', amount: diff };
  return { kind: 'even', label: 'Fully spent', amount: 0 };
}

export function daysLeftIn(engine: PlanEngine, endMs: number): number {
  const t = parseISOToMs(engine.today());
  return Math.max(0, Math.round((endMs - t) / 86400000) + 1);
}

export const nextDayAfter = (ms: number) => addDaysMs(ms, 1);
export const isoOf = (ms: number) => isoDate(ms);
