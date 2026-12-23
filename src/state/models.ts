/**
 * View models: what each screen shows, computed from the engine. Pure functions, so they can be tested.
 */
import {
  addDaysMs, addMonthsKey, fmtDow, fmtMonthLong, fmtRange, fmtShort, isoDate, monthEndMs, monthLong, monthStartMs,
  parseISOToMs, parseMonthKey, toDateObj, type IsoDate, type MonthKey,
} from '../engine/dates';
import { fmtMoney, round2 } from '../engine/money';
import { debtSummary, lastPaymentDate, loanOutlook, missedDueDates, payoffMonth, payoffSchedule, type DebtSummary } from '../engine/loans';
import type { MonthPlan, PlanEngine, PlanRow } from '../engine/plan';
import type { BankData } from '../engine/types';
import { capForPayIndex, pocketBase, pocketMinimumInfo, savingsForPayIndex, type MinimumInfo } from '../engine/pocket';
import { nextPeriod, periodForDate, periodSpendingLimit, snapshotForRange, type Period, type Snapshot } from '../engine/spending';
import { spendTotals, type SpendTotals } from './spendingModels';
import { getPaydaysForPay, occurrencesForMonth, paydayAmountInfo, paydayMoveTo } from '../engine/schedule';
import { billMixups, priceChecks } from '../engine/bank/billDues';

export interface PaydayInfo {
  ms: number;
  planMonth: MonthKey;
  payIndex: number;
  paycheck: number;
  sources: Array<{ label: string; amount: number }>;
  billsMove: number;
  savingsMove: number;
  spending: number;
  /** Budgets scheduled in this pay period. */
  planned: number;
  free: number;
  periodEnd: number;
  minimum: MinimumInfo | null;
}

/** The plan facts for the payday that starts at `ms` (null if `ms` isn't a payday). */
export function paydayInfo(engine: PlanEngine, ms: number): PaydayInfo | null {
  const mk = isoDate(ms).slice(0, 7);
  const plan = engine.plan(mk);
  const sorted = plan.paydays.slice().sort((a, b) => a - b);
  const i = sorted.indexOf(ms);
  if (i < 0) return null;
  const s = engine.settings;
  const spending = pocketBase(plan, i, s);
  const planned = round2(Number(plan.pocketSpentByPayIndex[i] || 0));
  const next = i < sorted.length - 1 ? sorted[i + 1] : plan.nextPaydayAfterLast;
  const sources: PaydayInfo['sources'] = [];
  const p1 = plan.pay1Caps[i] || 0, p2 = plan.pay2Caps[i] || 0, other = plan.otherIncomeAlloc[i] || 0;
  if (p1) sources.push({ label: s.pay2 ? 'Paycheck 1' : 'Paycheck', amount: p1 });
  if (p2) sources.push({ label: 'Paycheck 2', amount: p2 });
  if (other) sources.push({ label: 'Extra income', amount: round2(other) });
  return {
    ms, planMonth: mk, payIndex: i, paycheck: round2(capForPayIndex(plan, i, s)), sources,
    billsMove: plan.billsPerPaycheck, savingsMove: savingsForPayIndex(plan, i), spending, planned,
    free: round2(spending - planned), periodEnd: next ? addDaysMs(next, -1) : plan.monthEnd,
    minimum: pocketMinimumInfo(plan, i, s),
  };
}

export function rowAt(engine: PlanEngine, ms: number): PlanRow | null {
  return engine.plan(isoDate(ms).slice(0, 7)).rows.find((r) => r.ms === ms) ?? null;
}

/** Working balance at the very start of a day (before that day's transfer and bills). */
export function balanceBeforeDay(engine: PlanEngine, ms: number): { bills: number; savings: number } {
  const mk = isoDate(ms).slice(0, 7);
  const plan = engine.plan(mk);
  if (ms === plan.monthStart) return { bills: plan.seedWanted, savings: plan.startSavings };
  const prev = rowAt(engine, addDaysMs(ms, -1));
  return { bills: prev?.billsBalanceWorking ?? plan.seedWanted, savings: prev?.savingsBalance ?? plan.startSavings };
}

/**
 * Each month's plan starts from what that month needs. When the previous month leaves more than that,
 * the difference is extra you can move out; when it leaves less, it has to be added.
 */
export function monthStartAdjustment(engine: PlanEngine, mk: MonthKey): number {
  const plan = engine.plan(mk);
  const prev = rowAt(engine, addDaysMs(plan.monthStart, -1));
  if (!prev) return 0;
  return round2(plan.seedWanted - prev.billsBalanceWorking);
}

export function nextPaydayOnOrAfter(engine: PlanEngine, ms: number): number | null {
  let mk = isoDate(ms).slice(0, 7);
  for (let g = 0; g < 24; g++) {
    const p = engine.plan(mk).paydays.slice().sort((a, b) => a - b).find((x) => x >= ms);
    if (p != null) return p;
    mk = addMonthsKey(mk, 1);
  }
  return null;
}

export interface Lowest { amount: number; ms: number }
export function lowestBetween(engine: PlanEngine, fromMs: number, toMs: number): Lowest | null {
  let best: Lowest | null = null;
  for (let ms = fromMs; ms <= toMs; ms = addDaysMs(ms, 1)) {
    const r = rowAt(engine, ms);
    if (r && (!best || r.billsBalanceWorking < best.amount - 0.0001)) best = { amount: r.billsBalanceWorking, ms };
  }
  return best;
}

export interface Entry {
  key: string;
  ms: number;
  /**
   * adjust: the plan's start-of-month reset (extra left over you can move out, or money to add).
   * income: extra income received that day. Shown in the Timeline only: it goes to Unassigned through the paycheck it's
   * counted with, never to the Bills account or Savings, so the balances after it are the ones before it.
   */
  kind: 'payday' | 'bill' | 'withdrawal' | 'adjust' | 'income';
  title: string;
  detail?: string;
  /** Effect on the Bills account (payday: +transfer, bill: −amount) or Savings (withdrawal: −amount). */
  amount: number;
  savingsMove?: number;
  billsAfter: number;
  savingsAfter: number;
  itemId?: string;
  debtId?: string;
  /** income: the payday whose paycheck it's counted with (a later one when it arrives before the month's first payday). */
  creditedMs?: number;
  /** income: it comes with every paycheck, so it has no date of its own. */
  everyPayday?: boolean;
}

/** Every money movement on a day, with running balances after each one. */
export function entriesForDay(engine: PlanEngine, ms: number): Entry[] {
  const r = rowAt(engine, ms);
  if (!r) return [];
  const start = balanceBeforeDay(engine, ms);
  let bills = start.bills, savings = start.savings;
  const out: Entry[] = [];
  const mk = isoDate(ms).slice(0, 7);
  if (ms === monthStartMs(mk)) {
    const delta = monthStartAdjustment(engine, mk);
    // Sub-dollar differences are rounding; the plan simply starts from what the month needs.
    if (Math.abs(delta) >= 1) {
      const prevName = monthLong(parseMonthKey(addMonthsKey(mk, -1)).m);
      out.push({
        key: `adj-${ms}`, ms, kind: 'adjust',
        title: delta < 0 ? 'Extra you can move out' : 'Add to the Bills account',
        detail: delta < 0 ? `Left over from ${prevName}` : `${monthLong(parseMonthKey(mk).m)} needs more than ${prevName} leaves`,
        amount: delta, billsAfter: start.bills, savingsAfter: savings,
      });
    }
  }
  if (r.isPayday) {
    bills = round2(bills + r.transferIn);
    savings = round2(savings + r.savingsIn);
    const moved = paydayMoveTo(isoDate(ms), engine.settings);
    const paid = paydayAmountInfo(isoDate(ms), engine.settings);
    const odd = paid?.oneTime ? paid : null;
    const detail = moved
      ? `${moved.to < moved.from ? 'Paid early' : 'Paid late'} this time${odd ? `, ${fmtMoney(odd.amount)}` : ''} · usually ${fmtDow(parseISOToMs(moved.from))}${odd ? `, ${fmtMoney(odd.usual)}` : ''}`
      : odd ? `${fmtMoney(odd.amount)} this time · usually ${fmtMoney(odd.usual)}` : '';
    out.push({ key: `pay-${ms}`, ms, kind: 'payday', title: 'Payday', detail: detail || undefined, amount: r.transferIn, savingsMove: r.savingsIn, billsAfter: bills, savingsAfter: savings });
  }
  r.bills.forEach((b, i) => {
    bills = round2(bills - Number(b.amount || 0));
    out.push({ key: `bill-${ms}-${b.id}-${i}`, ms, kind: 'bill', title: b.name, amount: -Number(b.amount || 0), billsAfter: bills, savingsAfter: savings, itemId: b.id, debtId: b.debtId });
  });
  r.events.forEach((e, i) => {
    savings = round2(savings - Number(e.amount || 0));
    const ev = engine.data.events.find((x) => x.id === e.id);
    out.push({ key: `wd-${ms}-${e.id}-${i}`, ms, kind: 'withdrawal', title: ev ? (ev.item ? `${ev.event}: ${ev.item}` : ev.event) : e.name, amount: -Number(e.amount || 0), billsAfter: bills, savingsAfter: savings, itemId: e.id });
  });
  return out;
}

/**
 * Extra income received on a day, one entry each, with the balances it leaves unchanged. Uses the same dates and the
 * same paycheck the plan counts it with (Plan › Income), so it's never counted a second time.
 */
export function incomeEntriesForDay(engine: PlanEngine, ms: number, bills: number, savings: number): Entry[] {
  const items = engine.settings.otherIncomes || [];
  if (!items.length) return [];
  const mk = isoDate(ms).slice(0, 7);
  const occ = occurrencesForMonth(mk, items, engine.settings).get(ms) || [];
  if (!occ.length) return [];
  const paydays = engine.plan(mk).paydays.slice().sort((a, b) => a - b);
  // The paycheck it's added to: the last payday on or before it this month, else the month's first.
  const credited = paydays.filter((p) => p <= ms).pop() ?? paydays[0];
  return occ.filter((o) => Number(o.amount)).map((o, i) => {
    const everyPayday = items.find((x) => x.id === o.id)?.rule?.type === 'perpay';
    const later = credited != null && credited > ms;
    return {
      key: `inc-${ms}-${o.id}-${i}`, ms, kind: 'income' as const, title: o.name || 'Extra income',
      detail: everyPayday ? 'Added to Unassigned · with each paycheck' : later ? `Added to Unassigned · counted with your ${fmtShort(credited!)} paycheck` : 'Added to Unassigned',
      amount: round2(Number(o.amount)), billsAfter: bills, savingsAfter: savings, itemId: o.id,
      ...(credited != null ? { creditedMs: credited } : {}), ...(everyPayday ? { everyPayday } : {}),
    };
  });
}

/** A day's Timeline entries: its money movements, with any extra income received that day after the payday. */
export function timelineEntriesForDay(engine: PlanEngine, ms: number): Entry[] {
  const out = entriesForDay(engine, ms);
  let at = 0;
  while (at < out.length && (out[at].kind === 'adjust' || out[at].kind === 'payday')) at++;
  const before = at > 0 ? { bills: out[at - 1].billsAfter, savings: out[at - 1].savingsAfter } : balanceBeforeDay(engine, ms);
  const income = incomeEntriesForDay(engine, ms, before.bills, before.savings);
  if (income.length) out.splice(at, 0, ...income);
  return out;
}

export interface CurrentPeriod {
  period: Period;
  snapshot: Snapshot;
  /** Spending limit (real spending money), spent, and what's left of it. */
  totals: SpendTotals;
  daysLeft: number;
  perDay: number;
  startPayday: PaydayInfo | null;
}

export function currentPeriod(engine: PlanEngine, today: IsoDate): CurrentPeriod {
  const period = periodForDate(engine, today);
  const snapshot = snapshotForRange(engine, period.startMs, period.endMs);
  const totals = spendTotals(snapshot, periodSpendingLimit(engine, period.startMs, period.endMs, snapshot.totals.budget));
  const todayMs = parseISOToMs(today);
  const daysLeft = Math.max(1, Math.round((period.endMs - todayMs) / 86400000) + 1);
  const left = totals.remaining;
  return {
    period, snapshot, totals, daysLeft, perDay: left > 0 ? round2(left / daysLeft) : 0,
    startPayday: period.startsOnPayday ? paydayInfo(engine, period.startMs) : null,
  };
}

export type AlertTone = 'warn' | 'bad' | 'info';
export interface Alert { id: string; tone: AlertTone; text: string; action?: { label: string; to: string } }

export interface HomeModel {
  todayMs: number;
  billsNow: number;
  billsBeforeTodaysBills: number | null;
  todaysBills: Entry[];
  isPaydayToday: boolean;
  savingsNow: number;
  lowest: Lowest | null;
  current: CurrentPeriod;
  nextPayday: PaydayInfo | null;
  daysToPayday: number | null;
  comingUp: Entry[];
  alerts: Alert[];
  savingsEndOfMonth: number;
  loans: DebtSummary & { nextPayoff: { name: string; month: MonthKey } | null };
}

export function homeModel(engine: PlanEngine): HomeModel {
  const today = engine.today();
  const todayMs = parseISOToMs(today);
  const row = rowAt(engine, todayMs)!;
  const todayEntries = entriesForDay(engine, todayMs);
  const todaysBills = todayEntries.filter((e) => e.kind === 'bill');
  const current = currentPeriod(engine, today);
  const nextPayMs = nextPaydayOnOrAfter(engine, addDaysMs(todayMs, 1));
  const nextPayday = nextPayMs != null ? paydayInfo(engine, nextPayMs) : null;
  const lowest = lowestBetween(engine, todayMs, current.period.endMs);

  const comingUp: Entry[] = [];
  for (let ms = addDaysMs(todayMs, 1); ms <= addDaysMs(todayMs, 21) && comingUp.length < 6; ms = addDaysMs(ms, 1)) {
    for (const e of entriesForDay(engine, ms)) if (comingUp.length < 6) comingUp.push(e);
  }

  const plan = engine.plan(today.slice(0, 7));
  // Months and interest left come from the payment schedule, the same figures the Loans screens show.
  const outlooks = engine.data.debts.filter((d) => d.balance > 0).map((d) => loanOutlook(d, today));
  const loans = {
    ...debtSummary(engine.data.debts, today),
    longestMonths: outlooks.reduce((mx, o) => Math.max(mx, Number.isFinite(o.monthsLeft) ? o.monthsLeft : Infinity), 0),
    interestLeft: round2(outlooks.reduce((t, o) => t + (Number.isFinite(o.interestLeft) ? o.interestLeft : 0), 0)),
  };
  let nextPayoff: HomeModel['loans']['nextPayoff'] = null;
  for (const d of engine.data.debts) {
    const m = payoffMonth(d, today);
    if (m && (!nextPayoff || m < nextPayoff.month)) nextPayoff = { name: d.name, month: m };
  }

  return {
    todayMs, billsNow: row.billsBalanceWorking,
    billsBeforeTodaysBills: row.billsOut > 0 ? round2(row.billsBalanceWorking + row.billsOut) : null,
    todaysBills, isPaydayToday: row.isPayday, savingsNow: row.savingsBalance, lowest, current, nextPayday,
    daysToPayday: nextPayMs != null ? Math.round((nextPayMs - todayMs) / 86400000) : null,
    comingUp, alerts: alertsFor(engine), savingsEndOfMonth: plan.endSavings,
    loans: { ...loans, nextPayoff },
  };
}

const monthName = (mk: MonthKey) => monthLong(parseMonthKey(mk).m);

/** A statement comes once a month, and the next one is ready a few days after it closes. */
const STATEMENT_DAYS = 34;
/**
 * When to import again. After a PDF statement: once the next one should be out. After a download (CSV, QFX, OFX):
 * after 8 days, since those are available any time.
 */
export function importReminder(bank: BankData, todayMs: number): string | null {
  const last = bank.lastImportAt ? Date.parse(bank.lastImportAt) : NaN;
  if (!Number.isFinite(last)) return null;
  const days = Math.floor((todayMs - last) / 86400000);
  const imported = bank.txns.filter((t) => t.importedAt === bank.lastImportAt);
  if (imported.length > 0 && imported.every((t) => t.id.startsWith('pdf:'))) {
    const through = bank.lastTxnDate ? parseISOToMs(bank.lastTxnDate) : last;
    return days > 3 && todayMs - through > STATEMENT_DAYS * 86400000 ? 'Your next bank statement should be ready. Import it so "left to spend" stays right.' : null;
  }
  return todayMs - last > 8 * 86400000 ? `Your last bank import was ${days} days ago. Import again so "left to spend" stays right.` : null;
}

export function alertsFor(engine: PlanEngine): Alert[] {
  const today = engine.today();
  const todayMs = parseISOToMs(today);
  const out: Alert[] = [];
  const s = engine.settings;
  // Pay periods from now: under the minimum, or no spending money at all (one alert each kind).
  let p = periodForDate(engine, today);
  const short: Array<{ range: string; start: IsoDate; m: MinimumInfo }> = [];
  for (let i = 0; i < 3; i++) {
    const info = p.startsOnPayday ? paydayInfo(engine, p.startMs) : null;
    if (info) {
      const range = fmtRange(p.startMs, p.endMs);
      if (info.spending <= 0.004) {
        out.push({ id: `nospend-${p.startIso}`, tone: 'bad', text: `${range}: the Bills and Savings moves take the whole ${fmtMoney(info.paycheck)} paycheck, leaving nothing to spend.`, action: { label: 'See why', to: '/timeline' } });
      } else if (info.minimum) short.push({ range, start: p.startIso, m: info.minimum });
    }
    p = nextPeriod(engine, p);
  }
  if (short.length) {
    const f = short[0].m;
    const what = f.mode === 'base' ? `spending money is ${fmtMoney(f.base)}` : `budgets leave ${fmtMoney(f.net)} free`;
    const rest = short.length > 1
      ? (short.every((x) => Math.abs(x.m.metricValue - f.metricValue) < 0.005) ? ` The same goes for the next ${short.length - 1 === 1 ? 'pay period' : `${short.length - 1} pay periods`}.` : ` ${short.length - 1} more pay period${short.length - 1 === 1 ? ' is' : 's are'} short too.`)
      : '';
    out.push({ id: `min-${short[0].start}`, tone: 'warn', text: `${short[0].range}: ${what}, ${fmtMoney(f.shortBy)} under your ${fmtMoney(f.minimum)} minimum.${rest}`, action: { label: 'Safety net', to: '/plan/safety' } });
  }
  // Months where paychecks can't cover the bills on their own.
  for (let i = 0; i < 3; i++) {
    const mk = addMonthsKey(today.slice(0, 7), i);
    const plan = engine.plan(mk);
    if (plan.extraFunding > 0.009) {
      out.push({
        id: `fund-${mk}`, tone: 'bad',
        text: plan.keptMove
          ? `Your bills changed after ${monthName(mk)}'s first payday. Add ${fmtMoney(plan.extraFunding)} to the Bills account now so it stays above your cushion.`
          : `${monthName(mk)} needs ${fmtMoney(plan.extraFunding)} more in the Bills account at the start of the month than your paychecks can move in time. ${plan.monthStart < todayMs ? 'Add it now.' : `Add it by ${fmtShort(plan.monthStart)}.`}`,
        action: { label: 'Why?', to: `/timeline/${mk}` },
      });
    }
  }
  for (const d of engine.data.debts) {
    if (d.balance > 0 && payoffSchedule(d, today).stuck) {
      out.push({ id: `stuck-${d.id}`, tone: 'warn', text: `The ${d.name} payment doesn't cover its interest, so the balance won't go down.`, action: { label: 'Open loan', to: `/plan/loans/${d.id}` } });
    }
    const missed = missedDueDates(d, today);
    if (missed.length) {
      const last = lastPaymentDate(d);
      out.push({ id: `missed-${d.id}`, tone: 'info', text: `${d.name}: no payment is logged since ${last ? fmtShort(parseISOToMs(last)) : 'it was added'}. Check that its balance is right.`, action: { label: 'Check loan', to: `/plan/loans/${d.id}` } });
    }
  }
  const data = engine.data;
  const toReview = data.bank.txns.filter((t) => t.status === 'review').length;
  if (toReview) out.push({ id: 'bank-review', tone: 'info', text: `${toReview} imported purchase${toReview === 1 ? ' needs' : 's need'} a budget.`, action: { label: 'Review', to: '/spending/review' } });
  const mixups = billMixups(data).length;
  if (mixups) out.push({ id: 'bank-mixups', tone: 'info', text: `${mixups} bank charge${mixups === 1 ? ' was' : 's were'} filed as ${mixups === 1 ? 'a bill' : 'bills'} but look${mixups === 1 ? 's' : ''} like spending.`, action: { label: 'Look', to: '/plan/bank' } });
  const prices = priceChecks(data, today);
  if (prices.length) {
    const f = prices[0];
    out.push({ id: 'bill-prices', tone: 'info', text: prices.length === 1 ? `${f.bill.name} charged ${fmtMoney(f.charged)}, ${fmtMoney(round2(f.charged - f.planned))} more than planned.` : `${prices.length} bills cost more than planned: ${prices.map((p) => p.bill.name).join(', ')}.`, action: { label: 'Look', to: '/plan/bills' } });
  }
  const due = importReminder(data.bank, todayMs);
  if (due) out.push({ id: 'bank-import', tone: 'info', text: due, action: { label: 'Import', to: '/spending/import' } });
  const hasData = data.bills.length || data.debts.length || data.spendEntries.length;
  const last = data.meta.lastBackupAt ? Date.parse(data.meta.lastBackupAt) : NaN;
  if (hasData && (!Number.isFinite(last) || todayMs - last > 14 * 86400000)) {
    out.push({ id: 'backup', tone: 'info', text: Number.isFinite(last) ? 'It has been more than two weeks since your last backup.' : "You haven't made a backup yet. It takes a few seconds.", action: { label: 'Back up', to: '/plan/backup' } });
  }
  if (!(s.pay.paycheckCap > 0)) out.push({ id: 'nopay', tone: 'info', text: 'Add your paycheck so the app can plan your transfers.', action: { label: 'Add paycheck', to: '/plan/income' } });
  return out;
}

export interface DayGroup { ms: number; isToday: boolean; isPast: boolean; entries: Entry[]; billsEnd: number; savingsEnd: number }
export interface TimelineGroup {
  key: string;
  title: string;
  startMs: number;
  endMs: number;
  isCurrent: boolean;
  payday: PaydayInfo | null;
  lowest: Lowest | null;
  days: DayGroup[];
}

/** Pay periods that overlap a month (or the month itself), with each day's movements. */
export function timelineModel(engine: PlanEngine, mk: MonthKey, group: 'period' | 'month', density: 'activity' | 'all'): TimelineGroup[] {
  const todayMs = parseISOToMs(engine.today());
  const ranges: Array<{ start: number; end: number; period: Period | null }> = [];
  const mStart = monthStartMs(mk), mEnd = monthEndMs(mk);
  if (group === 'month') ranges.push({ start: mStart, end: mEnd, period: null });
  else {
    let p = periodForDate(engine, isoDate(mStart));
    for (let g = 0; g < 12 && p.startMs <= mEnd; g++) {
      ranges.push({ start: p.startMs, end: p.endMs, period: p });
      p = nextPeriod(engine, p);
    }
  }
  return ranges.map(({ start, end, period }) => {
    const days: DayGroup[] = [];
    for (let ms = start; ms <= end; ms = addDaysMs(ms, 1)) {
      const entries = timelineEntriesForDay(engine, ms);
      const r = rowAt(engine, ms);
      if (!r) continue;
      if (density === 'activity' && !entries.length && ms !== todayMs) continue;
      days.push({ ms, isToday: ms === todayMs, isPast: ms < todayMs, entries, billsEnd: r.billsBalanceWorking, savingsEnd: r.savingsBalance });
    }
    const payday = period?.startsOnPayday ? paydayInfo(engine, period.startMs) : null;
    return {
      key: `${isoDate(start)}_${isoDate(end)}`,
      title: group === 'month' ? fmtMonthLong(mk) : fmtRange(start, end),
      startMs: start, endMs: end, isCurrent: todayMs >= start && todayMs <= end,
      payday, lowest: lowestBetween(engine, start, end), days,
    };
  });
}

export interface MonthDetails {
  plan: MonthPlan;
  billsTotal: number;
  budgetsTotal: number;
  paychecksTotal: number;
  spendingMoneyTotal: number;
  freeTotal: number;
  startBalance: number;
  endBalance: number;
}

export function monthDetails(engine: PlanEngine, mk: MonthKey): MonthDetails {
  const plan = engine.plan(mk);
  const s = engine.settings;
  const billsTotal = round2(plan.rows.reduce((t, r) => t + r.billsOut, 0));
  const budgetsTotal = round2(plan.rows.reduce((t, r) => t + r.pocketOut, 0));
  const paychecksTotal = round2(plan.paydays.reduce((t, _, i) => t + capForPayIndex(plan, i, s), 0));
  const spendingMoneyTotal = round2(plan.paydays.reduce((t, _, i) => t + pocketBase(plan, i, s), 0));
  const planned = round2(plan.pocketSpentByPayIndex.reduce((t, x) => t + x, 0));
  const last = plan.rows[plan.rows.length - 1];
  return {
    plan, billsTotal, budgetsTotal, paychecksTotal, spendingMoneyTotal, freeTotal: round2(spendingMoneyTotal - planned),
    startBalance: plan.seedWanted, endBalance: last ? last.billsBalanceWorking : plan.seedWanted,
  };
}

/** Upcoming paydays for a pay schedule (used by the Income editor preview). */
export function upcomingPaydays(pay: Parameters<typeof getPaydaysForPay>[1], fromIso: IsoDate, count = 6): number[] {
  const out: number[] = [];
  let mk = fromIso.slice(0, 7);
  const from = parseISOToMs(fromIso);
  for (let g = 0; g < 24 && out.length < count; g++) {
    for (const p of getPaydaysForPay(mk, pay)) if (p >= from && out.length < count) out.push(p);
    mk = addMonthsKey(mk, 1);
  }
  return out;
}

export const dayLabel = (ms: number) => fmtDow(ms);
export const dowShort = (ms: number) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][toDateObj(ms).dow];
export const domOf = (ms: number) => toDateObj(ms).d;
