/**
 * Keeping what already happened when an amount changes. A month's paydays all move the same amount to Bills, so once its
 * first payday has passed, that amount is a fact: the month keeps it, and the change is made up on the 1st of the next
 * month (or right away when the account would dip under the cushion). See PastMove.
 */
import { addMonthsKey, isMonthKey, isoDate, type IsoDate, type MonthKey } from './dates';
import { knownOn } from './amounts';
import { round2 } from './money';
import { PlanEngine, type MonthPlan } from './plan';
import { getPaydaysForMonth } from './schedule';
import { ALL_FIXES, type AppData, type PastAmount, type PastMove, type RecurringItem, type Settings } from './types';

/** Saved kept moves that make sense, oldest month first (undefined when there are none). */
export function cleanPastMoves(v: unknown): PastMove[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const ok = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const out = new Map<MonthKey, PastMove>();
  for (const m of v as Array<Partial<PastMove> | null>) {
    if (!m || !isMonthKey(m.month) || !ok(m.bills) || !Number.isInteger(m.paydays) || m.paydays! < 1) continue;
    out.set(m.month, { month: m.month, bills: round2(m.bills), ...(ok(m.extra) && m.extra > 0 ? { extra: round2(m.extra) } : {}), paydays: m.paydays! });
  }
  return out.size ? [...out.values()].sort((a, b) => a.month.localeCompare(b.month)) : undefined;
}

/** A month's first payday has passed (today's counts once you check its move off on Home). */
export function movesStarted(d: AppData, mk: MonthKey, today: IsoDate, what: 'bills' | 'savings' = 'bills'): boolean {
  const first = getPaydaysForMonth(mk, d.settings)[0];
  if (first == null) return false;
  const iso = isoDate(first);
  return iso < today || (iso === today && !!d.prefs.paydayChecks?.[iso]?.[what]);
}

/** Where a new savings amount starts: this month while its first payday is still ahead, else next month. */
export const savingsStart = (d: AppData, today: IsoDate): MonthKey => {
  const mk = today.slice(0, 7);
  return movesStarted(d, mk, today, 'savings') ? addMonthsKey(mk, 1) : mk;
};

const planner = (d: AppData, today: IsoDate) => new PlanEngine(d, { today, fixes: ALL_FIXES });
const without = (d: AppData): AppData => ({ ...d, settings: { ...d.settings, pastMoves: undefined } });
const same = (a: number, b: number) => Math.abs(a - b) < 0.005;
const samePlan = (a: MonthPlan, b: MonthPlan) => same(a.billsPerPaycheck, b.billsPerPaycheck) && same(a.extraFunding, b.extraFunding);
export function setPastMoves(s: Settings, moves: PastMove[] | undefined) {
  if (moves?.length) s.pastMoves = moves; else delete s.pastMoves;
}

/** How far back a change can start (a price your bank charged a while ago). */
const MONTHS_BACK = 12;

/**
 * After a change to `after` (which was `before`): months whose paydays already started moving money keep the moves they
 * had. Only months the change would have rewritten are kept.
 */
export function keepPastMoves(before: AppData, after: AppData, today: IsoDate): void {
  const was = planner(before, today), now = planner(after, today);
  const kept = new Map((cleanPastMoves(after.settings.pastMoves) ?? []).map((m) => [m.month, m]));
  for (let i = -MONTHS_BACK; i <= 0; i++) {
    const mk = addMonthsKey(today.slice(0, 7), i);
    if (!movesStarted(before, mk, today)) continue;
    const a = was.plan(mk), b = now.plan(mk);
    if (a.paydays.length !== b.paydays.length || samePlan(a, b)) continue;
    const had = kept.get(mk);
    // Already kept: only what the month needs on top changed, and that's worked out fresh.
    if (had && same(had.bills, a.billsPerPaycheck)) continue;
    kept.set(mk, { month: mk, bills: a.billsPerPaycheck, ...(a.extraFunding > 0 ? { extra: a.extraFunding } : {}), paydays: a.paydays.length });
  }
  setPastMoves(after.settings, needed(after, [...kept.values()], today));
}

/** The kept moves that still differ from what the plan works out by itself (a change that was put back leaves none). */
function needed(d: AppData, kept: PastMove[], today: IsoDate): PastMove[] {
  if (!kept.length) return kept;
  const plain = planner(without(d), today);
  return kept.filter((m) => {
    const p = plain.plan(m.month);
    return p.paydays.length !== m.paydays || !same(p.billsPerPaycheck, m.bills) || !same(p.extraFunding, m.extra || 0);
  }).sort((a, b) => a.month.localeCompare(b.month));
}

/** `before`, with every amount the correction touched as it was known on `day` (what the kept moves were based on). */
function knownBefore(before: AppData, after: AppData, day: IsoDate): AppData {
  const known = <T extends { was?: PastAmount[] }>(x: T, now: T | undefined, amount: keyof T): T => {
    if (now && x[amount] === now[amount] && JSON.stringify(x.was) === JSON.stringify(now.was)) return x;
    const k = knownOn({ amount: Number(x[amount]) || 0, was: x.was }, day);
    return { ...x, [amount]: k.amount, was: k.was };
  };
  const items = (list: RecurringItem[], now: RecurringItem[]) => list.map((x) => known(x, now.find((y) => y.id === x.id), 'amount'));
  const s = before.settings, n = after.settings;
  return {
    ...before, bills: items(before.bills, after.bills),
    settings: {
      ...s, pastMoves: undefined, otherIncomes: items(s.otherIncomes, n.otherIncomes), savings: known(s.savings, n.savings, 'monthlyGoal'),
      pay: known(s.pay, n.pay, 'paycheckCap'), pay2: s.pay2 && known(s.pay2, n.pay2 ?? undefined, 'paycheckCap'),
    },
  };
}

/** After correcting an amount that was always so: kept months move by what the correction adds or takes. */
export function correctPastMoves(before: AppData, after: AppData, today: IsoDate): void {
  const kept = cleanPastMoves(after.settings.pastMoves);
  if (!kept) return;
  const now = planner(without(after), today);
  const moved = kept.map((m) => {
    const b = now.plan(m.month);
    const a = planner(knownBefore(before, after, isoDate(Math.min(...b.paydays))), today).plan(m.month);
    return { ...m, bills: Math.max(0, round2(m.bills + b.billsPerPaycheck - a.billsPerPaycheck)), extra: Math.max(0, round2((m.extra || 0) + b.extraFunding - a.extraFunding)) };
  });
  setPastMoves(after.settings, needed(after, cleanPastMoves(moved) ?? [], today));
}

/** Makes a change and settles what it does to paydays that already happened: `keep` them, or `correct` them too. */
export function withPast(d: AppData, change: (d: AppData) => void, past: 'keep' | 'correct', today: IsoDate): void {
  const { settings, bills, extras, debts, events } = d;
  const before: AppData = { ...d, ...structuredClone({ settings, bills, extras, debts, events }) };
  change(d);
  (past === 'keep' ? keepPastMoves : correctPastMoves)(before, d, today);
}
