/**
 * Bill Optimization: which due dates (or a smoothing reserve) give the highest, steadiest Unassigned per paycheck.
 *
 * How due dates matter. Each month the plan moves the same amount to Bills on every payday: the larger of
 *   - an even share: the bills from the month's first payday up to next month's first payday, ÷ paydays, and
 *   - what the earliest paychecks need so the account never dips under the cushion before the next payday comes.
 * Due dates can't change the even share (each bill is still paid once per pay cycle). They only change the second
 * figure: a bill due after one payday but before the next has to be covered by the paychecks so far. When that pushes
 * the move above the even share, the extra sits in Bills until the 1st and comes back as "extra you can move out".
 * So better dates never create money. They hand the same money back at payday instead of on the 1st. The only real
 * savings or costs are loan interest (a payment made later or earlier while switching) and any fee, reported apart.
 *
 * Your funding model stays as it is: every payday in a month moves the same amount to Bills (months can differ). Only
 * due dates (or the optional reserve) change what that amount is, never its equality; the search and the plan share
 * the same per-month transfer math, and every suggestion is checked for it (Metrics.equalMoves).
 *
 * Ranking, most important first:
 *   1. Nothing extra has to be added to the Bills account, now or during a switch.
 *   2. The lowest Unassigned of any pay period is as high as possible.
 *   3. As few pay periods as possible fall under your Safety net minimum.
 *   4. Then the next-lowest pay periods are raised, and so on (this is what evens out the swings).
 *   5. Less money is moved to Bills early only to come back on the 1st.
 *   6. Fewer changes, then a smaller one-time cost, then paying away from paydays, then smaller date moves.
 * The search works on the plan's own transfer math (transferMath, the same code the plan uses) with each bill's real
 * occurrences, and every recommendation is then measured with the full plan engine.
 */
import {
  addDaysMs, addMonthsKey, DAY_MS, daysInMonth, isoDate, monthStartMs, msUTC, parseISOToMs, parseMonthKey,
  type IsoDate, type MonthKey,
} from './dates';
import { clampInt, round2 } from './money';
import { debtBillsForMonth, nextDueFor, nextUnpaidDue, payoffSchedule, scheduledAmount, validDueChange } from './loans';
import { PlanEngine, reserveFor, transferMath, type MonthPlan } from './plan';
import { capForPayIndex, pocketBase, pocketMinimumInfo, savingsForPayIndex } from './pocket';
import { getPaydaysForMonth, occurrencesForMonth, validDateChange, type OccMap } from './schedule';
import { ALL_FIXES, type AppData, type Debt, type DueFlex, type RecurringItem, type Settings } from './types';

/** A change can start with a payment at least this many days away (time to ask the company). */
export const LEAD_DAYS = 7;
/** Days a due date may move to when you haven't said otherwise. */
export const DEFAULT_DAYS = { from: 1, to: 28 } as const;
/** Differences under a dollar don't decide anything. */
const TOL = 1;
const MAX_CHANGES = 8;
/**
 * The smallest gain worth acting on, in dollars per paycheck (on your lowest paycheck or on average). A change below it
 * isn't suggested, unless it means fewer paychecks under your Safety net or less money to add to Bills.
 */
export const MIN_GAIN = 10;

// ---------- bills and loans ----------

export type ItemKind = 'bill' | 'loan';
/** Why a due date can't be moved: you said so, it doesn't repeat monthly, a switch is under way, or no day is allowed. */
export type NotMovable = 'fixed' | 'not-monthly' | 'changing' | 'no-days';

export interface OptItem {
  key: string;
  kind: ItemKind;
  id: string;
  name: string;
  /** Usual payment. */
  amount: number;
  /** Day of the month it's due now (0 when it doesn't repeat monthly). */
  day: number;
  movable: boolean;
  reason?: NotMovable;
  /** Days it may move to: the allowed days other than today's. */
  days: number[];
  flex?: DueFlex;
  /** A confirmed switch still to come: the new first due date. */
  changingOn?: IsoDate;
}

export const itemKey = (kind: ItemKind, id: string) => `${kind}:${id}`;

/** The days of the month a due date may move to (inclusive; wraps past the month end when from is after to). */
export function allowedDays(flex?: DueFlex): number[] {
  const from = clampInt(flex?.from ?? DEFAULT_DAYS.from, 1, 31);
  const to = clampInt(flex?.to ?? DEFAULT_DAYS.to, 1, 31);
  const out: number[] = [];
  if (from <= to) for (let d = from; d <= to; d++) out.push(d);
  else {
    for (let d = from; d <= 31; d++) out.push(d);
    for (let d = 1; d <= to; d++) out.push(d);
  }
  return out.sort((a, b) => a - b);
}

/** Every bill and loan, with whether Bill Optimization may suggest a new due day for it. */
export function optItems(data: AppData, today: IsoDate): OptItem[] {
  const out: OptItem[] = [];
  for (const b of data.bills) {
    if (!b) continue;
    const monthly = b.rule?.type === 'monthly_dom';
    const day = monthly ? clampInt(b.rule.dom ?? 1, 1, 31) : 0;
    const change = validDateChange(b.dateChange);
    const changingOn = change && change.to > today ? change.to : undefined;
    const days = allowedDays(b.dueFlex).filter((d) => d !== day);
    const reason: NotMovable | undefined = !monthly ? 'not-monthly' : b.dueFlex?.fixed ? 'fixed' : changingOn ? 'changing' : !days.length ? 'no-days' : undefined;
    out.push({ key: itemKey('bill', b.id), kind: 'bill', id: b.id, name: b.name || 'Bill', amount: round2(Number(b.amount) || 0), day, movable: !reason, reason, days, flex: b.dueFlex, changingOn });
  }
  for (const d of data.debts) {
    const pay = scheduledAmount(d);
    if (!(Number(d.balance) > 0) || !(pay > 0)) continue;
    const day = clampInt(d.dueDay || 1, 1, 31);
    const change = validDueChange(d.dueChange);
    const changingOn = change && change.to > today ? change.to : undefined;
    const days = allowedDays(d.dueFlex).filter((x) => x !== day);
    const reason: NotMovable | undefined = d.dueFlex?.fixed ? 'fixed' : changingOn ? 'changing' : !days.length ? 'no-days' : undefined;
    out.push({ key: itemKey('loan', d.id), kind: 'loan', id: d.id, name: d.name || 'Loan', amount: pay, day, movable: !reason, reason, days, flex: d.dueFlex, changingOn });
  }
  return out;
}

// ---------- one due-date change and its switch ----------

/** One due-date change: the payment due `from` (old day) is made on `to` (new day) instead; monthly on the new day after. */
export interface DueDateChange {
  key: string;
  kind: ItemKind;
  id: string;
  name: string;
  fromDay: number;
  toDay: number;
  from: IsoDate;
  to: IsoDate;
  /** Days that one payment moves while switching: positive is later. */
  shift: number;
}

/** The date in month `mk` for a day of the month (short months use their last day). */
export function dateIn(mk: MonthKey, day: number): IsoDate {
  const { y, m } = parseMonthKey(mk);
  return isoDate(msUTC(y, m, Math.min(clampInt(day, 1, 31), daysInMonth(y, m))));
}

/** The first date on or after `iso` that falls on `day` of the month. */
export function onOrAfter(iso: IsoDate, day: number): IsoDate {
  let mk = iso.slice(0, 7);
  for (let g = 0; g < 3; g++) {
    const d = dateIn(mk, day);
    if (d >= iso) return d;
    mk = addMonthsKey(mk, 1);
  }
  return dateIn(mk, day);
}

const plusDays = (iso: IsoDate, n: number): IsoDate => isoDate(parseISOToMs(iso) + n * DAY_MS);
const daysApart = (a: IsoDate, b: IsoDate) => Math.round((parseISOToMs(b) - parseISOToMs(a)) / DAY_MS);

/**
 * The pay cycle a date belongs to starts on the latest "first payday of a month" on or before it: the paychecks of
 * that month cover the bills from then until next month's first payday.
 */
export function cycleStart(iso: IsoDate, settings: Pick<Settings, 'pay' | 'pay2'>): IsoDate {
  const ms = parseISOToMs(iso);
  for (let i = 0; i < 4; i++) {
    const p = getPaydaysForMonth(addMonthsKey(iso.slice(0, 7), -i), settings)[0];
    if (p != null && p <= ms) return isoDate(p);
  }
  return `${iso.slice(0, 7)}-01`;
}

function findBill(data: AppData, id: string): RecurringItem | undefined { return data.bills.find((b) => b.id === id); }
function findLoan(data: AppData, id: string): Debt | undefined { return data.debts.find((d) => d.id === id); }

/** The current schedule's due dates: the first one on or after `iso`, and the one after a given due date. */
function firstOld(data: AppData, item: Pick<OptItem, 'kind' | 'id' | 'day'>, iso: IsoDate, today: IsoDate): IsoDate {
  if (item.kind === 'bill') return onOrAfter(iso, item.day);
  const d = findLoan(data, item.id)!;
  let due = nextUnpaidDue(d, today);
  for (let g = 0; g < 24 && due < iso; g++) due = nextDueFor(d, due, today);
  return due;
}
function nextOld(data: AppData, item: Pick<OptItem, 'kind' | 'id' | 'day'>, due: IsoDate, today: IsoDate): IsoDate {
  if (item.kind === 'bill') return dateIn(addMonthsKey(due.slice(0, 7), 1), item.day);
  return nextDueFor(findLoan(data, item.id)!, due, today);
}

/**
 * How a move to `toDay` would happen: starting with the first payment at least LEAD_DAYS away, that payment is made on
 * the new day in the same pay cycle (so each cycle still pays it exactly once, and no paycheck pays it twice).
 */
export function planChange(data: AppData, item: Pick<OptItem, 'key' | 'kind' | 'id' | 'name' | 'day'>, toDay: number, today: IsoDate): DueDateChange {
  const earliest = plusDays(today, LEAD_DAYS);
  let from = firstOld(data, item, earliest, today);
  let to = onOrAfter(cycleStart(from, data.settings), toDay);
  for (let g = 0; g < 4 && to < earliest; g++) {
    from = nextOld(data, item, from, today);
    to = onOrAfter(cycleStart(from, data.settings), toDay);
  }
  return { key: item.key, kind: item.kind, id: item.id, name: item.name, fromDay: item.day, toDay, from, to, shift: daysApart(from, to) };
}

/** A change with the dates you confirmed: the payment due `from` is made on `to`, the new day is `to`'s day. */
export function confirmedChange(base: DueDateChange, from: IsoDate, to: IsoDate, toDay: number): DueDateChange {
  return { ...base, from, to, toDay, shift: daysApart(from, to) };
}

/** Moves a variable bill's one-time amounts along with their payments (the n-th old payment's amount goes to the n-th new one). */
function remapOverrides(b: RecurringItem, oldDay: number, c: Pick<DueDateChange, 'from' | 'to' | 'toDay'>) {
  const o = b.overrides;
  if (!o) return;
  const keys = Object.keys(o).sort();
  const last = keys[keys.length - 1];
  const map = new Map<string, string>();
  let a: IsoDate = c.from, n: IsoDate = c.to;
  for (let g = 0; g < 240 && a <= last; g++) {
    map.set(a, n);
    a = dateIn(addMonthsKey(a.slice(0, 7), 1), oldDay);
    n = dateIn(addMonthsKey(n.slice(0, 7), 1), c.toDay);
  }
  const next: Record<IsoDate, number> = {};
  for (const k of keys) {
    if (k < c.from) next[k] = o[k];
    else if (map.has(k)) next[map.get(k)!] = o[k];
  }
  if (Object.keys(next).length) b.overrides = next;
  else delete b.overrides;
}

/**
 * Applies a confirmed change to (a copy of) your data: the bill or loan keeps its old day until the switch and the
 * new day after it. Returns false when the bill or loan isn't there (or the bill doesn't repeat monthly).
 */
export function applyChange(d: AppData, c: Pick<DueDateChange, 'kind' | 'id' | 'toDay' | 'from' | 'to'>): boolean {
  if (c.kind === 'bill') {
    const b = findBill(d, c.id);
    if (!b || b.rule?.type !== 'monthly_dom') return false;
    const was = { ...b.rule };
    if (b.amountType === 'variable') remapOverrides(b, clampInt(was.dom ?? 1, 1, 31), c);
    b.dateChange = { was, from: c.from, to: c.to };
    b.rule = { type: 'monthly_dom', dom: clampInt(c.toDay, 1, 31) };
    return true;
  }
  const loan = findLoan(d, c.id);
  if (!loan) return false;
  loan.dueChange = { wasDay: clampInt(loan.dueDay || 1, 1, 31), from: c.from, to: c.to };
  loan.dueDay = clampInt(c.toDay, 1, 31);
  return true;
}

/** A copy of the data with these changes and/or a smoothing reserve, exactly as approving them would save it. */
export function withPlan(data: AppData, changes: DueDateChange[], reserve?: { amount: number; from: MonthKey } | null): AppData {
  const next = structuredClone(data);
  for (const c of changes) applyChange(next, c);
  if (reserve !== undefined) {
    if (reserve && reserve.amount > 0) next.settings.reserve = { amount: round2(reserve.amount), from: reserve.from };
    else delete next.settings.reserve;
  }
  return next;
}

// ---------- measuring a plan (the full engine) ----------

export interface PeriodResult {
  ms: number;
  end: number;
  mk: MonthKey;
  payIndex: number;
  paycheck: number;
  billsMove: number;
  savingsMove: number;
  /** Paycheck − Bills move − Savings move. */
  spending: number;
  /** Budgets planned in the pay period. */
  planned: number;
  /** Spending money − budgets. */
  unassigned: number;
  /** Under your Safety net minimum. */
  below: boolean;
}

export interface Metrics {
  months: number;
  periods: PeriodResult[];
  movesAvg: number;
  movesMax: number;
  movesMin: number;
  spendingAvg: number;
  spendingMin: number;
  unassignedTotal: number;
  unassignedAvg: number;
  unassignedMin: number;
  unassignedMax: number;
  lowest: PeriodResult | null;
  /** Average change in Unassigned from one paycheck to the next. */
  swing: number;
  /** Pay periods under your Safety net minimum. */
  below: number;
  /** Money moved to Bills early and handed back on the 1st ("extra you can move out"), over the whole stretch. */
  released: number;
  releases: Array<{ mk: MonthKey; amount: number }>;
  /** Money the plan says to add to Bills at the start of a month, over the stretch. */
  added: number;
  /** This month's start: positive means add, negative means extra you could move out. */
  startNow: number;
  /** The start-of-month adjustment on each 1st from this month on (positive: add; negative: extra you can move out). */
  adjustments: Array<{ mk: MonthKey; amount: number }>;
  /** Average daily Bills balance the plan keeps, today to the end of the stretch. */
  avgBills: number;
  lowestBills: number;
  /** Every payday in each month moves the same amount to Bills (the equal-transfer model). */
  equalMoves: boolean;
}

const monthEndWorking = (p: MonthPlan) => (p.rows.length ? p.rows[p.rows.length - 1].billsBalanceWorking : p.seedWanted);

/** What a plan looks like over `months` months from this one, from the full plan engine. */
export function measure(data: AppData, today: IsoDate, months: number): Metrics {
  const e = new PlanEngine(data, { today, fixes: ALL_FIXES });
  const s = data.settings;
  const todayMs = parseISOToMs(today);
  const m0 = today.slice(0, 7);
  const periods: PeriodResult[] = [];
  let billsSum = 0, billsDays = 0, lowestBills = Infinity, equalMoves = true;
  for (let i = 0; i < months; i++) {
    const mk = addMonthsKey(m0, i);
    const plan = e.plan(mk);
    const moves = plan.rows.filter((r) => r.isPayday).map((r) => r.transferIn);
    if (moves.some((m) => Math.abs(m - moves[0]) > 0.004)) equalMoves = false;
    const sorted = plan.paydays.slice().sort((a, b) => a - b);
    sorted.forEach((ms, j) => {
      if (ms < todayMs) return;
      const spending = pocketBase(plan, j, s);
      const planned = round2(Number(plan.pocketSpentByPayIndex[j] || 0));
      const next = j < sorted.length - 1 ? sorted[j + 1] : plan.nextPaydayAfterLast;
      periods.push({
        ms, end: next ? addDaysMs(next, -1) : plan.monthEnd, mk, payIndex: j, paycheck: round2(capForPayIndex(plan, j, s)),
        billsMove: plan.billsPerPaycheck, savingsMove: savingsForPayIndex(plan, j), spending, planned,
        unassigned: round2(spending - planned), below: !!pocketMinimumInfo(plan, j, s),
      });
    });
    for (const r of plan.rows) {
      if (r.ms < todayMs) continue;
      billsSum += r.billsBalanceWorking;
      billsDays += 1;
      if (r.billsBalanceWorking < lowestBills) lowestBills = r.billsBalanceWorking;
    }
  }
  const adjust = (mk: MonthKey) => round2(e.plan(mk).seedWanted - monthEndWorking(e.plan(addMonthsKey(mk, -1))));
  const releases: Metrics['releases'] = [];
  const adjustments: Metrics['adjustments'] = [{ mk: m0, amount: adjust(m0) }];
  let released = 0, added = 0;
  for (let i = 1; i <= months; i++) {
    const mk = addMonthsKey(m0, i);
    const a = adjust(mk);
    adjustments.push({ mk, amount: a });
    if (a < 0) { released += -a; releases.push({ mk, amount: round2(-a) }); } else added += a;
  }
  return summarize(months, periods, {
    released: round2(released), releases, added: round2(added), startNow: adjustments[0].amount, adjustments,
    avgBills: billsDays ? round2(billsSum / billsDays) : 0, lowestBills: Number.isFinite(lowestBills) ? round2(lowestBills) : 0, equalMoves,
  });
}

function summarize(months: number, periods: PeriodResult[], rest: Pick<Metrics, 'released' | 'releases' | 'added' | 'startNow' | 'adjustments' | 'avgBills' | 'lowestBills' | 'equalMoves'>): Metrics {
  const n = periods.length || 1;
  const sum = (f: (p: PeriodResult) => number) => periods.reduce((t, p) => t + f(p), 0);
  const min = (f: (p: PeriodResult) => number) => (periods.length ? Math.min(...periods.map(f)) : 0);
  const max = (f: (p: PeriodResult) => number) => (periods.length ? Math.max(...periods.map(f)) : 0);
  let lowest: PeriodResult | null = null;
  for (const p of periods) if (!lowest || p.unassigned < lowest.unassigned - 0.004) lowest = p;
  let swing = 0;
  for (let i = 1; i < periods.length; i++) swing += Math.abs(periods[i].unassigned - periods[i - 1].unassigned);
  return {
    months, periods,
    movesAvg: round2(sum((p) => p.billsMove) / n), movesMax: round2(max((p) => p.billsMove)), movesMin: round2(min((p) => p.billsMove)),
    spendingAvg: round2(sum((p) => p.spending) / n), spendingMin: round2(min((p) => p.spending)),
    unassignedTotal: round2(sum((p) => p.unassigned)), unassignedAvg: round2(sum((p) => p.unassigned) / n),
    unassignedMin: round2(min((p) => p.unassigned)), unassignedMax: round2(max((p) => p.unassigned)), lowest,
    swing: periods.length > 1 ? round2(swing / (periods.length - 1)) : 0,
    below: periods.filter((p) => p.below).length,
    ...rest,
  };
}

// ---------- the search (the plan's transfer math on day-by-day bills) ----------

interface Pay { ms: number; cap: number; savings: number; planned: number; counted: boolean }
interface Frame {
  mk: MonthKey;
  start: number;
  base: Float64Array;
  isPay: boolean[];
  /** Pay periods so far on each day (0 before the first payday). */
  seg: Int8Array;
  N: number;
  firstPay: number;
  maxBills: number;
  cushion: number;
  reserve: number;
  pays: Pay[];
}

interface Option {
  /** null: keep today's due day. */
  day: number | null;
  change?: DueDateChange;
  /** Payments per month of the search, as [day index, amount]. */
  byFrame: Array<Array<[number, number]>>;
  sig: string;
  /** One-time genuine cost of switching (loan interest; positive costs more). */
  cost: number;
  /** Months it lands on a payday or the day after. */
  tight: number;
  /** Days later (or earlier) one payment moves while switching. */
  shift: number;
  /** Days with the very same effect on every paycheck. */
  sameAs: number[];
}

export interface Score {
  /** Money that would have to be added to Bills (shortfalls), now or at the start of a month. */
  adds: number;
  min: number;
  below: number;
  /** Unassigned for every counted pay period, lowest first. */
  sorted: number[];
  released: number;
  changes: number;
  cost: number;
  tight: number;
  shift: number;
}

/** Negative when `a` is better. */
export function compareScores(a: Score, b: Score): number {
  const p = comparePrimary(a, b);
  if (p !== 0) return p;
  if (a.changes !== b.changes) return a.changes - b.changes;
  if (Math.abs(a.cost - b.cost) >= TOL) return a.cost - b.cost;
  if (a.tight !== b.tight) return a.tight - b.tight;
  return a.shift - b.shift;
}

/** Average Unassigned per counted paycheck. */
export const meanUnassigned = (x: Pick<Score, 'sorted'>) => (x.sorted.length ? x.sorted.reduce((t, u) => t + u, 0) / x.sorted.length : 0);

/**
 * Whether `a` leaves you meaningfully better off than `b`: better by the ranking, and with less to add to Bills, fewer
 * paychecks under your Safety net, or at least MIN_GAIN more on your lowest paycheck or on average.
 */
export function worthIt(a: Score, b: Score): boolean {
  if (comparePrimary(a, b) >= 0) return false;
  return a.adds < b.adds - 0.01 || a.below < b.below || a.min - b.min >= MIN_GAIN - 0.005 || meanUnassigned(a) - meanUnassigned(b) >= MIN_GAIN - 0.005;
}

/** Steps 1–5 of the ranking: negative when `a` leaves you better off. */
export function comparePrimary(a: Score, b: Score): number {
  if (Math.abs(a.adds - b.adds) >= 0.01) return a.adds - b.adds;
  if (Math.abs(a.min - b.min) >= TOL) return b.min - a.min;
  if (a.below !== b.below) return a.below - b.below;
  const n = Math.min(a.sorted.length, b.sorted.length);
  for (let i = 0; i < n; i++) if (Math.abs(a.sorted[i] - b.sorted[i]) >= TOL) return b.sorted[i] - a.sorted[i];
  if (Math.abs(a.released - b.released) >= 5) return a.released - b.released;
  return 0;
}

interface ItemSearch { item: OptItem; options: Option[]; dayToOption: Map<number, number> }

export interface Search {
  /** The bills and loans that can move, each with its options (option 0 keeps today's day). */
  items: ItemSearch[];
  frames: Frame[];
  keep: number[];
  /** Where a smoothing reserve would start (index of its month in the frames). */
  reserveFrom: number;
  score: (choice: number[], reserve?: number) => Score;
  /** The smallest reserve that keeps every month's move at its even share (0 when none is needed). */
  reserveNeeded: (choice: number[]) => number;
}

function occEntries(occ: OccMap, start: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const [ms, list] of occ) for (const it of list) out.push([Math.round((ms - start) / DAY_MS), Number(it.amount) || 0]);
  return out;
}

/** Builds the search: months from last month to `months` + 1 ahead, and every option for every bill that can move. */
export function buildSearch(data: AppData, today: IsoDate, months: number, items: OptItem[] = optItems(data, today)): Search {
  const s = data.settings;
  const todayMs = parseISOToMs(today);
  const m0 = today.slice(0, 7);
  const movable = items.filter((i) => i.movable);
  const moveKeys = new Set(movable.map((i) => i.key));
  // The plan without the bills that can move: everything that stays put, and each paycheck's facts.
  const reduced: AppData = {
    ...data,
    bills: data.bills.filter((b) => !moveKeys.has(itemKey('bill', b.id))),
    debts: data.debts.filter((d) => !moveKeys.has(itemKey('loan', d.id))),
  };
  const er = new PlanEngine(reduced, { today, fixes: ALL_FIXES });
  const F = months + 3;
  const frames: Frame[] = [];
  for (let f = 0; f < F; f++) {
    const mk = addMonthsKey(m0, f - 1);
    const plan = er.plan(mk);
    const start = monthStartMs(mk);
    const len = Math.round((plan.monthEnd - start) / DAY_MS) + 1;
    const base = new Float64Array(len);
    for (const [di, amt] of occEntries(er.core(mk).occ, start)) base[di] += amt;
    const sorted = plan.paydays.slice().sort((a, b) => a - b);
    const isPay = new Array<boolean>(len).fill(false);
    for (const p of sorted) isPay[Math.round((p - start) / DAY_MS)] = true;
    const seg = new Int8Array(len);
    let k = 0;
    for (let i = 0; i < len; i++) { if (isPay[i]) k++; seg[i] = k; }
    frames.push({
      mk, start, base, isPay, seg, N: sorted.length,
      firstPay: sorted.length ? Math.round((sorted[0] - start) / DAY_MS) : len,
      maxBills: plan.maxBillsPerPaycheck, cushion: Number(s.cushion || 0), reserve: reserveFor(s, mk),
      pays: sorted.map((ms, j) => ({
        ms, cap: capForPayIndex(plan, j, s), savings: savingsForPayIndex(plan, j),
        planned: round2(Number(plan.pocketSpentByPayIndex[j] || 0)), counted: f >= 1 && f <= months && ms >= todayMs,
      })),
    });
  }

  // Two days with the same pay period in every month act the same on every paycheck (a loan's last payment can differ
  // by the interest; the gentler day is suggested).
  const sigOf = (byFrame: Option['byFrame'], loan: boolean) => byFrame.map((list, f) => list.map(([di, a]) => (loan ? `${frames[f].seg[di] ?? 0}` : `${frames[f].seg[di] ?? 0}:${a.toFixed(2)}`)).sort().join(',')).join('|');
  const tightOf = (byFrame: Option['byFrame']) => {
    let n = 0;
    for (let f = 1; f <= months; f++) {
      for (const [di] of byFrame[f]) {
        const prevPay = di > 0 ? frames[f].isPay[di - 1] : frames[f - 1].isPay[frames[f - 1].isPay.length - 1];
        if (frames[f].isPay[di] || prevPay) n++;
      }
    }
    return n;
  };
  const loanBefore = new Map<string, ReturnType<typeof payoffSchedule>>();
  const optionFor = (item: OptItem, day: number | null): Option => {
    const change = day == null ? undefined : planChange(data, item, day, today);
    const byFrame: Option['byFrame'] = [];
    let cost = 0;
    if (item.kind === 'bill') {
      const bill = structuredClone(findBill(data, item.id)!);
      if (change) applyChange({ ...data, bills: [bill] } as AppData, change);
      for (const fr of frames) byFrame.push(occEntries(occurrencesForMonth(fr.mk, [bill], s), fr.start));
    } else {
      const debt = structuredClone(findLoan(data, item.id)!);
      if (change) applyChange({ ...data, debts: [debt] } as AppData, change);
      const cache = new Map();
      for (const fr of frames) byFrame.push(occEntries(occurrencesForMonth(fr.mk, debtBillsForMonth(fr.mk, [debt], today, ALL_FIXES, cache), s), fr.start));
      if (change) {
        let before = loanBefore.get(item.id);
        if (!before) { before = payoffSchedule(findLoan(data, item.id)!, today); loanBefore.set(item.id, before); }
        const after = payoffSchedule(debt, today);
        if (Number.isFinite(before.months) && Number.isFinite(after.months)) cost = round2(after.interest - before.interest);
      }
    }
    return { day, change, byFrame, sig: sigOf(byFrame, item.kind === 'loan'), cost, tight: tightOf(byFrame), shift: change ? change.shift : 0, sameAs: day == null ? [] : [day] };
  };

  // Only the bills that can move are searched; everything else is in the base above.
  const searchItems: ItemSearch[] = movable.map((item) => {
    const keep = optionFor(item, null);
    const options: Option[] = [keep];
    const dayToOption = new Map<number, number>();
    {
      const bySig = new Map<string, number>();
      bySig.set(keep.sig, 0);
      for (const day of item.days) {
        const o = optionFor(item, day);
        const at = bySig.get(o.sig);
        if (at == null) {
          bySig.set(o.sig, options.length);
          dayToOption.set(day, options.length);
          options.push(o);
          continue;
        }
        dayToOption.set(day, at);
        if (at === 0) continue; // same effect as keeping it
        // Same effect on every paycheck: keep the gentler day as the one to suggest.
        const cur = options[at];
        cur.sameAs.push(day);
        const better = (x: Option, y: Option) => (Math.abs(x.cost - y.cost) >= TOL ? x.cost < y.cost : x.tight !== y.tight ? x.tight < y.tight : Math.abs(x.shift) !== Math.abs(y.shift) ? Math.abs(x.shift) < Math.abs(y.shift) : (x.day ?? 0) <= 28 && (y.day ?? 0) > 28);
        if (better(o, cur)) options[at] = { ...o, sameAs: cur.sameAs };
      }
    }
    return { item, options, dayToOption };
  });

  // Where a reserve would start: this month while its first payday is still ahead, else next month.
  const p0 = frames[1].pays[0];
  const reserveFrom = p0 && p0.ms > todayMs ? 1 : 2;

  const run = (choice: number[], reserve?: number) => {
    const days: Float64Array[] = [];
    const AS2 = new Float64Array(F), TB1 = new Float64Array(F), res = new Float64Array(F);
    for (let f = 0; f < F; f++) {
      const fr = frames[f];
      const arr = new Float64Array(fr.base);
      for (let i = 0; i < searchItems.length; i++) for (const [di, a] of searchItems[i].options[choice[i]].byFrame[f]) arr[di] += a;
      let tb1 = 0, pre = 0;
      for (let d = 0; d < arr.length; d++) { tb1 += arr[d]; if (d < fr.firstPay) pre += arr[d]; }
      const r = reserve == null ? fr.reserve : f >= reserveFrom ? reserve : fr.reserve;
      res[f] = r;
      days.push(arr);
      TB1[f] = round2(tb1);
      AS2[f] = round2(round2(pre) + fr.cushion + r);
    }
    const X = new Float64Array(F), seed = new Float64Array(F), endW = new Float64Array(F), nominal = new Float64Array(F);
    for (let f = 0; f < F - 1; f++) {
      const fr = frames[f];
      // Same carry as the plan: a reserve starting next month is set aside on its 1st, not by this month's paychecks.
      const carry = res[f] === res[f + 1] ? AS2[f + 1] : round2(AS2[f + 1] - res[f + 1] + res[f]);
      const tm = transferMath({ dayBills: days[f], isPay: fr.isPay, N: fr.N, AS2: AS2[f], TargetCarry: carry, TB1: TB1[f], cushion: fr.cushion, maxBills: fr.maxBills });
      X[f] = tm.billsPerPaycheck;
      nominal[f] = tm.nominal;
      seed[f] = round2(round2(AS2[f]) + tm.extraFunding);
      endW[f] = round2(seed[f] + tm.billsPerPaycheck * fr.N - TB1[f]);
    }
    return { days, AS2, X, seed, endW, nominal };
  };

  const minimum = Math.max(0, round2(Number(s.pocket?.minimumSurvival || 0)));
  const baseMode = s.pocket?.thresholdMode === 'base';
  const keepChoice = searchItems.map(() => 0);
  const keepSeedNow = run(keepChoice).seed[1];

  const score = (choice: number[], reserve?: number): Score => {
    const r = run(choice, reserve);
    const us: number[] = [];
    let below = 0;
    for (let f = 1; f <= months; f++) {
      for (const p of frames[f].pays) {
        if (!p.counted) continue;
        const spending = round2(p.cap - r.X[f] - p.savings);
        const u = round2(spending - p.planned);
        us.push(u);
        if (minimum > 0.009 && (baseMode ? spending : u) < minimum - 0.009) below++;
      }
    }
    let released = 0, added = 0;
    for (let f = 2; f <= months + 1; f++) {
      const a = round2(r.seed[f] - r.endW[f - 1]);
      if (a < 0) released -= a; else added += a;
    }
    // Needing more in Bills right now than today's plan does is a shortfall too (a reserve's set-aside is scored apart).
    if (reserve == null) added += Math.max(0, round2(r.seed[1] - keepSeedNow));
    let changes = 0, cost = 0, tight = 0, shift = 0;
    choice.forEach((c, i) => {
      const o = searchItems[i].options[c];
      tight += o.tight;
      if (c === 0) return;
      changes++;
      cost += o.cost;
      shift += Math.abs(o.shift);
    });
    us.sort((a, b) => a - b);
    return { adds: round2(added), min: us.length ? us[0] : 0, below, sorted: us, released: round2(released), changes, cost: round2(cost), tight, shift };
  };

  const reserveNeeded = (choice: number[]): number => {
    const r = run(choice);
    let need = 0;
    for (let f = reserveFrom; f <= months; f++) {
      const fr = frames[f];
      if (!fr.N) continue;
      // With the reserve on, the move is the even share; the account may dip into the reserve but never under the cushion.
      const b0 = round2(round2(r.AS2[f]) - fr.cushion);
      let D = 0, W = 0;
      for (let d = 0; d < fr.isPay.length; d++) {
        if (fr.isPay[d]) D += 1;
        W += r.days[f][d];
        if (D > 0) need = Math.max(need, W - b0 - r.nominal[f] * D);
      }
    }
    return need > 0.004 ? Math.ceil(need / 10 - 1e-9) * 10 : 0;
  };

  return { items: searchItems, frames, keep: keepChoice, reserveFrom, score, reserveNeeded };
}

// ---------- recommendations ----------

export interface PlannedChange extends DueDateChange {
  /** Every allowed day that works just as well (the same effect on every paycheck). */
  okDays: number[];
  /** One-time cost of switching (loan interest; negative saves). */
  cost: number;
  /** What this change alone adds to the lowest Unassigned, and to Unassigned over the whole stretch. */
  effect: { min: number; total: number };
}

export type RecommendationKind = 'best' | 'fewest' | 'one' | 'reserve';

export interface Recommendation {
  kind: RecommendationKind;
  changes: PlannedChange[];
  reserve?: { amount: number; from: MonthKey };
  score: Score;
  /** A reserve that would still help after these changes (0 when the changes cover it). */
  reserveAfter: number;
}

export interface Optimization {
  months: number;
  items: OptItem[];
  current: Score;
  /** Reserve the current dates would need for every move to be an even share. */
  reserveNeeded: number;
  recommendations: Recommendation[];
  search: Search;
}

const sameChoice = (a: number[], b: number[]) => a.every((x, i) => x === b[i]);

/** The best arrangements of the bills you can move, the fewest-changes alternatives, and a no-calls reserve. */
export function optimize(data: AppData, today: IsoDate, months: number): Optimization {
  const items = optItems(data, today);
  const search = buildSearch(data, today, months, items);
  const { score } = search;
  const keep = search.keep;
  const current = score(keep);
  const movable = search.items.map((it, i) => (it.options.length > 1 ? i : -1)).filter((i) => i >= 0);

  // Greedy: make the single change that helps most, again and again, while it still helps.
  let cur = keep.slice();
  let curScore = current;
  const path: Array<{ choice: number[]; score: Score }> = [];
  for (let round = 0; round < MAX_CHANGES; round++) {
    let best: { choice: number[]; score: Score } | null = null;
    for (const i of movable) {
      for (let k = 1; k < search.items[i].options.length; k++) {
        if (k === cur[i]) continue;
        const cand = cur.slice();
        cand[i] = k;
        const sc = score(cand);
        if (!best || compareScores(sc, best.score) < 0) best = { choice: cand, score: sc };
      }
    }
    if (!best || comparePrimary(best.score, curScore) >= 0) break;
    cur = best.choice;
    curScore = best.score;
    path.push(best);
  }
  // Drop any change a later one made unnecessary.
  const prune = (choice: number[]): { choice: number[]; score: Score } => {
    let c = choice.slice();
    let sc = score(c);
    for (let again = true; again;) {
      again = false;
      for (const i of movable) {
        if (c[i] === 0) continue;
        const cand = c.slice();
        cand[i] = 0;
        const s2 = score(cand);
        if (comparePrimary(s2, sc) <= 0) { c = cand; sc = s2; again = true; }
      }
    }
    return { choice: c, score: sc };
  };
  // Then drop any change that isn't worth a call (it adds less than MIN_GAIN), the least useful first.
  const material = (sel: { choice: number[]; score: Score }): { choice: number[]; score: Score } => {
    let c = sel.choice.slice();
    let sc = sel.score;
    for (;;) {
      let drop: { choice: number[]; score: Score; gain: number } | null = null;
      for (const i of movable) {
        if (c[i] === 0) continue;
        const cand = c.slice();
        cand[i] = 0;
        const s2 = score(cand);
        if (worthIt(sc, s2)) continue;
        const gain = meanUnassigned(sc) - meanUnassigned(s2);
        if (!drop || gain < drop.gain) drop = { choice: cand, score: s2, gain };
      }
      if (!drop) return { choice: c, score: sc };
      c = drop.choice;
      sc = drop.score;
    }
  };
  const tidy = (choice: number[]) => material(prune(choice));

  const recs: Array<{ kind: RecommendationKind; choice: number[]; score: Score }> = [];
  if (path.length) {
    const best = tidy(cur);
    if (best.score.changes > 0 && worthIt(best.score, current)) {
      // Fewest changes that give the same lowest paycheck and Safety net result.
      let fewest: { choice: number[]; score: Score } | null = null;
      for (const step of path) {
        const p = tidy(step.choice);
        if (p.score.changes < best.score.changes && Math.abs(p.score.adds - best.score.adds) < 0.01 && p.score.min >= best.score.min - TOL && p.score.below <= best.score.below) { fewest = p; break; }
      }
      // The one change that helps most, when the best takes several.
      const one = path[0] && best.score.changes > 1 ? tidy(path[0].choice) : null;
      recs.push({ kind: 'best', ...best });
      if (fewest && !sameChoice(fewest.choice, best.choice) && worthIt(fewest.score, current)) recs.push({ kind: 'fewest', ...fewest });
      if (one && one.score.changes === 1 && !recs.some((r) => sameChoice(r.choice, one.choice)) && worthIt(one.score, current)) recs.push({ kind: 'one', ...one });
    }
  }

  const toChanges = (choice: number[], sc: Score): PlannedChange[] => choice.flatMap((k, i) => {
    if (k === 0) return [];
    const it = search.items[i];
    const o = it.options[k];
    // Every allowed day with the same effect on the whole plan as the suggested one.
    const okDays: number[] = [];
    const tried = new Map<number, boolean>();
    for (const day of it.item.days) {
      const at = it.dayToOption.get(day) ?? 0;
      if (at === 0) continue;
      if (!tried.has(at)) {
        const cand = choice.slice();
        cand[i] = at;
        tried.set(at, at === k || comparePrimary(score(cand), sc) === 0);
      }
      if (tried.get(at)) okDays.push(day);
    }
    const without = choice.slice();
    without[i] = 0;
    const w = score(without);
    const total = (x: Score) => x.sorted.reduce((t, u) => t + u, 0);
    return [{ ...o.change!, okDays, cost: o.cost, effect: { min: round2(sc.min - w.min), total: round2(total(sc) - total(w)) } }];
  });

  const recommendations: Recommendation[] = recs.map((r) => ({ kind: r.kind, changes: toChanges(r.choice, r.score), score: r.score, reserveAfter: search.reserveNeeded(r.choice) }));

  // No calls at all: keep a reserve in the Bills account instead.
  const reserveNeeded = search.reserveNeeded(keep);
  if (reserveNeeded > 0) {
    const sc = score(keep, reserveNeeded);
    if (worthIt(sc, current)) {
      recommendations.push({ kind: 'reserve', changes: [], reserve: { amount: reserveNeeded, from: search.frames[search.reserveFrom].mk }, score: sc, reserveAfter: 0 });
    }
  }
  // Best outcome first; when two leave you equally well off, date changes come before the reserve (they set nothing aside).
  recommendations.sort((a, b) => comparePrimary(a.score, b.score));
  return { months, items, current, reserveNeeded, recommendations, search };
}

export interface OptionChoice {
  /** What to do: the best date changes, or the reserve when no date change helps. Null: no changes needed. */
  primary: Recommendation | null;
  /** The reserve beside the date changes, when it does as well (same) or better. */
  reserve: { rec: Recommendation; better: boolean } | null;
  /** Everything else (other date options, or a reserve that does less), for "Other options". */
  others: Recommendation[];
}

/** Splits the suggestions into the one to act on, the reserve alternative and the rest. */
export function chooseOptions(recs: Recommendation[]): OptionChoice {
  const dates = recs.filter((r) => r.kind !== 'reserve').sort((a, b) => compareScores(a.score, b.score));
  const res = recs.find((r) => r.kind === 'reserve') ?? null;
  const primary = dates[0] ?? res;
  const others = dates.slice(1);
  let reserve: OptionChoice['reserve'] = null;
  if (res && primary && primary !== res) {
    const c = comparePrimary(res.score, primary.score);
    if (c <= 0) reserve = { rec: res, better: c < 0 };
    else others.push(res);
  }
  return { primary, reserve, others };
}

/** How a reserve gets into the Bills account on the 1st it starts. */
export interface ReserveFunding {
  on: IsoDate;
  /** Extra handed back that day without the reserve. */
  extra: number;
  /** How much of that extra stays in Bills for the reserve. */
  fromExtra: number;
  /** What has to be added that day on top. */
  add: number;
  /** Extra still yours to move out that day. */
  left: number;
}

export function reserveFunding(now: Pick<Metrics, 'adjustments'>, after: Pick<Metrics, 'adjustments'>, reserve: { amount: number; from: MonthKey }): ReserveFunding {
  const at = (m: Pick<Metrics, 'adjustments'>) => m.adjustments.find((a) => a.mk === reserve.from)?.amount ?? 0;
  const a0 = at(now), a1 = at(after);
  const extra = round2(Math.max(0, -a0));
  const left = round2(Math.max(0, -a1));
  return {
    on: `${reserve.from}-01`, extra, left,
    fromExtra: round2(Math.max(0, Math.min(reserve.amount, extra - left))),
    add: round2(Math.max(0, Math.max(0, a1) - Math.max(0, a0))),
  };
}

/** The data a recommendation describes (dates switched and/or the reserve on), for measuring and previewing. */
export function recommendationData(data: AppData, r: Pick<Recommendation, 'changes' | 'reserve'>): AppData {
  return withPlan(data, r.changes, r.reserve ?? undefined);
}

// ---------- how the bills fall on each payday today ----------

export interface PeriodBills {
  start: number;
  end: number;
  /** Bills due in the pay period, biggest first. */
  bills: Array<{ name: string; amount: number; ms: number; id: string }>;
  billsDue: number;
  move: number;
  /** The month's even share per paycheck (what the move would be if timing didn't matter). */
  evenShare: number;
  unassigned: number;
  below: boolean;
  /** "Extra you can move out" handed back on a 1st inside this pay period. */
  handBack: number;
}

/** The next `count` paydays' pay periods: the bills due in each, what its paycheck moves to Bills and what's left Unassigned. */
export function payPeriodBills(data: AppData, today: IsoDate, count = 4): PeriodBills[] {
  const e = new PlanEngine(data, { today, fixes: ALL_FIXES });
  const s = data.settings;
  const todayMs = parseISOToMs(today);
  const out: PeriodBills[] = [];
  let mk = today.slice(0, 7);
  for (let g = 0; g < 26 && out.length < count; g++, mk = addMonthsKey(mk, 1)) {
    const plan = e.plan(mk);
    const sorted = plan.paydays.slice().sort((a, b) => a - b);
    for (let j = 0; j < sorted.length && out.length < count; j++) {
      const start = sorted[j];
      const next = j < sorted.length - 1 ? sorted[j + 1] : plan.nextPaydayAfterLast;
      const end = next ? addDaysMs(next, -1) : plan.monthEnd;
      if (start < todayMs) continue;
      const bills: PeriodBills['bills'] = [];
      let handBack = 0;
      for (let ms = start; ms <= end; ms = addDaysMs(ms, 1)) {
        const dmk = isoDate(ms).slice(0, 7);
        const p = e.plan(dmk);
        const row = p.rows.find((r) => r.ms === ms);
        for (const b of row?.bills ?? []) bills.push({ name: b.name, amount: round2(Number(b.amount) || 0), ms, id: b.debtId ? itemKey('loan', b.debtId) : itemKey('bill', b.id) });
        if (ms === p.monthStart && dmk !== mk) {
          const a = round2(p.seedWanted - monthEndWorking(e.plan(addMonthsKey(dmk, -1))));
          if (a < 0) handBack = round2(handBack - a);
        }
      }
      bills.sort((a, b) => b.amount - a.amount || a.ms - b.ms);
      const spending = pocketBase(plan, j, s);
      out.push({
        start, end, bills, billsDue: round2(bills.reduce((t, b) => t + b.amount, 0)), move: plan.billsPerPaycheck,
        evenShare: plan.nominalBillsPerPaycheck, unassigned: round2(spending - Number(plan.pocketSpentByPayIndex[j] || 0)),
        below: !!pocketMinimumInfo(plan, j, s), handBack,
      });
    }
  }
  return out;
}

/** "1st", "22nd", "31st". */
export const ordinal = (n: number) => { const t = ['th', 'st', 'nd', 'rd'], v = n % 100; return `${n}${t[(v - 20) % 10] || t[v] || t[0]}`; };
/** A due day as words: "25th", or "last day" for the 31st (short months use their last day). */
export const dueDayLabel = (d: number) => (d >= 31 ? 'last day' : ordinal(d));

/** "the 1st–12th", "the 29th–12th", "the 5th, 9th or 20th–22nd". */
export function describeDays(days: number[]): string {
  const ord = ordinal;
  const set = [...new Set(days)].sort((a, b) => a - b);
  if (!set.length) return '';
  // Runs of consecutive days, joining one that ends on the 31st with one that starts on the 1st.
  const runs: Array<[number, number]> = [];
  for (const d of set) {
    const last = runs[runs.length - 1];
    if (last && d === last[1] + 1) last[1] = d; else runs.push([d, d]);
  }
  if (runs.length > 1 && runs[0][0] === 1 && runs[runs.length - 1][1] === 31) {
    const tail = runs.pop()!;
    runs[0] = [tail[0], runs[0][1]];
  }
  const text = runs.map(([a, b]) => (a === b ? ord(a) : `${ord(a)}–${ord(b)}`));
  return `the ${text.length === 1 ? text[0] : `${text.slice(0, -1).join(', ')} or ${text[text.length - 1]}`}`;
}

// ---------- checks and explanations ----------

/** The dates a bill or loan is paid in the plan, from `fromMk` through `toMk`. */
export function paymentDates(data: AppData, today: IsoDate, kind: ItemKind, id: string, fromMk: MonthKey, toMk: MonthKey): IsoDate[] {
  const e = new PlanEngine(data, { today, fixes: ALL_FIXES });
  const out: IsoDate[] = [];
  for (let mk = fromMk; mk <= toMk; mk = addMonthsKey(mk, 1)) {
    for (const [ms, list] of e.core(mk).occ) for (const o of list) if (kind === 'loan' ? o.debtId === id : o.id === id && !o.debtId) out.push(isoDate(ms));
  }
  return out.sort();
}

export interface SwitchCheck {
  /** Every pay cycle pays it exactly as many times as before: nothing paid twice, nothing skipped. */
  sameCount: boolean;
  /** Cycles that would pay it more or less often than before (by their first payday). */
  off: Array<{ cycle: IsoDate; before: number; after: number }>;
  /** The last payment on the old day before the switch, and the gap from it to the first payment on the new day. */
  lastOld: IsoDate | null;
  firstNew: IsoDate;
  gap: number | null;
}

/** Checks a switch against the plan: payments per pay cycle before and after, and the one longer or shorter gap. */
export function switchCheck(before: AppData, after: AppData, c: Pick<DueDateChange, 'kind' | 'id' | 'from' | 'to'>, today: IsoDate, months: number): SwitchCheck {
  const m0 = today.slice(0, 7);
  const end = addMonthsKey(m0, months);
  const a = paymentDates(before, today, c.kind, c.id, m0, end);
  const b = paymentDates(after, today, c.kind, c.id, m0, end);
  const lastCycle = cycleStart(`${end}-01`, after.settings);
  const count = (list: IsoDate[]) => {
    const m = new Map<IsoDate, number>();
    for (const x of list) { const k = cycleStart(x, after.settings); if (k < lastCycle) m.set(k, (m.get(k) || 0) + 1); }
    return m;
  };
  const ca = count(a), cb = count(b);
  const off: SwitchCheck['off'] = [];
  const firstCycle = cycleStart(today, after.settings);
  for (const k of [...new Set([...ca.keys(), ...cb.keys()])].sort()) {
    if (k < firstCycle) continue;
    if ((ca.get(k) || 0) !== (cb.get(k) || 0)) off.push({ cycle: k, before: ca.get(k) || 0, after: cb.get(k) || 0 });
  }
  const lastOld = [...b].reverse().find((x) => x < c.to) ?? null;
  return { sameCount: off.length === 0, off, lastOld, firstNew: c.to, gap: lastOld ? daysApart(lastOld, c.to) : null };
}

/** Takes back a confirmed switch: the bill or loan goes back to its old day (one-time amounts move back with it). */
export function undoChange(d: AppData, kind: ItemKind, id: string): boolean {
  if (kind === 'bill') {
    const b = findBill(d, id);
    const c = b ? validDateChange(b.dateChange) : null;
    if (!b || !c) return false;
    if (b.amountType === 'variable' && b.rule?.type === 'monthly_dom' && c.was.type === 'monthly_dom') {
      remapOverrides(b, clampInt(b.rule.dom ?? 1, 1, 31), { from: c.to, to: c.from, toDay: clampInt(c.was.dom ?? 1, 1, 31) });
    }
    b.rule = { ...c.was };
    delete b.dateChange;
    return true;
  }
  const loan = findLoan(d, id);
  const c = loan ? validDueChange(loan.dueChange) : null;
  if (!loan || !c) return false;
  loan.dueDay = c.wasDay;
  delete loan.dueChange;
  return true;
}

/** Switches you confirmed that haven't fully happened yet (the new first due date is still ahead). */
export function pendingSwitches(data: AppData, today: IsoDate): Array<{ key: string; kind: ItemKind; id: string; name: string; fromDay: number; toDay: number; from: IsoDate; to: IsoDate }> {
  const out: ReturnType<typeof pendingSwitches> = [];
  for (const b of data.bills) {
    const c = validDateChange(b.dateChange);
    if (!c || c.to < today || b.rule?.type !== 'monthly_dom') continue;
    out.push({ key: itemKey('bill', b.id), kind: 'bill', id: b.id, name: b.name, fromDay: clampInt(c.was.dom ?? 1, 1, 31), toDay: clampInt(b.rule.dom ?? 1, 1, 31), from: c.from, to: c.to });
  }
  for (const l of data.debts) {
    const c = validDueChange(l.dueChange);
    if (!c || c.to < today) continue;
    out.push({ key: itemKey('loan', l.id), kind: 'loan', id: l.id, name: l.name, fromDay: c.wasDay, toDay: l.dueDay, from: c.from, to: c.to });
  }
  return out.sort((a, b) => a.to.localeCompare(b.to));
}

/** The month a smoothing reserve turned on today would start: this month while its first payday is still ahead. */
export function reserveStartMonth(data: AppData, today: IsoDate): MonthKey {
  const mk = today.slice(0, 7);
  const first = getPaydaysForMonth(mk, data.settings)[0];
  return first != null && first > parseISOToMs(today) ? mk : addMonthsKey(mk, 1);
}

/** A month where bills due early make the paychecks move more than an even share. */
export interface Pinch {
  mk: MonthKey;
  /** The stretch whose bills set the move: from the month's first payday through the last bill before the next one. */
  from: number;
  through: number;
  /** Paychecks that have come in by then. */
  paychecks: number;
  /** Bills due in that stretch. */
  bills: number;
  evenShare: number;
  move: number;
  /** Extra moved per paycheck, and handed back on the 1st (or added to the next month's needs). */
  extra: number;
  /** The biggest bills in that stretch. */
  top: Array<{ name: string; amount: number; id: string }>;
}

/** Months in the next `months` where due dates push the Bills move above its even share. */
export function pinches(data: AppData, today: IsoDate, months: number, engine?: PlanEngine): Pinch[] {
  const e = engine ?? new PlanEngine(data, { today, fixes: ALL_FIXES });
  const out: Pinch[] = [];
  const m0 = today.slice(0, 7);
  for (let i = 0; i < months; i++) {
    const p = e.plan(addMonthsKey(m0, i));
    if (!(p.billsPerPaycheck > p.nominalBillsPerPaycheck + 0.004) || !p.paydays.length) continue;
    const b0 = round2(p.AS2 - Number(data.settings.cushion || 0));
    let D = 0, W = 0, best = -Infinity, at = -1, atD = 0, atW = 0;
    p.rows.forEach((r, idx) => {
      if (r.isPayday) D += 1;
      W += r.billsOut;
      if (D > 0) { const req = (W - b0) / D; if (req > best + 1e-9) { best = req; at = idx; atD = D; atW = W; } }
    });
    if (at < 0) continue;
    const first = p.paydays.slice().sort((a, b) => a - b)[0];
    const totals = new Map<string, { name: string; amount: number; id: string }>();
    for (const r of p.rows) {
      if (r.ms < first || r.ms > p.rows[at].ms) continue;
      for (const b of r.bills) {
        const id = b.debtId ? itemKey('loan', b.debtId) : itemKey('bill', b.id);
        const t = totals.get(id) || { name: b.name, amount: 0, id };
        t.amount = round2(t.amount + Number(b.amount || 0));
        totals.set(id, t);
      }
    }
    out.push({
      mk: p.mk, from: first, through: p.rows[at].ms, paychecks: atD, bills: round2(atW - b0), evenShare: p.nominalBillsPerPaycheck,
      move: p.billsPerPaycheck, extra: round2(p.billsPerPaycheck - p.nominalBillsPerPaycheck),
      top: [...totals.values()].sort((a, b) => b.amount - a.amount).slice(0, 3),
    });
  }
  return out;
}
