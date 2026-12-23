/**
 * Paydays and recurrence rules, ported line-for-line from v117
 * (getPaydaysForPay, getPaydaysForMonth, getPayCapInfoForMonth, nextPaydayAfterMs,
 *  billOccurrencesForMonth, billOccurrencesForRange).
 */
import {
  addDaysMs, addMonthsKey, daysInMonth, isoDate, monthEndMs, monthStartMs, msUTC, parseISOToMs,
  parseMonthKey, toDateObj, type MonthKey,
} from './dates';
import { clampInt, round2 } from './money';
import type { DateChange, PaydayAmount, PaydayMove, PaySchedule, RecurringItem, Rule, Settings } from './types';
import { amountAt, cleanPast } from './amounts';
import { cleanPauses, inPause } from './pause';
import { occurrenceAmount } from './variableBills';

export interface Occ { id: string; name: string; amount: number; debtId?: string }
export type OccMap = Map<number, Occ[]>;

function uniqSorted(list: number[]): number[] {
  return list.slice().sort((a, b) => a - b).filter((v, i, a) => i === 0 || v !== a[i - 1]);
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const validMoves = (pay: Partial<PaySchedule> | null | undefined) =>
  (Array.isArray(pay?.moved) ? pay!.moved : []).filter((m) => m && ISO_RE.test(String(m.from)) && ISO_RE.test(String(m.to)));

/**
 * Paydays in a month, with one-time moves applied: a payday that came early or late counts on the day it came
 * (so its pay period, budgets and transfers start that day), even when that day is in the next or previous month.
 */
export function getPaydaysForPay(monthKey: MonthKey, pay: Partial<PaySchedule> | null | undefined): number[] {
  const base = scheduledPaydaysForPay(monthKey, pay);
  const moves = validMoves(pay).filter((m) => m.from !== m.to && scheduledPaydaysForPay(m.from.slice(0, 7), pay).includes(parseISOToMs(m.from)));
  if (!moves.length) return base;
  const out = base.filter((ms) => !moves.some((m) => m.from === isoDate(ms)));
  for (const m of moves) if (m.to.slice(0, 7) === monthKey) out.push(parseISOToMs(m.to));
  return uniqSorted(out);
}

/** The move, if any, that put a payday on this date (so screens can say "usually Nov 13"). */
export function paydayMoveTo(iso: string, settings: Pick<Settings, 'pay' | 'pay2'>): PaydayMove | null {
  for (const pay of [settings.pay, settings.pay2]) {
    const m = validMoves(pay).find((x) => x.to === iso && x.from !== x.to);
    if (m && scheduledPaydaysForPay(m.from.slice(0, 7), pay).includes(parseISOToMs(m.from))) return m;
  }
  return null;
}

/** The usual date of the payday shown on this date (itself when it wasn't moved). */
export const usualPayday = (iso: string, settings: Pick<Settings, 'pay' | 'pay2'>): string => paydayMoveTo(iso, settings)?.from ?? iso;

const validAmounts = (pay: Partial<PaySchedule> | null | undefined): PaydayAmount[] =>
  (Array.isArray(pay?.amounts) ? pay!.amounts : []).filter((a) => a && ISO_RE.test(String(a.date)) && Number.isFinite(Number(a.amount)) && Number(a.amount) > 0);

/** For one pay schedule: the usual date of its payday shown on `iso` (itself when that payday wasn't moved). */
function usualForPay(pay: Partial<PaySchedule>, iso: string): string {
  const m = validMoves(pay).find((x) => x.to === iso && x.from !== x.to && scheduledPaydaysForPay(x.from.slice(0, 7), pay).includes(parseISOToMs(x.from)));
  return m ? m.from : iso;
}

/** A schedule's usual paycheck for the payday usually on `usualIso` (an earlier one when it has changed since). */
const usualPaycheck = (pay: Partial<PaySchedule>, usualIso: string): number =>
  amountAt(Number(pay.paycheckCap || 0), pay.was ? cleanPast(pay.was) : undefined, usualIso);

/** What one pay schedule pays on its payday shown on `iso`: the one-time amount when one is set, else its usual paycheck. */
export function paycheckOn(pay: Partial<PaySchedule>, iso: string): number {
  if (!pay.amounts?.length && !pay.was?.length) return Number(pay.paycheckCap || 0);
  const date = usualForPay(pay, iso);
  const a = validAmounts(pay).find((x) => x.date === date);
  return a ? round2(Number(a.amount)) : usualPaycheck(pay, date);
}

/** The usual date of a schedule's first payday on or after `iso`: where a new paycheck amount starts. */
export function nextUsualPayday(pay: Partial<PaySchedule>, iso: string): string {
  let mk = iso.slice(0, 7);
  for (let g = 0; g < 24; g++) {
    const p = getPaydaysForPay(mk, pay).find((ms) => isoDate(ms) >= iso);
    if (p != null) return usualForPay(pay, isoDate(p));
    mk = addMonthsKey(mk, 1);
  }
  return iso;
}

export interface PaydayAmountInfo { which: 'pay' | 'pay2'; usualDate: string; usual: number; amount: number; oneTime: boolean }

/** The paycheck on the payday shown on `iso` (the first schedule paid that day): its usual and actual amount. */
export function paydayAmountInfo(iso: string, settings: Pick<Settings, 'pay' | 'pay2'>): PaydayAmountInfo | null {
  for (const which of ['pay', 'pay2'] as const) {
    const pay = settings[which];
    if (!pay || !getPaydaysForPay(iso.slice(0, 7), pay).includes(parseISOToMs(iso))) continue;
    const usualDate = usualForPay(pay, iso);
    const a = validAmounts(pay).find((x) => x.date === usualDate);
    const usual = usualPaycheck(pay, usualDate);
    return { which, usualDate, usual, amount: a ? round2(Number(a.amount)) : usual, oneTime: !!a };
  }
  return null;
}

/**
 * Count a different amount for the one paycheck usually paid on `usualIso` (or back to the usual amount with null
 * or the usual amount itself). Only that paycheck changes. Returns false when that schedule has no payday then.
 */
export function setPaydayAmount(settings: Pick<Settings, 'pay' | 'pay2'>, which: 'pay' | 'pay2', usualIso: string, amount: number | null): boolean {
  const pay = settings[which];
  if (!pay || !scheduledPaydaysForPay(usualIso.slice(0, 7), pay).includes(parseISOToMs(usualIso))) return false;
  const rest = validAmounts(pay).filter((a) => a.date !== usualIso);
  const back = amount == null || !(amount > 0) || Math.abs(amount - usualPaycheck(pay, usualIso)) < 0.005;
  pay.amounts = back ? rest : [...rest, { date: usualIso, amount: round2(amount) }].sort((a, b) => a.date.localeCompare(b.date));
  return true;
}

/**
 * Move one payday to the day the money came (or back to its usual day when they're the same). Applies to every pay
 * schedule that has a payday on the usual date. Returns false when neither does.
 */
export function movePayday(settings: Pick<Settings, 'pay' | 'pay2'>, fromIso: string, toIso: string): boolean {
  let hit = false;
  for (const pay of [settings.pay, settings.pay2]) {
    if (!pay || !scheduledPaydaysForPay(fromIso.slice(0, 7), pay).includes(parseISOToMs(fromIso))) continue;
    const rest = validMoves(pay).filter((m) => m.from !== fromIso);
    pay.moved = toIso === fromIso ? rest : [...rest, { from: fromIso, to: toIso }].sort((a, b) => a.from.localeCompare(b.from));
    hit = true;
  }
  return hit;
}

/** The usual schedule, without one-time moves. */
export function scheduledPaydaysForPay(monthKey: MonthKey, pay: Partial<PaySchedule> | null | undefined): number[] {
  const start = monthStartMs(monthKey);
  const end = monthEndMs(monthKey);
  const p = pay && typeof pay === 'object' ? pay : {};
  const freq = String(p.frequency || 'semimonthly');

  if (freq === 'semimonthly') {
    const { y, m } = parseMonthKey(monthKey);
    const dim = daysInMonth(y, m);
    const dom1 = clampInt(p.semimonthlyDom1 ?? 15, 1, dim);
    const dom2 = Math.max(1, Math.min(dim, clampInt(p.semimonthlyDom2 ?? dim, 1, 31)));
    return uniqSorted([msUTC(y, m, dom1), msUTC(y, m, dom2)]);
  }

  if (freq === 'monthly') {
    const { y, m } = parseMonthKey(monthKey);
    const dim = daysInMonth(y, m);
    let dom = Number(p.monthlyDom || 0);
    if (!dom) dom = Number(String(p.anchorNextPayday ?? '').split('-')[2] || 1);
    return [msUTC(y, m, clampInt(dom, 1, dim))];
  }

  if (freq === 'custom') {
    const out: number[] = [];
    for (const iso of Array.isArray(p.customDates) ? p.customDates : []) {
      if (String(iso).slice(0, 7) === monthKey) {
        const ms = parseISOToMs(iso);
        if (ms >= start && ms <= end) out.push(ms);
      }
    }
    return uniqSorted(out);
  }

  const step = freq === 'weekly' ? 7 : 14;
  const anchor = parseISOToMs(String(p.anchorNextPayday ?? ''));
  let first = anchor;
  while (first > start) first = addDaysMs(first, -step);
  const out: number[] = [];
  let cur = first;
  while (cur < start) cur = addDaysMs(cur, step);
  while (cur <= end) {
    out.push(cur);
    cur = addDaysMs(cur, step);
  }
  return out;
}

export function getPaydaysForMonth(monthKey: MonthKey, settings: Pick<Settings, 'pay' | 'pay2'>): number[] {
  const p1 = getPaydaysForPay(monthKey, settings.pay);
  const p2 = settings.pay2 ? getPaydaysForPay(monthKey, settings.pay2) : [];
  return uniqSorted(p1.concat(p2));
}

export function nextPaydayAfterMs(ms: number, settings: Pick<Settings, 'pay' | 'pay2'>): number | null {
  let mk = isoDate(ms).slice(0, 7);
  for (let guard = 0; guard < 36; guard++) {
    for (const p of getPaydaysForMonth(mk, settings)) if (p > ms) return p;
    mk = addMonthsKey(mk, 1);
  }
  return null;
}

function parseAnchorIso(rule: Rule & Record<string, unknown>): string | null {
  const a = rule.anchor || rule.iso || rule.date || rule.ymd || '';
  const iso = String(a || '');
  return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : null;
}

/** A saved due-date change the plan can use (null when it's missing or broken). */
export function validDateChange(c: unknown): DateChange | null {
  if (!c || typeof c !== 'object') return null;
  const x = c as Partial<DateChange>;
  if (!x.was || typeof x.was !== 'object' || typeof x.was.type !== 'string') return null;
  if (!ISO_RE.test(String(x.from)) || !ISO_RE.test(String(x.to))) return null;
  return x as DateChange;
}

export function occurrencesForMonth(monthKey: MonthKey, items: RecurringItem[], settings: Pick<Settings, 'pay' | 'pay2'>): OccMap {
  const start = monthStartMs(monthKey);
  const end = monthEndMs(monthKey);
  const { y, m } = parseMonthKey(monthKey);
  const dim = daysInMonth(y, m);
  const occ: OccMap = new Map();
  const addAt = (ms: number, item: Occ) => {
    if (!Number.isFinite(ms) || ms < start || ms > end) return;
    const list = occ.get(ms);
    if (list) list.push(item); else occ.set(ms, [item]);
  };
  let extraMonth: string | undefined;
  /** Calls `add` for each date in this month that `r` falls on. */
  const addRuleOcc = (r: Rule, add: (ms: number) => void) => {
    const rule = (r || {}) as Rule & Record<string, unknown>;
    const type = String(rule.type || 'monthly_dom');
    if (type === 'monthly_dom') {
      add(msUTC(y, m, clampInt(rule.dom ?? 1, 1, dim)));
    } else if (type === 'weekly_dow') {
      const target = clampInt(rule.dow ?? 1, 0, 6);
      for (let d = 1; d <= dim; d++) {
        const ms = msUTC(y, m, d);
        if (toDateObj(ms).dow === target) add(ms);
      }
    } else if (type === 'annual_md') {
      const iso = parseAnchorIso(rule);
      if (!iso) return;
      const mm = clampInt(Number(iso.slice(5, 7)), 1, 12);
      const dd = clampInt(Number(iso.slice(8, 10)), 1, 31);
      if (mm !== m) return;
      add(msUTC(y, m, clampInt(dd, 1, dim)));
    } else if (type === 'one_time') {
      const iso = parseAnchorIso(rule);
      if (!iso || iso.slice(0, 7) !== monthKey) return;
      add(parseISOToMs(iso));
    } else if (type === 'biweekly') {
      const iso = parseAnchorIso(rule);
      if (!iso) return;
      let first = parseISOToMs(iso);
      while (first > start) first = addDaysMs(first, -14);
      let cur = first;
      while (cur < start) cur = addDaysMs(cur, 14);
      while (cur <= end) {
        add(cur);
        cur = addDaysMs(cur, 14);
      }
    } else if (type === 'perpay') {
      if (extraMonth && String(extraMonth).length === 7 && monthKey < String(extraMonth)) return;
      for (const p of getPaydaysForMonth(monthKey, settings)) add(p);
    }
  };

  for (const b of items || []) {
    const base: Occ = { id: b.id, name: b.name, amount: Number(b.amount) };
    const debtId = (b as RecurringItem & { _debtId?: string })._debtId;
    if (debtId) base.debtId = debtId;
    // A variable bill's due date with its own amount gets that amount; every other one uses the bill's amount.
    const hasOwn = !!b && b.amountType === 'variable' && !!b.overrides;
    const pauses = b?.pauses ? cleanPauses(b.pauses) : undefined;
    // Dates before a change keep the amount they had.
    const past = b?.was ? cleanPast(b.was) : undefined;
    const addOcc = (ms: number) => {
      if (pauses && Number.isFinite(ms) && inPause(pauses, isoDate(ms))) return;
      if ((!hasOwn && !past) || !Number.isFinite(ms)) { addAt(ms, base); return; }
      const iso = isoDate(ms);
      const amount = (hasOwn ? occurrenceAmount(b, iso) : undefined) ?? amountAt(base.amount, past, iso);
      addAt(ms, amount === base.amount ? base : { ...base, amount });
    };
    const rule = (b && b.rule ? b.rule : {}) as Rule;
    extraMonth = b?._extraMonth;
    // A confirmed due-date change: the old rule before the switch, the item's rule from the new first date on.
    const change = b ? validDateChange(b.dateChange) : null;
    if (change) {
      const fromMs = parseISOToMs(change.from), toMs = parseISOToMs(change.to);
      addRuleOcc(change.was, (ms) => { if (ms < fromMs) addOcc(ms); });
      addRuleOcc(rule, (ms) => { if (ms >= toMs) addOcc(ms); });
    } else addRuleOcc(rule, addOcc);
  }
  return occ;
}

/** Occurrences across month boundaries (used for pay periods that cross months). */
export function occurrencesForRange(startMs: number, endMs: number, items: RecurringItem[], settings: Pick<Settings, 'pay' | 'pay2'>): OccMap {
  const out: OccMap = new Map();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return out;
  let mk = isoDate(startMs).slice(0, 7);
  const mkEnd = isoDate(endMs).slice(0, 7);
  for (let guard = 0; guard < 36; guard++) {
    for (const [dms, list] of occurrencesForMonth(mk, items, settings)) {
      if (dms < startMs || dms > endMs) continue;
      const cur = out.get(dms);
      if (cur) cur.push(...list); else out.set(dms, [...list]);
    }
    if (mk === mkEnd) break;
    mk = addMonthsKey(mk, 1);
  }
  return out;
}

export interface PayCapInfo {
  paydays: number[];
  payCaps: number[];
  pay1Caps: number[];
  pay2Caps: number[];
  minCap: number;
  otherIncomeTotal: number;
  otherIncomePerPayday: number;
  otherIncomeAlloc: number[];
}

/** Paycheck amount for each payday, with extra income credited to the pay period it lands in. */
export function getPayCapInfoForMonth(monthKey: MonthKey, settings: Settings, paydays?: number[]): PayCapInfo {
  const days = (Array.isArray(paydays) ? paydays : getPaydaysForMonth(monthKey, settings)).slice().sort((a, b) => a - b);
  const p1 = settings.pay || ({} as PaySchedule);
  const p2 = settings.pay2 || null;
  const p1days = getPaydaysForPay(monthKey, p1);
  const p2days = p2 ? getPaydaysForPay(monthKey, p2) : [];
  const baseCaps = new Map<number, number>(), cap1Caps = new Map<number, number>(), cap2Caps = new Map<number, number>();
  for (const d of days) { baseCaps.set(d, 0); cap1Caps.set(d, 0); cap2Caps.set(d, 0); }
  // Each payday's paycheck is the usual amount, or the one-time amount set for that paycheck.
  for (const d of p1days) if (baseCaps.has(d)) { const cap1 = paycheckOn(p1, isoDate(d)); baseCaps.set(d, baseCaps.get(d)! + cap1); cap1Caps.set(d, cap1Caps.get(d)! + cap1); }
  for (const d of p2days) if (p2 && baseCaps.has(d)) { const cap2 = paycheckOn(p2, isoDate(d)); baseCaps.set(d, baseCaps.get(d)! + cap2); cap2Caps.set(d, cap2Caps.get(d)! + cap2); }

  const occ = occurrencesForMonth(monthKey, Array.isArray(settings.otherIncomes) ? settings.otherIncomes : [], settings);
  const alloc = new Array<number>(days.length).fill(0);
  let total = 0;
  const findPayIndexForDate = (ms: number) => {
    if (!days.length) return null;
    let lo = 0, hi = days.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (days[mid] <= ms) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans >= 0 ? ans : 0;
  };
  for (const [ms, list] of occ) {
    for (const it of list) {
      const amt = Number(it.amount || 0);
      if (!amt) continue;
      total += amt;
      const idx = findPayIndexForDate(ms);
      if (idx != null) alloc[idx] = round2(Number(alloc[idx] || 0) + amt);
    }
  }
  const payCaps = days.map((d, i) => round2(Number(baseCaps.get(d) || 0) + Number(alloc[i] || 0)));
  return {
    paydays: days,
    payCaps,
    pay1Caps: days.map((d) => round2(Number(cap1Caps.get(d) || 0))),
    pay2Caps: days.map((d) => round2(Number(cap2Caps.get(d) || 0))),
    minCap: payCaps.length ? Math.min(...payCaps) : 0,
    otherIncomeTotal: round2(total),
    otherIncomePerPayday: days.length ? round2(total / days.length) : 0,
    otherIncomeAlloc: alloc,
  };
}

/** Human description of a repeat rule: "Monthly on the 1st", "Every other Fri from Oct 30". */
export function describeRule(rule: Rule | undefined): string {
  const r = rule || ({ type: 'monthly_dom', dom: 1 } as Rule);
  const ord = (n: number) => {
    const s = ['th', 'st', 'nd', 'rd'], v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  };
  const dows = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const mons = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const anchorText = (iso?: string) => {
    if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return '';
    return `${mons[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8, 10))}`;
  };
  switch (r.type) {
    case 'monthly_dom': {
      const d = clampInt(r.dom ?? 1, 1, 31);
      return d >= 31 ? 'Monthly on the last day' : `Monthly on the ${ord(d)}`;
    }
    case 'weekly_dow': return `Every ${dows[clampInt(r.dow ?? 1, 0, 6)]}`;
    case 'annual_md': return `Yearly on ${anchorText(r.anchor) || 'a set date'}`;
    case 'one_time': return r.anchor ? `Once on ${anchorText(r.anchor)}, ${r.anchor.slice(0, 4)}` : 'Once';
    case 'biweekly': {
      const a = r.anchor ? toDateObj(parseISOToMs(r.anchor)) : null;
      return a ? `Every other ${dows[a.dow]}` : 'Every two weeks';
    }
    case 'perpay': return 'Every payday';
    default: return 'Repeats';
  }
}
