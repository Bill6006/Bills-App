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
import { keptMoveFor, PlanEngine, reserveFor, transferMath, type MonthPlan } from './plan';
import { capForPayIndex, pocketBase, pocketMinimumInfo, savingsForPayIndex } from './pocket';
import { currentPause } from './pause';
import { getPaydaysForMonth, occurrencesForMonth, validDateChange, type OccMap } from './schedule';
import { ALL_FIXES, type AppData, type Debt, type DueFlex, type PastMove, type RecurringItem, type Settings } from './types';

/** A change can start with a payment at least this many days away (time to ask the company). */
export const LEAD_DAYS = 7;
/** Days a due date may move to when you haven't said otherwise. */
export const DEFAULT_DAYS = { from: 1, to: 31 } as const;
/** Differences under a dollar don't decide anything. */
const TOL = 1;
/**
 * The smallest gain worth acting on, in dollars per paycheck (on your lowest paycheck or on average). A change below it
 * isn't suggested, unless it means fewer paychecks under your Safety net or less money to add to Bills.
 */
export const MIN_GAIN = 10;

// ---------- bills and loans ----------

export type ItemKind = 'bill' | 'loan';
/** Why a due date can't be moved: you said so, it doesn't repeat monthly, a switch is under way, it's paused, or no day is allowed. */
export type NotMovable = 'fixed' | 'not-monthly' | 'changing' | 'paused' | 'no-days';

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
    const reason: NotMovable | undefined = !monthly ? 'not-monthly' : b.dueFlex?.fixed ? 'fixed' : changingOn ? 'changing' : currentPause(b, today) ? 'paused' : !days.length ? 'no-days' : undefined;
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
export function planChange(data: AppData, item: Pick<OptItem, 'key' | 'kind' | 'id' | 'name' | 'day'>, toDay: number, today: IsoDate, lead = LEAD_DAYS): DueDateChange {
  const earliest = plusDays(today, lead);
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
    // An amount that starts with the payment that moves earlier starts on its new day.
    if (b.was) b.was = b.was.map((p) => (p.before > c.to && p.before <= c.from ? { ...p, before: c.to } : p));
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
  /** The month's Bills move is a fact: an amount changed after its first payday. */
  kept?: PastMove;
  pays: Pay[];
}

/** A payment's place in its pay cycle (later is easier on the paychecks), its amount and where it is. */
interface CyclePay { pos: number; amt: number; f: number; di: number }

/** One way to pay a bill or loan: its payments in every month of the search. */
interface Option {
  /** null: keep today's due day. */
  day: number | null;
  change?: DueDateChange;
  /** Payments per month of the search, as [day index, amount]. */
  byFrame: Array<Array<[number, number]>>;
  /** The same payments, flat (month × 64 + day index, and amount), for fast scoring. */
  at: Int32Array;
  amt: Float64Array;
  /** The payments in each pay cycle that matters to the score. */
  cycles: Map<number, CyclePay[]>;
  sig: string;
  /** One-time genuine cost of switching (loan interest; positive costs more). */
  cost: number;
  /** Months it lands on a payday or the day after. */
  tight: number;
  /** Days later (or earlier) one payment moves while switching. */
  shift: number;
  /** Not a real day: the best place and amount each pay cycle could get (for the upper bound). */
  virtual?: boolean;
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
  return compareGentle(a, b);
}

/** Between equal results: away from paydays first (a safe buffer after payday), then less loan interest, then a smaller move. */
export function compareGentle(a: Pick<Score, 'tight' | 'cost' | 'shift'>, b: Pick<Score, 'tight' | 'cost' | 'shift'>): number {
  if (a.tight !== b.tight) return a.tight - b.tight;
  if (Math.abs(a.cost - b.cost) >= TOL) return a.cost - b.cost;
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

/**
 * Whether `a` is within the convenience threshold of `b` (normally the best possible): nothing more to add to Bills, no
 * more paychecks under your Safety net, and less than MIN_GAIN lower on your lowest paycheck and on average. The
 * threshold applies to the changes left out all together, never to one bill at a time.
 */
export function within(a: Score, b: Score): boolean {
  return a.adds <= b.adds + 0.01 && a.below <= b.below && b.min - a.min < MIN_GAIN - 0.005 && meanUnassigned(b) - meanUnassigned(a) < MIN_GAIN - 0.005;
}

/** The same result for practical purposes: lowest paycheck, Safety net, money to add, and the average to the dollar. */
export function sameResult(a: Score, b: Score): boolean {
  return Math.abs(a.adds - b.adds) < 0.01 && a.below === b.below && Math.abs(a.min - b.min) < TOL && Math.abs(meanUnassigned(a) - meanUnassigned(b)) < TOL;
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

interface ItemSearch {
  item: OptItem;
  /** Option 0 keeps today's day; then one option per class of days that act the same; the last two are virtual. */
  options: Option[];
  /** The days in each option's class, and the ones you allow (empty for keep and the virtual options). */
  classDays: number[][];
  allowedIn: number[][];
  /** The allowed day in each class with the least loan interest (often a payday), for showing what it would save. */
  cheapestIn: Array<Option | null>;
  dayToOption: Map<number, number>;
  /** Real options worth trying within the days you allow: every other one is never better than one of these. */
  useful: number[];
  /** The virtual best within the days you allow, and over every day tried. */
  bestAllowed: number;
  bestAny: number;
}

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
  /** How much the counted paychecks move above their month's even share, all together (0 when none does). */
  overshoot: (choice: number[]) => number;
}

function occEntries(occ: OccMap, start: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const [ms, list] of occ) for (const it of list) out.push([Math.round((ms - start) / DAY_MS), Number(it.amount) || 0]);
  return out;
}

/**
 * Whether `a` is never worse for the paychecks than `b`: in every pay cycle that counts, each payment is at least as late
 * in the cycle and no bigger. The Bills move only depends on how much is due before each payday within a cycle (the even
 * share is the same wherever a payment falls in its cycle), so such an option can't make any paycheck smaller.
 */
function dominates(a: Option, b: Option): boolean {
  const keys = new Set([...a.cycles.keys(), ...b.cycles.keys()]);
  for (const c of keys) {
    const x = a.cycles.get(c) ?? [], y = b.cycles.get(c) ?? [];
    if (x.length !== y.length) return false;
    const xs = [...x].sort((p, q) => p.pos - q.pos), ys = [...y].sort((p, q) => p.pos - q.pos);
    for (let j = 0; j < xs.length; j++) if (xs[j].pos < ys[j].pos || xs[j].amt > ys[j].amt + 1e-6) return false;
  }
  return true;
}

export interface SearchOptions {
  /** Days ahead the first payment that moves must be (default LEAD_DAYS). */
  lead?: number;
  /** Days to try for an item (default: the days you allow for it). */
  tryDays?: (item: OptItem) => number[];
  /**
   * Options already worked out for the same data, today and months, to reuse: a bill's payments on a day don't depend on
   * which other bills are being searched.
   */
  cache?: Map<string, Option>;
}

/** Builds the search: months from last month to `months` + 1 ahead, and every option for each bill or loan in `items`. */
export function buildSearch(data: AppData, today: IsoDate, months: number, items: OptItem[] = optItems(data, today).filter((i) => i.movable), opts: SearchOptions = {}): Search {
  const s = data.settings;
  const todayMs = parseISOToMs(today);
  const m0 = today.slice(0, 7);
  const lead = opts.lead ?? LEAD_DAYS;
  const tryDays = opts.tryDays ?? ((i: OptItem) => i.days);
  const moveKeys = new Set(items.map((i) => i.key));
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
      kept: keptMoveFor(s, mk, sorted.length),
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
  // Pay cycle c runs from month c's first payday to month c+1's first; only cycles 0 to months + 1 reach the score.
  const cyclesOf = (byFrame: Option['byFrame']) => {
    const out = new Map<number, CyclePay[]>();
    for (let f = 1; f < F; f++) {
      for (const [di, amt] of byFrame[f]) {
        const sg = frames[f].seg[di];
        const c = sg === 0 ? f - 1 : f;
        if (c < 0 || c > months + 1) continue;
        const pos = sg === 0 ? frames[f - 1].N + 1 : sg;
        const list = out.get(c);
        const e = { pos, amt, f, di };
        if (list) list.push(e); else out.set(c, [e]);
      }
    }
    return out;
  };
  const flat = (byFrame: Option['byFrame']) => {
    let n = 0;
    for (const l of byFrame) n += l.length;
    const at = new Int32Array(n), amt = new Float64Array(n);
    let j = 0;
    byFrame.forEach((l, f) => { for (const [di, a] of l) { at[j] = f * 64 + di; amt[j] = a; j++; } });
    return { at, amt };
  };
  const loanBefore = new Map<string, ReturnType<typeof payoffSchedule>>();
  const optionFor = (item: OptItem, day: number | null): Option => {
    const key = `${item.key}|${day ?? 'keep'}|${day == null ? 0 : lead}`;
    const hit = opts.cache?.get(key);
    if (hit) return hit;
    const made = makeOption(item, day);
    opts.cache?.set(key, made);
    return made;
  };
  const makeOption = (item: OptItem, day: number | null): Option => {
    const change = day == null ? undefined : planChange(data, item, day, today, lead);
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
    return { day, change, byFrame, ...flat(byFrame), cycles: cyclesOf(byFrame), sig: sigOf(byFrame, item.kind === 'loan'), cost, tight: tightOf(byFrame), shift: change ? change.shift : 0 };
  };
  /** The best each pay cycle could get from any of these options: the latest place and the smallest amount. */
  const virtualOf = (opts: Option[]): Option => {
    const keys = new Set<number>();
    for (const o of opts) for (const c of o.cycles.keys()) keys.add(c);
    const byFrame: Option['byFrame'] = frames.map(() => []);
    const cycles = new Map<number, CyclePay[]>();
    for (const c of keys) {
      const lists = opts.map((o) => o.cycles.get(c) ?? []);
      // A cycle some option pays a different number of times is left empty: the bound stays on the safe side.
      if (lists.some((l) => l.length !== 1)) continue;
      let latest = lists[0][0], minAmt = Infinity;
      for (const l of lists) { if (l[0].pos > latest.pos) latest = l[0]; if (l[0].amt < minAmt) minAmt = l[0].amt; }
      byFrame[latest.f].push([latest.di, minAmt]);
      cycles.set(c, [{ ...latest, amt: minAmt }]);
    }
    return { day: null, byFrame, ...flat(byFrame), cycles, sig: '', cost: 0, tight: 0, shift: 0, virtual: true };
  };
  // Of days that act the same, the gentler one is suggested: less loan interest, away from paydays, a smaller move.
  const gentler = (x: Option, y: Option) => {
    const c = compareGentle({ ...x, shift: Math.abs(x.shift) }, { ...y, shift: Math.abs(y.shift) });
    return c !== 0 ? c < 0 : (x.day ?? 0) <= 28 && (y.day ?? 0) > 28;
  };

  const searchItems: ItemSearch[] = items.map((item) => {
    const allowed = new Set(item.days);
    const keep = optionFor(item, null);
    const options: Option[] = [keep];
    const classDays: number[][] = [[]], allowedIn: number[][] = [[]];
    const cheapestIn: Array<Option | null> = [null];
    const dayToOption = new Map<number, number>();
    const bySig = new Map<string, number>([[keep.sig, 0]]);
    for (const day of tryDays(item)) {
      const o = optionFor(item, day);
      let at = bySig.get(o.sig);
      if (at == null) {
        at = options.length;
        bySig.set(o.sig, at);
        options.push(o);
        classDays.push([]);
        allowedIn.push([]);
        cheapestIn.push(null);
      } else if (at !== 0) {
        // The class is suggested as a day you allow when it has one, and the gentlest of those.
        const cur = options[at];
        const okNew = allowed.has(day), okCur = cur.day != null && allowed.has(cur.day);
        if ((okNew && !okCur) || (okNew === okCur && gentler(o, cur))) options[at] = o;
      }
      dayToOption.set(day, at);
      if (at !== 0) {
        classDays[at].push(day);
        if (allowed.has(day)) {
          allowedIn[at].push(day);
          const c = cheapestIn[at];
          if (!c || o.cost < c.cost - 0.005 || (Math.abs(o.cost - c.cost) < 0.005 && gentler(o, c))) cheapestIn[at] = o;
        }
      }
    }
    // Options worth trying: keep, and each allowed class no other allowed option beats in every pay cycle.
    const real = options.map((_, i) => i).filter((i) => i === 0 || allowedIn[i].length > 0);
    const useful = real.filter((p) => p === 0 || !real.some((q) => q !== p && dominates(options[q], options[p]) && (!dominates(options[p], options[q]) || q < p)));
    const bestAllowed = options.length;
    options.push(virtualOf(real.map((i) => options[i])));
    classDays.push([]);
    allowedIn.push([]);
    cheapestIn.push(null);
    const bestAny = options.length;
    options.push(virtualOf(options.slice(0, bestAllowed)));
    classDays.push([]);
    allowedIn.push([]);
    cheapestIn.push(null);
    return { item, options, classDays, allowedIn, cheapestIn, dayToOption, useful, bestAllowed, bestAny };
  });

  // Where a reserve would start: this month while its first payday is still ahead, else next month.
  const p0 = frames[1].pays[0];
  const reserveFrom = p0 && p0.ms > todayMs ? 1 : 2;

  // Scoring reuses these buffers: each call fills them in place.
  const work = frames.map((fr) => new Float64Array(fr.base.length));
  const AS2 = new Float64Array(F), TB1 = new Float64Array(F), res = new Float64Array(F);
  const X = new Float64Array(F), seed = new Float64Array(F), endW = new Float64Array(F), nominal = new Float64Array(F);
  const run = (choice: number[], reserve?: number) => {
    for (let f = 0; f < F; f++) work[f].set(frames[f].base);
    for (let i = 0; i < searchItems.length; i++) {
      const o = searchItems[i].options[choice[i]];
      const at = o.at, amt = o.amt;
      for (let j = 0; j < at.length; j++) { const k = at[j]; work[k >> 6][k & 63] += amt[j]; }
    }
    for (let f = 0; f < F; f++) {
      const fr = frames[f], arr = work[f];
      let tb1 = 0, pre = 0;
      for (let d = 0; d < arr.length; d++) { tb1 += arr[d]; if (d < fr.firstPay) pre += arr[d]; }
      const r = reserve == null ? fr.reserve : f >= reserveFrom ? reserve : fr.reserve;
      res[f] = r;
      TB1[f] = round2(tb1);
      AS2[f] = round2(round2(pre) + fr.cushion + r);
    }
    for (let f = 0; f < F - 1; f++) {
      const fr = frames[f];
      // Same carry as the plan: a reserve starting next month is set aside on its 1st, not by this month's paychecks.
      const carry = res[f] === res[f + 1] ? AS2[f + 1] : round2(AS2[f + 1] - res[f + 1] + res[f]);
      const tm = transferMath({ dayBills: work[f], isPay: fr.isPay, N: fr.N, AS2: AS2[f], TargetCarry: carry, TB1: TB1[f], cushion: fr.cushion, maxBills: fr.maxBills, kept: fr.kept });
      X[f] = tm.billsPerPaycheck;
      nominal[f] = fr.kept ? tm.billsPerPaycheck : tm.nominal;
      seed[f] = round2(round2(AS2[f]) + tm.extraFunding);
      endW[f] = round2(seed[f] + tm.billsPerPaycheck * fr.N - TB1[f]);
    }
  };

  const minimum = Math.max(0, round2(Number(s.pocket?.minimumSurvival || 0)));
  const baseMode = s.pocket?.thresholdMode === 'base';
  const keepChoice = searchItems.map(() => 0);
  run(keepChoice);
  const keepSeedNow = seed[1];
  const counted = frames.reduce((t, fr, f) => t + (f >= 1 && f <= months ? fr.pays.filter((p) => p.counted).length : 0), 0);
  const us = new Float64Array(counted);

  const score = (choice: number[], reserve?: number): Score => {
    run(choice, reserve);
    let n = 0, below = 0;
    for (let f = 1; f <= months; f++) {
      for (const p of frames[f].pays) {
        if (!p.counted) continue;
        const spending = round2(p.cap - X[f] - p.savings);
        const u = round2(spending - p.planned);
        us[n++] = u;
        if (minimum > 0.009 && (baseMode ? spending : u) < minimum - 0.009) below++;
      }
    }
    let released = 0, added = 0;
    for (let f = 2; f <= months + 1; f++) {
      const a = round2(seed[f] - endW[f - 1]);
      if (a < 0) released -= a; else added += a;
    }
    // Needing more in Bills right now than today's plan does is a shortfall too (a reserve's set-aside is scored apart).
    if (reserve == null) added += Math.max(0, round2(seed[1] - keepSeedNow));
    let changes = 0, cost = 0, tight = 0, shift = 0;
    for (let i = 0; i < choice.length; i++) {
      const o = searchItems[i].options[choice[i]];
      tight += o.tight;
      if (choice[i] === 0) continue;
      changes++;
      cost += o.cost;
      shift += Math.abs(o.shift);
    }
    const sorted = Array.from(us).sort((a, b) => a - b);
    return { adds: round2(added), min: sorted.length ? sorted[0] : 0, below, sorted, released: round2(released), changes, cost: round2(cost), tight, shift };
  };

  const reserveNeeded = (choice: number[]): number => {
    run(choice);
    let need = 0;
    for (let f = reserveFrom; f <= months; f++) {
      const fr = frames[f];
      if (!fr.N) continue;
      // With the reserve on, the move is the even share; the account may dip into the reserve but never under the cushion.
      const b0 = round2(round2(AS2[f]) - fr.cushion);
      let D = 0, W = 0;
      for (let d = 0; d < fr.isPay.length; d++) {
        if (fr.isPay[d]) D += 1;
        W += work[f][d];
        if (D > 0) need = Math.max(need, W - b0 - nominal[f] * D);
      }
    }
    return need > 0.004 ? Math.ceil(need / 10 - 1e-9) * 10 : 0;
  };

  const overshoot = (choice: number[]): number => {
    run(choice);
    let extra = 0;
    for (let f = 1; f <= months; f++) for (const p of frames[f].pays) if (p.counted) extra += Math.max(0, X[f] - nominal[f]);
    return round2(extra);
  };

  return { items: searchItems, frames, keep: keepChoice, reserveFrom, score, reserveNeeded, overshoot };
}

// ---------- recommendations ----------

export interface PlannedChange extends DueDateChange {
  /** Every allowed day that does as well, within MIN_GAIN of the best possible. */
  okDays: number[];
  /** One-time cost of switching (loan interest; negative saves). */
  cost: number;
  /** Months the new day lands on a payday or the day after. */
  tight: number;
  /** A day that does as well for a lower switching cost (usually on or right after a payday), when there is one. */
  cheaper?: { day: number; to: IsoDate; cost: number; saves: number; tight: number };
  /** What this change alone adds to the lowest Unassigned, and to Unassigned over the whole stretch. */
  effect: { min: number; total: number };
}

/**
 * best: the fewest changes within MIN_GAIN (all together) of the best possible. all: every helpful change, when that's
 * better still. one: the single most useful change. hybrid: the best changes plus a smaller reserve for what they leave.
 * reserve: a reserve alone, no calls.
 */
export type RecommendationKind = 'best' | 'all' | 'one' | 'hybrid' | 'reserve';

export interface Recommendation {
  kind: RecommendationKind;
  changes: PlannedChange[];
  reserve?: { amount: number; from: MonthKey };
  score: Score;
  /** A reserve that would still help after these changes (0 when the changes cover it). */
  reserveAfter: number;
}

/** A limit that may hold back more: a bill you locked or limited to some days, or a payment due too soon to switch. */
export interface Limit {
  kind: 'fixed' | 'days' | 'timing';
  keys: string[];
  names: string[];
  /** Up to how much more it could add, on the lowest paycheck and on average (an upper bound). */
  min: number;
  avg: number;
}

export interface SearchStatus {
  /** exact: every combination of the useful options was checked. search: too many; the best found step by step. */
  method: 'exact' | 'search';
  combinations: number;
  evaluated: number;
  /** The result reaches the best possible for the bills and days you allow (by checking or by the upper bound). */
  optimal: boolean;
  /** The best possible for the bills and days you allow, as an upper bound. */
  bound: Score;
  /** The best possible date change is worth less than MIN_GAIN a paycheck, so none is suggested. */
  belowThreshold: boolean;
  /** What the suggestion leaves out (changes worth less than MIN_GAIN together) compared with every helpful change. */
  leftOut: { changes: number; min: number; avg: number } | null;
  limits: Limit[];
}

export interface Optimization {
  months: number;
  items: OptItem[];
  current: Score;
  /** Reserve the current dates would need for every move to be an even share. */
  reserveNeeded: number;
  recommendations: Recommendation[];
  search: Search;
  status: SearchStatus;
}

/** Combinations of useful options checked one by one; above this the search goes step by step. */
export const EXACT_LIMIT = 8192;
const ALL_DAYS = Array.from({ length: 31 }, (_, i) => i + 1);

interface Sel { choice: number[]; score: Score }
const sameChoice = (a: number[], b: number[]) => a.every((x, i) => x === b[i]);

/**
 * The fewest due-date changes that get within MIN_GAIN of the best possible (checking every combination when that's
 * practical), every helpful change, the single most useful change, a no-calls reserve and changes-plus-reserve, with a
 * status that says whether the result is the best possible or limited by the search, the threshold or your limits.
 */
export function optimize(data: AppData, today: IsoDate, months: number, opts: { exactLimit?: number } = {}): Optimization {
  const items = optItems(data, today);
  const movableItems = items.filter((i) => i.movable);
  const cache = new Map<string, Option>();
  const search = buildSearch(data, today, months, movableItems, { cache });
  const { score } = search;
  const keep = search.keep;
  const current = score(keep);
  const n = search.items.length;
  const active = search.items.map((it, i) => (it.useful.length > 1 ? i : -1)).filter((i) => i >= 0);
  const combinations = active.reduce((p, i) => p * search.items[i].useful.length, 1);
  const bound = score(search.items.map((it) => it.bestAllowed));
  let evaluated = 0;
  const evalScore = (c: number[]) => { evaluated++; return score(c); };

  let method: SearchStatus['method'];
  let best: Sel = { choice: keep.slice(), score: current };
  const bestAt: Array<Sel | undefined> = [{ choice: keep.slice(), score: current }];
  if (combinations <= (opts.exactLimit ?? EXACT_LIMIT)) {
    // Every combination of the useful options.
    method = 'exact';
    const choice = keep.slice();
    const rec = (k: number) => {
      if (k === active.length) {
        const sc = evalScore(choice);
        if (compareScores(sc, best.score) < 0) best = { choice: choice.slice(), score: sc };
        const at = bestAt[sc.changes];
        if (!at || compareScores(sc, at.score) < 0) bestAt[sc.changes] = { choice: choice.slice(), score: sc };
        return;
      }
      const i = active[k];
      for (const o of search.items[i].useful) { choice[i] = o; rec(k + 1); }
      choice[i] = 0;
    };
    rec(0);
  } else {
    // Too many: the change that helps most, again and again, then pairs of changes when no single one helps.
    method = 'search';
    let cur = keep.slice(), curScore = current;
    for (let guard = 0; guard < 4 * n + 8; guard++) {
      let step: Sel | null = null;
      for (const i of active) for (const o of search.items[i].useful) {
        if (o === cur[i]) continue;
        const c = cur.slice(); c[i] = o;
        const sc = evalScore(c);
        if (!step || compareScores(sc, step.score) < 0) step = { choice: c, score: sc };
      }
      if (!step || comparePrimary(step.score, curScore) >= 0) {
        step = null;
        for (let x = 0; x < active.length; x++) for (let y = x + 1; y < active.length; y++) {
          const i = active[x], j = active[y];
          for (const oi of search.items[i].useful) for (const oj of search.items[j].useful) {
            if (oi === cur[i] || oj === cur[j]) continue;
            const c = cur.slice(); c[i] = oi; c[j] = oj;
            const sc = evalScore(c);
            if (!step || compareScores(sc, step.score) < 0) step = { choice: c, score: sc };
          }
        }
        if (!step || comparePrimary(step.score, curScore) >= 0) break;
      }
      cur = step.choice;
      curScore = step.score;
      const at = bestAt[curScore.changes];
      if (!at || compareScores(curScore, at.score) < 0) bestAt[curScore.changes] = { choice: cur.slice(), score: curScore };
    }
    best = { choice: cur, score: curScore };
    // Fewer changes for the same result: drop any change that doesn't change it.
    for (let again = true; again;) {
      again = false;
      for (const i of active) {
        if (best.choice[i] === 0) continue;
        const c = best.choice.slice(); c[i] = 0;
        const sc = evalScore(c);
        if (comparePrimary(sc, best.score) <= 0) { best = { choice: c, score: sc }; again = true; }
      }
    }
    // Single changes, for "one change".
    for (const i of active) for (const o of search.items[i].useful) {
      if (o === 0) continue;
      const c = keep.slice(); c[i] = o;
      const sc = evalScore(c);
      if (!bestAt[1] || compareScores(sc, bestAt[1].score) < 0) bestAt[1] = { choice: c, score: sc };
    }
  }

  // Of the days that leave the result the same (to the dollar), the gentler: a safe buffer after payday first, then less
  // loan interest, then a smaller move. A day that does clearly better always wins.
  const polish = (sel: Sel): Sel => {
    let c = sel.choice.slice(), sc = sel.score;
    for (let i = 0; i < n; i++) {
      if (c[i] === 0) continue;
      const it = search.items[i];
      for (let o = 1; o < it.bestAllowed; o++) {
        if (o === c[i] || !it.allowedIn[o].length) continue;
        const cand = c.slice(); cand[i] = o;
        const s2 = evalScore(cand);
        const better = sameResult(s2, sc) ? compareGentle(s2, sc) < 0 : comparePrimary(s2, sc) < 0;
        if (better) { c = cand; sc = s2; }
      }
    }
    return { choice: c, score: sc };
  };

  const belowThreshold = comparePrimary(best.score, current) < 0 && !worthIt(best.score, current);
  let rec: Sel | null = null;
  if (worthIt(best.score, current)) {
    if (method === 'exact') {
      // The fewest changes that come within MIN_GAIN of the best possible, all together.
      for (let k = 1; k < bestAt.length && !rec; k++) {
        const at = bestAt[k];
        if (at && within(at.score, best.score) && worthIt(at.score, current)) rec = at;
      }
    } else {
      // Drop the least useful change while what's left out stays under MIN_GAIN all together.
      let c = best;
      for (;;) {
        let drop: Sel | null = null;
        for (const i of active) {
          if (c.choice[i] === 0) continue;
          const cand = c.choice.slice(); cand[i] = 0;
          const sc = evalScore(cand);
          if (within(sc, best.score) && worthIt(sc, current) && (!drop || compareScores(sc, drop.score) < 0)) drop = { choice: cand, score: sc };
        }
        if (!drop) break;
        c = drop;
      }
      rec = c;
    }
    rec = rec ? polish(rec) : null;
  }
  const all = polish(best);
  const optimal = method === 'exact' || comparePrimary(best.score, bound) === 0;

  const toChanges = (choice: number[], sc: Score): PlannedChange[] => choice.flatMap((k, i) => {
    if (k === 0) return [];
    const it = search.items[i];
    const o = it.options[k];
    // Every allowed day that does as well as the suggested one: the same lowest paycheck and Safety net result, and the
    // same average to the dollar (a loan's days can differ by a little interest).
    const okDays: number[] = [];
    let cheaper: PlannedChange['cheaper'];
    for (let at = 1; at < it.bestAllowed; at++) {
      if (!it.allowedIn[at].length) continue;
      let ok = at === k;
      if (!ok) { const cand = choice.slice(); cand[i] = at; ok = sameResult(evalScore(cand), sc); }
      if (!ok) continue;
      okDays.push(...it.allowedIn[at]);
      // A day that does as well but costs less interest (usually one on a payday): offered as the alternative.
      const alt = it.cheapestIn[at];
      if (alt?.change && alt.day !== o.day && alt.cost < o.cost - TOL + 0.005 && (!cheaper || alt.cost < cheaper.cost)) {
        cheaper = { day: alt.change.toDay, to: alt.change.to, cost: alt.cost, saves: round2(o.cost - alt.cost), tight: alt.tight };
      }
    }
    const without = choice.slice();
    without[i] = 0;
    const w = evalScore(without);
    const total = (x: Score) => x.sorted.reduce((t, u) => t + u, 0);
    return [{ ...o.change!, okDays: okDays.sort((a, b) => a - b), cost: o.cost, tight: o.tight, ...(cheaper ? { cheaper } : {}), effect: { min: round2(sc.min - w.min), total: round2(total(sc) - total(w)) } }];
  });

  const recommendations: Recommendation[] = [];
  const reserveOnly = search.reserveNeeded(keep);
  const from = search.frames[search.reserveFrom].mk;
  if (rec) {
    const ra = search.reserveNeeded(rec.choice);
    recommendations.push({ kind: 'best', changes: toChanges(rec.choice, rec.score), score: rec.score, reserveAfter: ra });
    if (!sameChoice(all.choice, rec.choice) && comparePrimary(all.score, rec.score) < 0) {
      recommendations.push({ kind: 'all', changes: toChanges(all.choice, all.score), score: all.score, reserveAfter: search.reserveNeeded(all.choice) });
    }
    const one = bestAt[1] ? polish(bestAt[1]) : null;
    if (one && rec.score.changes > 1 && worthIt(one.score, current) && !sameChoice(one.choice, all.choice)) {
      recommendations.push({ kind: 'one', changes: toChanges(one.choice, one.score), score: one.score, reserveAfter: search.reserveNeeded(one.choice) });
    }
    // The changes plus a smaller reserve for the months they can't cover.
    if (ra > 0 && ra < reserveOnly - 0.005) {
      const hs = score(rec.choice, ra);
      if (worthIt(hs, rec.score)) recommendations.push({ kind: 'hybrid', changes: recommendations[0].changes, reserve: { amount: ra, from }, score: hs, reserveAfter: 0 });
    }
  }
  // No calls at all: keep a reserve in the Bills account instead.
  if (reserveOnly > 0) {
    const sc = score(keep, reserveOnly);
    if (worthIt(sc, current)) recommendations.push({ kind: 'reserve', changes: [], reserve: { amount: reserveOnly, from }, score: sc, reserveAfter: 0 });
  }

  const status: SearchStatus = {
    method, combinations, evaluated, optimal, bound, belowThreshold,
    leftOut: rec && comparePrimary(all.score, rec.score) < 0
      ? { changes: all.score.changes - rec.score.changes, min: round2(all.score.min - rec.score.min), avg: round2(meanUnassigned(all.score) - meanUnassigned(rec.score)) }
      : null,
    limits: [],
  };
  // When even the suggested dates leave a paycheck moving more than its even share, check whether your limits hold it back.
  if (search.overshoot(rec ? rec.choice : keep) >= 1) status.limits = limitsFor(data, today, months, items, rec ? rec.score : current, bound, cache);
  return { months, items, current, reserveNeeded: reserveOnly, recommendations, search, status };
}

/**
 * What your due-date limits and the switch timing could be holding back, as upper bounds: a bill you locked or limited to
 * some days, if it could move to any day; and payments due within LEAD_DAYS, if they could switch sooner.
 */
function limitsFor(data: AppData, today: IsoDate, months: number, items: OptItem[], ref: Score, allowedBound: Score, cache: Map<string, Option>): Limit[] {
  const out: Limit[] = [];
  const gain = (sc: Score) => ({ min: round2(sc.min - ref.min), avg: round2(meanUnassigned(sc) - meanUnassigned(ref)) });
  // Bills and loans you locked or limited to some days, freed to any day (a locked one allows none).
  const monthly = items
    .filter((i) => i.day > 0 && i.reason !== 'changing' && i.reason !== 'not-monthly')
    .map((i) => (i.movable ? i : { ...i, days: [] }));
  const limited = monthly.filter((i) => !i.movable || i.days.length < 30);
  if (limited.length) {
    const free = buildSearch(data, today, months, monthly, { tryDays: (i) => ALL_DAYS.filter((d) => d !== i.day), cache });
    const allowedBound = free.items.map((it) => it.bestAllowed);
    const base = free.score(allowedBound);
    if (worthIt(free.score(free.items.map((it) => it.bestAny)), base)) {
      for (let j = 0; j < free.items.length; j++) {
        const it = free.items[j].item;
        if (!limited.some((l) => l.key === it.key)) continue;
        const c = allowedBound.slice();
        c[j] = free.items[j].bestAny;
        const sc = free.score(c);
        if (worthIt(sc, base)) out.push({ kind: it.movable ? 'days' : 'fixed', keys: [it.key], names: [it.name], ...gain(sc) });
      }
    }
  }
  // Payments due within LEAD_DAYS, if they could switch sooner.
  const soon = plusDays(today, LEAD_DAYS);
  const near = items.filter((i) => i.movable && firstOld(data, i, plusDays(today, 1), today) < soon);
  if (near.length) {
    const quick = buildSearch(data, today, months, items.filter((i) => i.movable), { lead: 1, cache });
    const sc = quick.score(quick.items.map((it) => it.bestAllowed));
    if (worthIt(sc, allowedBound)) {
      out.push({ kind: 'timing', keys: near.map((i) => i.key), names: near.map((i) => i.name), ...gain(sc) });
    }
  }
  return out.sort((a, b) => b.avg - a.avg).slice(0, 3);
}

/** How one suggestion compares with the one to act on. */
export type Relation = 'better' | 'same' | 'less';

export interface OptionChoice {
  /** What to act on: the most beneficial suggestion, and of those equally good, the most practical. Null: none needed. */
  primary: Recommendation | null;
  /** Other ways to get the same (or a better) result, worth showing beside it: a reserve, or changes plus a reserve. */
  alternatives: Array<{ rec: Recommendation; relation: Relation }>;
  /** Everything else: date changes that do less, every helpful change, one change. */
  others: Array<{ rec: Recommendation; relation: Relation }>;
}

/** Steps to take: a call per due date, plus one for turning on a reserve. */
export const stepsOf = (r: Pick<Recommendation, 'changes' | 'reserve'>) => r.changes.length + (r.reserve ? 1 : 0);
/** Money kept aside in the Bills account (a reserve), and the one-time switching cost. */
const setAsideOf = (r: Pick<Recommendation, 'reserve'>) => r.reserve?.amount ?? 0;
const costOf = (r: Pick<Recommendation, 'changes'>) => r.changes.reduce((t, c) => t + c.cost, 0);

/**
 * Picks what to act on among the date changes, a reserve and changes plus a reserve. Most beneficial first: anything within
 * MIN_GAIN (all together) of the best result counts as just as good. Of those, the most practical: the fewest steps, then
 * the least money kept aside in Bills, then the lowest switching cost.
 */
export function chooseOptions(recs: Recommendation[]): OptionChoice {
  const candidates = recs.filter((r) => r.kind === 'best' || r.kind === 'hybrid' || r.kind === 'reserve');
  if (!candidates.length) return { primary: null, alternatives: [], others: [] };
  const top = candidates.reduce((a, b) => (comparePrimary(b.score, a.score) < 0 ? b : a));
  const practical = (a: Recommendation, b: Recommendation) =>
    stepsOf(a) - stepsOf(b) || setAsideOf(a) - setAsideOf(b) || costOf(a) - costOf(b);
  const ranked = [...candidates].sort((a, b) => {
    const fa = within(a.score, top.score), fb = within(b.score, top.score);
    if (fa !== fb) return fa ? -1 : 1;
    return fa ? practical(a, b) : comparePrimary(a.score, b.score);
  });
  const primary = ranked[0];
  const relation = (r: Recommendation): Relation => (within(r.score, primary.score) && within(primary.score, r.score) ? 'same' : comparePrimary(r.score, primary.score) < 0 ? 'better' : 'less');
  const alternatives: OptionChoice['alternatives'] = [];
  const others: OptionChoice['others'] = [];
  for (const r of ranked.slice(1)) (relation(r) === 'less' ? others : alternatives).push({ rec: r, relation: relation(r) });
  for (const r of recs) if (r.kind === 'all' || r.kind === 'one') others.push({ rec: r, relation: relation(r) });
  return { primary, alternatives, others };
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

/**
 * Money set aside for a reserve inside the months counted (when it starts next month): kept from what Bills returns that
 * day, and added on top. It's still yours, so it isn't a shortfall and isn't lost from the totals. A reserve starting this
 * month is set aside today, before the months counted.
 */
export function setAsideIn(now: Pick<Metrics, 'adjustments'>, after: Pick<Metrics, 'adjustments'>, reserve: { amount: number; from: MonthKey } | null | undefined): { kept: number; add: number } {
  if (!reserve || reserve.from === after.adjustments[0]?.mk) return { kept: 0, add: 0 };
  const f = reserveFunding(now, after, reserve);
  return { kept: f.fromExtra, add: f.add };
}

/** Money that would have to be added to Bills to pay bills on time, not counting money set aside for a reserve. */
export function shortfall(now: Metrics, after: Metrics, reserve?: { amount: number; from: MonthKey } | null): number {
  return round2(Math.max(0, after.added - setAsideIn(now, after, reserve).add));
}

/** Unassigned plus the extra returned from Bills over the months counted; money set aside for a reserve still counts. */
export function totalWith(now: Metrics, after: Metrics, reserve?: { amount: number; from: MonthKey } | null): number {
  const p = setAsideIn(now, after, reserve);
  return round2(after.unassignedTotal + after.released - after.added + p.kept + p.add);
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

/**
 * What due-date timing costs your paychecks over the next `months`: the average and the most per paycheck that a change
 * (or a reserve) could hand back, and the first paycheck it would help (null when none).
 */
export interface TimingGain { avg: number; max: number; firstMs: number | null }

export function timingGain(data: AppData, today: IsoDate, months: number, engine?: PlanEngine): TimingGain {
  const e = engine ?? new PlanEngine(data, { today, fixes: ALL_FIXES });
  const todayMs = parseISOToMs(today);
  const list = pinches(data, today, months, e);
  let total = 0, count = 0, max = 0, firstMs: number | null = null;
  for (let i = 0; i < months; i++) {
    const p = e.plan(addMonthsKey(today.slice(0, 7), i));
    const ahead = p.paydays.filter((ms) => ms >= todayMs).sort((a, b) => a - b);
    const pin = list.find((x) => x.mk === p.mk);
    count += ahead.length;
    if (!pin || !ahead.length) continue;
    total += pin.extra * ahead.length;
    max = Math.max(max, pin.extra);
    if (firstMs == null && pin.extra >= 0.5) firstMs = ahead[0];
  }
  return { avg: count ? round2(total / count) : 0, max: round2(max), firstMs };
}

/** Whether a timing gain is worth a change: $10 a paycheck on average, or on one paycheck. */
export const worthChanging = (g: TimingGain) => g.avg >= MIN_GAIN || g.max >= MIN_GAIN;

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
