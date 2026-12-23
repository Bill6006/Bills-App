/** Fills in anything missing from saved or backed-up data so older saves keep working as the app grows. */
import { isMonthKey, type IsoDate } from '../engine/dates';
import { isPayMethod, PAY_ACCOUNT_SHORT_MAX, type AppData, type DebtPayment, type DueFlex, type PayAccount } from '../engine/types';
import { validDateChange } from '../engine/schedule';
import { validDueChange } from '../engine/loans';
import { DEFAULT_PAY, DEFAULT_PREFS, defaultPayAccounts, makeDefaultData } from './defaults';
import { cleanVariable } from '../engine/variableBills';
import { cleanPauses } from '../engine/pause';
import { cleanPast } from '../engine/amounts';
import { cleanPastMoves } from '../engine/pastMoves';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
/** A list of records, without any that aren't records (a null entry would break the screens that show the list). */
const recs = <T>(v: unknown): T[] => { const a = arr<T>(v); return a.every(isObj) ? a : a.filter(isObj); };

/** Saved payment accounts, cleaned up. Data from before they existed gets the defaults; a list you emptied stays empty. */
function cleanPayAccounts(v: unknown): PayAccount[] {
  if (!Array.isArray(v)) return defaultPayAccounts();
  const seen = new Set<string>();
  const out: PayAccount[] = [];
  for (const a of v) {
    if (!isObj(a) || typeof a.id !== 'string' || !a.id || seen.has(a.id)) continue;
    seen.add(a.id);
    out.push({ id: a.id, name: typeof a.name === 'string' ? a.name : '', short: typeof a.short === 'string' ? a.short.slice(0, PAY_ACCOUNT_SHORT_MAX) : '' });
  }
  return out;
}

/** Bill Optimization limits, kept only when they make sense (days 1–31; `fixed` only when true). */
function cleanFlex(v: unknown): DueFlex | undefined {
  if (!isObj(v)) return undefined;
  const day = (x: unknown) => (Number.isInteger(x) && (x as number) >= 1 && (x as number) <= 31 ? (x as number) : undefined);
  const out: DueFlex = {};
  if (v.fixed === true) out.fixed = true;
  const from = day(v.from), to = day(v.to);
  if (from != null && to != null) { out.from = from; out.to = to; }
  return Object.keys(out).length ? out : undefined;
}

/** Drops a key whose value isn't usable; keeps the object as it is otherwise. */
function keepIf<T extends Obj>(o: T, key: string, cleaned: unknown): T {
  if (!(key in o)) return o;
  if (cleaned !== undefined) return o[key] === cleaned ? o : { ...o, [key]: cleaned };
  const rest = { ...o };
  delete rest[key];
  return rest;
}

const dropPast = <T extends object>(o: T, by: 'day' | 'month' = 'day'): T => keepIf(o as T & Obj, 'was', cleanPast((o as Obj).was, by));

export function upgradeData(raw: unknown, today: IsoDate): AppData {
  const base = makeDefaultData(today);
  if (!isObj(raw)) return base;
  const r = raw as Partial<AppData> & Obj;
  const s = (isObj(r.settings) ? r.settings : {}) as Partial<AppData['settings']>;
  const settings: AppData['settings'] = {
    ...base.settings,
    ...s,
    baseMonth: isMonthKey(s.baseMonth) ? s.baseMonth : base.settings.baseMonth,
    trueSavingsMonth: isMonthKey(s.trueSavingsMonth) ? s.trueSavingsMonth : (isMonthKey(s.baseMonth) ? s.baseMonth : base.settings.trueSavingsMonth),
    pocket: { ...base.settings.pocket, ...(isObj(s.pocket) ? s.pocket : {}) },
    pay: { ...DEFAULT_PAY(today), ...(isObj(s.pay) ? s.pay : {}) },
    pay2: isObj(s.pay2) ? { ...DEFAULT_PAY(today), ...s.pay2 } : null,
    otherIncomes: recs(s.otherIncomes),
    transferSplit: { ...base.settings.transferSplit, ...(isObj(s.transferSplit) ? s.transferSplit : {}) },
    savings: { ...base.settings.savings, ...(isObj(s.savings) ? s.savings : {}) },
  };
  // Earlier amounts and kept Bills moves stay only when they're usable.
  settings.pay = dropPast(settings.pay);
  if (settings.pay2) settings.pay2 = dropPast(settings.pay2);
  settings.savings = dropPast(settings.savings, 'month');
  settings.otherIncomes = settings.otherIncomes.map((x) => dropPast(x));
  const moves = cleanPastMoves((s as Obj).pastMoves);
  if (moves) settings.pastMoves = moves; else delete settings.pastMoves;
  // A smoothing reserve stays only with an amount above zero and a start month.
  const r0 = (s as Obj).reserve;
  if (isObj(r0) && Number.isFinite(Number(r0.amount)) && Number(r0.amount) > 0 && isMonthKey(r0.from)) settings.reserve = { amount: Math.round(Number(r0.amount) * 100) / 100, from: r0.from };
  else delete settings.reserve;
  const prefs = { ...DEFAULT_PREFS, ...(isObj(r.prefs) ? r.prefs : {}) } as AppData['prefs'];
  prefs.paydayChecks = isObj(prefs.paydayChecks) ? prefs.paydayChecks : {};
  prefs.graphHiddenIds = arr<string>(prefs.graphHiddenIds);
  prefs.payAccounts = cleanPayAccounts(isObj(r.prefs) ? (r.prefs as Obj).payAccounts : undefined);
  if (prefs.billOptMonths !== 12 && prefs.billOptMonths !== 24) delete prefs.billOptMonths;
  const debts = recs<AppData['debts'][number]>(r.debts).map((d) => keepIf(keepIf({
    ...d,
    payments: recs<DebtPayment>(d.payments),
    autoPay: typeof d.autoPay === 'boolean' ? d.autoPay : true,
    autoPaidThrough: typeof d.autoPaidThrough === 'string' && d.autoPaidThrough ? d.autoPaidThrough : today,
    interestStartDate: d.interestStartDate || '',
  } as AppData['debts'][number] & Obj, 'dueChange', validDueChange(d.dueChange) ?? undefined), 'dueFlex', cleanFlex(d.dueFlex)));
  // A bill's payment method stays only if it's one the app knows; its payment account only if it's an id; its amount
  // type and one-time amounts only when they make sense.
  const bills = recs<AppData['bills'][number]>(r.bills).map((raw) => {
    if (!isObj(raw)) return raw;
    // A due-date change, Bill Optimization limits and pauses stay only when they're usable.
    const b = keepIf(keepIf(keepIf(keepIf(cleanVariable(raw) as AppData['bills'][number] & Obj, 'dateChange', validDateChange(raw.dateChange) ?? undefined), 'dueFlex', cleanFlex(raw.dueFlex)), 'pauses', cleanPauses(raw.pauses)), 'was', cleanPast(raw.was));
    const badMethod = 'payMethod' in b && !isPayMethod(b.payMethod);
    const badAccount = 'payAccount' in b && !(typeof b.payAccount === 'string' && b.payAccount);
    if (!badMethod && !badAccount) return b;
    const rest = { ...b };
    if (badMethod) delete rest.payMethod;
    if (badAccount) delete rest.payAccount;
    return rest;
  });
  const extras = recs<AppData['extras'][number]>(r.extras).map((x) => dropPast(x));
  const order = isObj(r.order) ? (r.order as AppData['order']) : { bills: [], extras: [] };
  const fixOrder = (saved: unknown, ids: string[]) => {
    const list = arr<string>(saved).filter((id, i, a) => ids.includes(id) && a.indexOf(id) === i);
    for (const id of ids) if (!list.includes(id)) list.push(id);
    return list;
  };
  return {
    version: 1,
    settings,
    bills,
    extras,
    debts,
    spendEntries: recs(r.spendEntries),
    spendTransfers: recs(r.spendTransfers),
    events: recs(r.events),
    bank: (() => {
      const b = isObj(r.bank) ? (r.bank as Partial<AppData['bank']>) : {};
      return { ...b, txns: recs(b.txns), rules: recs(b.rules), profiles: recs(b.profiles) } as AppData['bank'];
    })(),
    order: { bills: fixOrder(order.bills, bills.map((b) => b.id)), extras: fixOrder(order.extras, extras.map((x) => x.id)) },
    prefs,
    meta: { ...base.meta, ...(isObj(r.meta) ? r.meta : {}) },
  };
}
