/**
 * Which due date a bank charge pays. Each due date takes one charge, so a second charge at the same company in the same
 * cycle (a snack at the gym, a one-time top-up) is seen for what it is instead of being hidden as the bill.
 */
import { DAY_MS, isoDate, parseISOToMs, type IsoDate } from '../dates';
import { amountOn, amountsOf, startAmount } from '../amounts';
import { round2 } from '../money';
import { occurrencesForRange } from '../schedule';
import { isVariable } from '../variableBills';
import type { AppData, BankTxn, RecurringItem } from '../types';
import { plainWords } from './merchant';

/** How far from the due date a charge may be: the exact amount, text you said is the bill, only a similar amount. */
export const EXACT_DAYS = 16, LINK_DAYS = 15, NEAR_DAYS = 10;

interface Due { billId: string; name: string; group: string; ms: number; amount: number; taken: boolean }
const isExact = (a: number, b: number) => Math.abs(a - b) < 0.005;

export class BillDues {
  private dues: Due[] = [];
  private group = new Map<string, string>();
  constructor(d: AppData, from: IsoDate, to: IsoDate) {
    // Bills with the same name (one on the 6th, one on the 20th) share their due dates.
    for (const b of d.bills) this.group.set(b.id, plainWords(b.name || '') || b.id);
    for (const [ms, list] of occurrencesForRange(parseISOToMs(from) - 40 * DAY_MS, parseISOToMs(to) + 40 * DAY_MS, d.bills, d.settings)) {
      for (const o of list) this.dues.push({ billId: o.id, name: o.name, group: this.group.get(o.id) ?? o.id, ms, amount: round2(Number(o.amount) || 0), taken: false });
    }
  }
  private near(list: Due[], date: IsoDate, days: number): Due | undefined {
    const ms = parseISOToMs(date);
    let best: Due | undefined;
    for (const x of list) if (Math.abs(x.ms - ms) <= days * DAY_MS && (!best || Math.abs(x.ms - ms) < Math.abs(best.ms - ms))) best = x;
    return best;
  }
  private ofBill = (billId: string) => this.dues.filter((x) => x.group === this.group.get(billId));
  private use(x: Due | undefined) { if (x) x.taken = true; return x && { id: x.billId, name: x.name }; }
  /** The bill's nearest due date that isn't paid yet, now paid by this charge. */
  take(billId: string, date: IsoDate, days: number, amount?: number) {
    return this.use(this.near(this.ofBill(billId).filter((x) => !x.taken && (amount == null || isExact(x.amount, amount))), date, days));
  }
  /** Any bill due for exactly this amount within a few days. */
  takeAmount(amount: number, date: IsoDate, days: number) {
    return this.use(this.near(this.dues.filter((x) => !x.taken && isExact(x.amount, amount)), date, days));
  }
  /** The bill's payment around this date is already accounted for. */
  covered(billId: string, date: IsoDate, days: number) {
    const list = this.ofBill(billId);
    return !this.near(list.filter((x) => !x.taken), date, days) && !!this.near(list.filter((x) => x.taken), date, days);
  }
}

/** Close enough to be the bill without asking: a little more or less, or up to double (or half) for a variable bill. */
export function closeAmount(amount: number, planned: number, variable: boolean): boolean {
  if (!(planned > 0)) return true;
  if (variable) return amount >= planned * 0.5 && amount <= planned * 2;
  return Math.abs(amount - planned) <= Math.max(1, planned * 0.25);
}

/** The bill's due date a charge on `date` is for, and what the plan has for it. */
function dueNear(d: AppData, b: RecurringItem, date: IsoDate): { date: IsoDate; amount: number } | undefined {
  const at = parseISOToMs(date);
  let best: { ms: number; amount: number } | undefined;
  for (const [ms, list] of occurrencesForRange(at - EXACT_DAYS * DAY_MS, at + EXACT_DAYS * DAY_MS, [b], d.settings)) {
    if (!best || Math.abs(ms - at) < Math.abs(best.ms - at)) best = { ms, amount: round2(Number(list[0].amount) || 0) };
  }
  return best && { date: isoDate(best.ms), amount: best.amount };
}
/** What the plan has for the payment a charge on `date` is for (an earlier amount when the bill changed later). */
export const plannedAmount = (d: AppData, b: RecurringItem, date: IsoDate): number => dueNear(d, b, date)?.amount ?? amountOn(b, date);
/** The bill costs `amount` from the payment a charge on `date` was for. Payments before it keep what they had. */
export function changePrice(d: AppData, b: RecurringItem, amount: number, date: IsoDate, today?: IsoDate) {
  const next = startAmount(b, amount, dueNear(d, b, date)?.date ?? date, today, true);
  b.amount = next.amount;
  if (next.was) b.was = next.was; else delete b.was;
}

const money = (t: BankTxn) => round2(Math.abs(t.amount));
const filedBill = (d: AppData, t: BankTxn): RecurringItem | undefined =>
  (t.amount < 0 && t.how.startsWith('bill:') ? d.bills.find((b) => (t.billId ? b.id === t.billId : b.name === t.how.slice(5))) : undefined);

/**
 * Marks the due dates that charges from earlier imports paid. Returns the ones that paid none: filed as a bill by an
 * older version of the app (which only compared the name and a rough amount), though that bill was already paid.
 */
export function claimFiled(d: AppData, dues: BillDues): BankTxn[] {
  const filed = d.bank.txns.flatMap((t) => { const b = filedBill(d, t); return b ? [{ t, b, off: Math.min(...amountsOf(b).map((a) => Math.abs(money(t) - a))) }] : []; });
  // The exact amount pays its due date first, then the closest ones.
  filed.sort((x, y) => x.off - y.off || x.t.date.localeCompare(y.t.date));
  const extra: BankTxn[] = [];
  for (const { t, b, off } of filed) {
    const linked = (d.bank.billLinks || []).some((l) => l.billId === b.id && isExact(l.amount, money(t)));
    const sure = off < 0.005 || linked || !!t.billOk;
    const paid = dues.take(b.id, t.date, sure ? EXACT_DAYS : NEAR_DAYS);
    if (!paid && !sure && t.status === 'skipped') extra.push(t);
  }
  return extra;
}

/** Charges filed as bills by an older version that look like purchases. You decide; see keepAsBills. */
export function billMixups(d: AppData): BankTxn[] {
  const dates = d.bank.txns.filter((t) => t.how.startsWith('bill:') && !t.billOk).map((t) => t.date).sort();
  if (!dates.length) return [];
  return claimFiled(d, new BillDues(d, dates[0], dates[dates.length - 1])).sort((a, b) => b.date.localeCompare(a.date));
}

/** They really are bills: don't bring them up again. */
export function keepAsBills(d: AppData, ids: string[]) {
  for (const t of d.bank.txns) if (ids.includes(t.id)) t.billOk = true;
}

export interface PriceCheck { bill: RecurringItem; charged: number; planned: number; date: IsoDate }
const PRICE_DAYS = 100;

/** Bills whose latest bank charge was more than the plan has (over 50 cents, and not already answered). */
export function priceChecks(d: AppData, today: IsoDate): PriceCheck[] {
  const since = isoDate(parseISOToMs(today) - PRICE_DAYS * DAY_MS);
  const recent = d.bank.txns.filter((t) => t.date >= since && t.how.startsWith('bill:'));
  if (!recent.length) return [];
  const mixed = new Set(billMixups(d).map((t) => t.id));
  const out: PriceCheck[] = [];
  for (const bill of d.bills) {
    if (isVariable(bill)) continue;
    const last = recent.filter((t) => !mixed.has(t.id) && filedBill(d, t) === bill).sort((a, b) => b.date.localeCompare(a.date))[0];
    if (!last) continue;
    // A one-time extra you put in a budget isn't the bill's price.
    const extra = d.spendEntries.filter((e) => e.bankTxnId === last.id).reduce((s, e) => s + e.amount, 0);
    const charged = round2(money(last) - extra), planned = round2(Number(bill.amount) || 0);
    // The plan's amount now, or the one it had for that payment, already covers it.
    if (charged - Math.max(planned, plannedAmount(d, bill, last.date)) <= 0.5) continue;
    if (Number(d.bank.priceOk?.[bill.id]) >= charged - 0.5) continue;
    out.push({ bill, charged, planned, date: last.date });
  }
  return out;
}

/** Change the bill to what it was charged, from the first charge at that price on, or keep the plan's amount. */
export function acceptPrice(d: AppData, billId: string, charged: number, change: boolean, today?: IsoDate) {
  const b = d.bills.find((x) => x.id === billId);
  if (!b) return;
  const mixed = new Set(billMixups(d).map((t) => t.id));
  const at = d.bank.txns.filter((t) => !mixed.has(t.id) && filedBill(d, t) === b).sort((x, y) => y.date.localeCompare(x.date));
  const older = at.findIndex((t) => !isExact(money(t), charged));
  const first = (older < 0 ? at : at.slice(0, older)).pop() ?? at[0];
  if (change) { if (first) changePrice(d, b, charged, first.date, today); else b.amount = charged; }
  else d.bank.priceOk = { ...(d.bank.priceOk || {}), [billId]: charged };
}
