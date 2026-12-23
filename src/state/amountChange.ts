/**
 * Changing an amount you already had: `next` starts it with the next payment and leaves the past alone; `always` means
 * the old amount was a mistake, so the past is corrected too. Bills, budgets and extra income are saved from their
 * editor; a paycheck and the monthly savings change as you type, so those work from what they were when you started.
 */
import { addDaysMs, addMonthsKey, isoDate, parseISOToMs, type IsoDate, type MonthKey } from '../engine/dates';
import { correctAmount, startAmount, type Dated } from '../engine/amounts';
import { round2 } from '../engine/money';
import { correctPastMoves, keepPastMoves, savingsStart, setPastMoves } from '../engine/pastMoves';
import { PlanEngine } from '../engine/plan';
import { nextUsualPayday, occurrencesForRange } from '../engine/schedule';
import { ALL_FIXES, type AppData, type PastAmount, type PastMove, type PaySchedule, type RecurringItem, type Settings } from '../engine/types';
import { monthStartAdjustment } from './models';

export type When = 'next' | 'always';

/** The first date an item lands on in a stretch of days, else null. */
function firstDate(item: RecurringItem, s: Settings, fromMs: number, toMs: number): IsoDate | null {
  const dates = [...occurrencesForRange(fromMs, toMs, [item], s).keys()];
  return dates.length ? isoDate(Math.min(...dates)) : null;
}

/** An item you added today: changing its amount is fixing what you typed, so there's no past to keep. */
function addedToday(id: string, nowMs: number): boolean {
  const m = /^(?:b|x|oi)([0-9a-z]{8})[0-9a-z]{5,6}$/.exec(id);
  const at = m ? parseInt(m[1], 36) : NaN;
  return at <= nowMs && nowMs - at < 24 * 3600_000;
}

/**
 * Where a new amount for this item would start: its next date, today included (or today, when it's paused). Null when
 * there's nothing to ask, because it has no past to keep: a one-time item, or one that hasn't come up yet.
 */
export function itemStart(item: RecurringItem, s: Settings, today: IsoDate, nowMs = Date.now()): IsoDate | null {
  if (item.rule?.type === 'one_time' || addedToday(item.id, nowMs)) return null;
  const at = parseISOToMs(today);
  if (!firstDate(item, s, addDaysMs(at, -400), addDaysMs(at, -1))) return null;
  return firstDate(item, s, at, addDaysMs(at, 400)) ?? today;
}

/** The amount and earlier amounts to save for an item: `start` is where the new amount begins (null: it was always so). */
export const datedItem = (was: Dated, amount: number, start: IsoDate | null, today: IsoDate): Dated =>
  (start ? startAmount(was, amount, start, today) : correctAmount(was, amount, today));

/** Forgets an earlier amount, so the one after it counts for that time too. */
export function dropEarlier(x: { was?: PastAmount[] }, p: PastAmount) {
  const was = (x.was ?? []).filter((q) => q.before !== p.before);
  if (was.length) x.was = was; else delete x.was;
}

/** What the paycheck or savings fields held when the page opened. */
export interface Opened { amount: number; was?: PastAmount[]; moves?: PastMove[] }

export const pastOf = (when: When) => (when === 'next' ? 'keep' as const : 'correct' as const);
function settle(d: AppData, before: AppData, when: When, today: IsoDate) {
  (when === 'next' ? keepPastMoves : correctPastMoves)(before, d, today);
}

const paid = (p: PaySchedule, x: Dated): PaySchedule => {
  const { was: _, ...rest } = p;
  return { ...rest, paycheckCap: x.amount, ...(x.was ? { was: x.was } : {}) };
};
/** The usual payday a new paycheck amount starts on. */
export const paycheckStart = (pay: PaySchedule, today: IsoDate): IsoDate => nextUsualPayday(pay, today);

export function changePaycheck(d: AppData, which: 'pay' | 'pay2', from: Opened, amount: number, when: When, today: IsoDate) {
  const pay = d.settings[which];
  if (!pay) return;
  const old = paid(pay, from);
  const before: AppData = { ...d, settings: { ...d.settings, [which]: old, pastMoves: from.moves } };
  const next = Math.max(0, round2(amount));
  // Typing the old amount again puts everything back.
  d.settings[which] = paid(pay, Math.abs(next - from.amount) < 0.005 ? from : when === 'next' ? startAmount(from, next, paycheckStart(old, today), today) : correctAmount(from, next, today));
  setPastMoves(d.settings, structuredClone(from.moves));
  settle(d, before, when, today);
}

const saved = (s: Settings['savings'], x: Dated): Settings['savings'] => {
  const { was: _, ...rest } = s;
  return { ...rest, monthlyGoal: x.amount, ...(x.was ? { was: x.was } : {}) };
};
export function changeSavings(d: AppData, from: Opened, amount: number, when: When, today: IsoDate) {
  const s = d.settings;
  const before: AppData = { ...d, settings: { ...s, savings: saved(s.savings, from), pastMoves: from.moves } };
  const next = Math.max(0, round2(amount));
  s.savings = saved(s.savings, Math.abs(next - from.amount) < 0.005 ? from : when === 'next' ? startAmount(from, next, savingsStart(d, today), today) : correctAmount(from, next, today.slice(0, 7)));
  setPastMoves(s, structuredClone(from.moves));
  settle(d, before, when, today);
}

/** What a change that leaves this month's Bills moves alone asks of the account instead (0 when nothing). */
export interface Settled {
  /** This month's moves stay as they were. */
  kept: boolean;
  month: MonthKey;
  /** More (or, below zero, less) needed in the Bills account right away. */
  now: number;
  /** More (or less) added on the 1st of next month, and what that day then comes to in all (below zero: money back). */
  next: number;
  nextTotal: number;
}
export function settledLater(before: AppData, after: AppData, today: IsoDate): Settled {
  const mk = today.slice(0, 7), nextMk = addMonthsKey(mk, 1);
  const a = new PlanEngine(before, { today, fixes: ALL_FIXES }), b = new PlanEngine(after, { today, fixes: ALL_FIXES });
  const nextTotal = monthStartAdjustment(b, nextMk);
  return {
    kept: b.plan(mk).keptMove, month: mk, nextTotal,
    now: round2(monthStartAdjustment(b, mk) - monthStartAdjustment(a, mk)), next: round2(nextTotal - monthStartAdjustment(a, nextMk)),
  };
}
