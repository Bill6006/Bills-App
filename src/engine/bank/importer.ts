/**
 * Bank statement import: decides what each transaction is (a purchase, a refund, or not spending such as a
 * transfer, your paycheck, a card payment or a bill already in your plan), guards against duplicates, and files
 * purchases into budgets when it's sure. Everything else waits in "To review".
 *
 * Duplicates are stopped four ways:
 *  - a transaction seen in an earlier import is skipped (bank id for QFX/OFX; date, amount and text for CSV,
 *    counting identical same-day purchases separately);
 *  - the same purchase from a different file type (CSV one time, QFX the next) is matched by store, amount and date;
 *  - a purchase you already logged by hand is linked to that log instead of being added again;
 *  - pending transactions are left out, so a hold and its final charge can't both count.
 *
 * A bill gets one charge per due date (billDues.ts). Any other charge at the same company is a purchase, or is asked about.
 */
import { DAY_MS, parseISOToMs, type IsoDate } from '../dates';
import { amountsOf } from '../amounts';
import { isPausedOn } from '../pause';
import { isVariable } from '../variableBills';
import { newId } from '../loans';
import { round2 } from '../money';
import { MISC_ID, type AppData, type BankTxn, type RecurringItem, type SpendEntry } from '../types';
import { amountRuleFor, type AmountHit } from './amountRules';
import { BillDues, changePrice, claimFiled, closeAmount, EXACT_DAYS, LINK_DAYS, NEAR_DAYS, plannedAmount } from './billDues';
import { buildModel, predict, type Model, type Prediction } from './learn';
import { billPhrase, describeMerchant, GENERAL_STORES, nameWords, plainWords, sameStore, type MerchantInfo, type MerchantKind } from './merchant';
import type { ParsedStatement, RawTxn } from './statement';

export type ItemAction = 'log' | 'review' | 'skip' | 'match';
export interface PlanItem {
  txn: BankTxn;
  action: ItemAction;
  /** Budget for 'log'. */
  extraId?: string;
  /** Your log for 'match'. */
  matchEntryId?: string;
  refund: boolean;
  prediction?: Prediction;
  /** The amount rule that covers this purchase, when one does (it files it unless something needs a look). */
  amountRule?: AmountHit;
  /** You changed this purchase in the preview. */
  overridden?: boolean;
}
export interface ImportPlan {
  items: PlanItem[];
  alreadyImported: number;
  pending: number;
  skippedRows: number;
  from?: IsoDate;
  to?: IsoDate;
  account?: string;
}

const fnv = (s: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36);
};
const dayDiff = (a: IsoDate, b: IsoDate) => Math.round((parseISOToMs(a) - parseISOToMs(b)) / DAY_MS);
const format = (id: string) => id.split(':')[0];

/** Stable ids, so importing the same transactions again is recognized. */
export function txnIds(txns: RawTxn[]): string[] {
  const seen = new Map<string, number>();
  return txns.map((t) => {
    if (t.fitid) return `ofx:${t.account || ''}:${t.fitid}`;
    const text = (t.source === 'pdf' ? `${t.account || ''}|${t.description}|${t.memo || ''}` : t.description).toLowerCase().replace(/\s+/g, ' ').trim();
    const base = `${t.source || 'csv'}|${t.date}|${t.flow.toFixed(2)}|${text}`;
    const k = seen.get(base) || 0;
    seen.set(base, k + 1);
    // CSV ids keep their original form so files imported before PDFs were supported are still recognized.
    return t.source === 'pdf' ? `pdf:${fnv(base)}:${k}` : `csv:${fnv(base.slice(4))}:${k}`;
  });
}

const STRUCTURAL: MerchantKind[] = ['transfer', 'cardPayment', 'payroll', 'interest'];

/** Store, key and kind for a transaction: its text, the second line when the first names no store, and what the
 *  statement's transaction type says (a transfer is a transfer whatever its text). */
export function merchantOf(t: RawTxn): MerchantInfo {
  let m = describeMerchant(t.memo && /^(pos|debit|purchase|card)\b/i.test(t.description) ? `${t.description} ${t.memo}` : t.description);
  if (t.memo && !m.key && !m.kind) {
    const alt = describeMerchant(t.memo);
    if (alt.key || alt.kind) m = alt;
  }
  const hint = t.kindHint;
  if (!hint || hint === m.kind) return m;
  if (STRUCTURAL.includes(hint)) return { ...m, kind: hint, key: m.known ? m.key : hint };
  if (hint === 'fee') return m.kind === 'atm' ? { name: 'ATM fee', key: 'atmfee', kind: 'fee', known: false } : { ...m, kind: 'fee' };
  if (hint === 'atm' && !m.kind) return { name: 'ATM withdrawal', key: 'atm', kind: 'atm', known: false };
  return m;
}

interface BillRef { id: string; key: string; known: boolean; name: string; amount: number; debt: boolean; words: string[]; strict: boolean }
interface Ctx { data: AppData; model: Model; today: IsoDate; bills: BillRef[]; usedEntries: Set<string>; internal: Set<string>; dues: BillDues; exact: Map<string, { id: string; name: string }> }

/**
 * Money that leaves one of your accounts and arrives in another in the same file (the same amount, within three
 * days): a move between your own accounts, whatever the bank calls it. Only lines that aren't purchases at a store
 * can pair, so a purchase and an unrelated refund of the same amount never cancel out. Returns both sides' indexes.
 */
export function internalPairs(txns: RawTxn[]): Set<number> {
  const out = new Set<number>();
  if (new Set(txns.map((t) => t.account).filter(Boolean)).size < 2) return out;
  const info = txns.map((t) => merchantOf(t));
  const moves = (i: number) => info[i].kind === 'transfer' || info[i].kind === 'cardPayment';
  const can = (i: number) => !!txns[i].account && !txns[i].pending && (moves(i) || (!info[i].known && !info[i].kind));
  const outs = txns.map((_, i) => i).filter((i) => txns[i].flow < 0 && can(i));
  // Lines the bank already calls a transfer pair first.
  outs.sort((a, b) => Number(!moves(a)) - Number(!moves(b)) || txns[a].date.localeCompare(txns[b].date));
  for (const i of outs) {
    let best = -1, bestScore = Infinity;
    for (let j = 0; j < txns.length; j++) {
      const u = txns[j];
      if (out.has(j) || u.flow <= 0 || u.account === txns[i].account || !can(j) || Math.abs(u.flow + txns[i].flow) > 0.005) continue;
      const dd = Math.abs(dayDiff(u.date, txns[i].date));
      if (dd > 3) continue;
      const score = dd + (moves(j) ? 0 : 10);
      if (score < bestScore) { best = j; bestScore = score; }
    }
    if (best >= 0) { out.add(i); out.add(best); }
  }
  return out;
}

/** The words of a transaction's text, padded with spaces so whole words can be looked up. */
const textOf = (m: MerchantInfo, t: { description: string; memo?: string }) => ` ${m.key} ${plainWords(t.description)} ${plainWords(t.memo || '')} `.replace(/\s+/g, ' ');
/** Bills like electric vary, but not tenfold. */
const nearAmount = (amt: number, base: number) => !(base > 0) || (amt >= base * 0.5 && amt <= base * 2);

interface BillHit {
  sure?: { id: string; name: string };
  guess?: { id: string; name: string; amount: number };
  /** The guessed bill's payment around this date is already accounted for, so this is likely a purchase. */
  covered?: boolean;
}

/** The bill's name is in the text. A bill named after a store where you also shop ("Google Play Pass", "Amazon Prime")
 *  needs its whole name in the text. */
const namedIn = (b: BillRef, words: string, m: MerchantInfo) => (b.key.length >= 4 || b.known)
  && (b.strict ? b.words.length > 0 && b.words.every((w) => words.includes(` ${w} `)) : sameStore(b.key, m.key) || words.includes(` ${b.key} `));

/** Your bills this text could be, with the amount to compare: remembered bank text first (closest amount first), then names. */
function billsInText(ctx: Ctx, words: string, m: MerchantInfo, amt: number) {
  const out: Array<{ b: RecurringItem; usual: number[]; linked: boolean }> = [];
  for (const l of (ctx.data.bank.billLinks || []).slice().sort((a, b) => Math.abs(a.amount - amt) - Math.abs(b.amount - amt))) {
    const b = l.text && words.includes(` ${l.text} `) ? ctx.data.bills.find((x) => x.id === l.billId) : undefined;
    if (b) out.push({ b, usual: [l.amount, ...amountsOf(b)], linked: true });
  }
  for (const r of ctx.bills) {
    const b = !r.debt && namedIn(r, words, m) ? ctx.data.bills.find((x) => x.id === r.id) : undefined;
    if (b) out.push({ b, usual: amountsOf(b), linked: false });
  }
  return out;
}

/** The bill this charge pays to the cent (its name or remembered text, and the planned or remembered amount). */
function exactBill(ctx: Ctx, t: RawTxn, m: MerchantInfo): { id: string; name: string } | undefined {
  const amt = round2(-t.flow);
  const hit = billsInText(ctx, textOf(m, t), m, amt).find((x) => x.usual.some((u) => u > 0 && Math.abs(u - amt) < 0.005) && !isPausedOn(x.b, t.date));
  if (!hit) return undefined;
  const at = amountsOf(hit.b).findIndex((a) => Math.abs(a - amt) < 0.005);
  return ctx.dues.take(hit.b.id, t.date, EXACT_DAYS, at >= 0 ? amt : undefined)
    // An earlier price charged once more still pays the due date it's near.
    ?? (at > 0 ? ctx.dues.take(hit.b.id, t.date, EXACT_DAYS) : undefined) ?? { id: hit.b.id, name: hit.b.name };
}

/** One of your bills (or loans): sure when it pays a due date, or a guess when the name fits but something is off. */
function billMatch(ctx: Ctx, id: string, t: RawTxn, m: MerchantInfo): BillHit {
  const exact = ctx.exact.get(id);
  if (exact) return { sure: exact };
  const words = textOf(m, t);
  const amt = round2(-t.flow);
  const out: BillHit = {};
  for (const { b, usual, linked } of billsInText(ctx, words, m, amt)) {
    const days = linked ? LINK_DAYS : NEAR_DAYS;
    const paid = usual.some((u) => closeAmount(amt, u, isVariable(b))) ? ctx.dues.take(b.id, t.date, days) : undefined;
    if (paid) return { sure: paid };
    if (!out.guess) { out.guess = { id: b.id, name: b.name, amount: plannedAmount(ctx.data, b, t.date) }; out.covered = ctx.dues.covered(b.id, t.date, days); }
  }
  const loan = ctx.bills.find((r) => r.debt && namedIn(r, words, m) && nearAmount(amt, r.amount));
  if (loan) return { sure: { id: loan.id, name: loan.name } };
  // The same amount within a few days of a bill's date.
  const same = ctx.dues.takeAmount(amt, t.date, 4);
  return same ? { sure: same } : out;
}

/**
 * A log you entered yourself for this same purchase.
 *  - sure (linked without asking): the exact amount, the same store or a note naming none, within a few days;
 *  - maybe (you're asked): within a few days, the exact amount at another store or the same store at a close
 *    amount (a tip); or the exact amount at the same store logged up to two weeks away from the bank's date
 *    (a purchase logged days later, dated the day it was logged).
 */
function findManualLog(ctx: Ctx, t: RawTxn, m: MerchantInfo, refund: boolean): { sure?: SpendEntry; maybe?: SpendEntry } {
  const amt = round2(Math.abs(t.flow));
  let sure: SpendEntry | undefined, maybe: SpendEntry | undefined, late: SpendEntry | undefined;
  let bestSure = 99, bestMaybe = 99, bestLate = 99;
  for (const e of ctx.data.spendEntries) {
    if (e.bankTxnId || ctx.usedEntries.has(e.id) || (e.amount < 0) !== refund) continue;
    const dd = dayDiff(t.date, e.date);
    const ad = Math.abs(dd);
    if (ad > 14) continue;
    const near = dd >= -2 && dd <= 5; // the bank usually posts on or after the day you logged it
    const noteStore = describeMerchant(e.note || '');
    // A note without a store name ("gas") fits any store; "gas station food" fits any gas station.
    const storeOk = !noteStore.key || sameStore(noteStore.key, m.key) || (noteStore.kind === 'gas' && m.kind === 'gas');
    const exact = Math.abs(Math.abs(e.amount) - amt) < 0.005;
    if (near && exact && storeOk) { if (ad < bestSure) { sure = e; bestSure = ad; } }
    else if (near && (exact || (sameStore(noteStore.key, m.key) && Math.abs(Math.abs(e.amount) - amt) <= amt * 0.25))) { if (ad < bestMaybe) { maybe = e; bestMaybe = ad; } }
    else if (exact && storeOk && ad < bestLate) { late = e; bestLate = ad; }
  }
  return { sure, maybe: maybe ?? late };
}

function baseTxn(id: string, t: RawTxn, m: MerchantInfo): BankTxn {
  return {
    id, date: t.date, amount: round2(t.flow),
    // A PDF's second line is the bank's own text for the store (the first is its tidied name).
    description: t.memo && (t.source === 'pdf' || /^(pos|debit|purchase|card)\b/i.test(t.description)) ? (t.source === 'pdf' ? t.memo : `${t.description} ${t.memo}`) : t.description,
    merchant: m.name || t.description.slice(0, 40), merchantKey: m.key, ...(m.kind ? { kind: m.kind } : {}), bankCategory: t.bankCategory, account: t.account,
    status: 'review', how: '', entryIds: [], importedAt: '',
  };
}

function classify(ctx: Ctx, id: string, t: RawTxn): PlanItem {
  const m = merchantOf(t);
  const txn = baseTxn(id, t, m);
  const skip = (how: string): PlanItem => ({ txn: { ...txn, status: 'skipped', how }, action: 'skip', refund: false });
  const rule = m.key ? ctx.data.bank.rules.find((r) => sameStore(r.key, m.key)) : undefined;
  if (rule?.action === 'skip') return skip('rule');
  const moneyIn = t.flow > 0;

  if (m.kind === 'transfer') return skip('transfer');
  if (m.kind === 'cardPayment') return skip('card payment');
  // It arrives in (or comes from) another of your accounts in this same file.
  const internal = ctx.internal.has(id);
  if (moneyIn) {
    const s = ctx.data.settings;
    if (m.kind === 'payroll') return skip('paycheck');
    if (internal) return skip('transfer');
    if ([s.pay, s.pay2].some((p) => p && amountsOf({ amount: p.paycheckCap, was: p.was }).some((cap) => cap > 0 && Math.abs(cap - t.flow) < 1))) return skip('paycheck');
    if (m.kind === 'interest' || m.kind === 'p2p' || !m.key || !ctx.model.byKey.has(m.key)) return skip('money in');
  }
  let billGuess: BillHit['guess'];
  // It names one of your bills, so it's asked about. Your own rule for the store only decides once that bill is paid.
  let ruleAsks = false;
  if (!moneyIn) {
    const bill = billMatch(ctx, id, t, m);
    if (bill.sure) return { ...skip('bill'), txn: { ...txn, status: 'skipped', how: `bill:${bill.sure.name}`, billId: bill.sure.id, billOk: true } };
    if (internal) return skip('transfer');
    billGuess = bill.guess;
    ruleAsks = !!bill.guess && !bill.covered;
  }

  const refund = moneyIn;
  const { sure, maybe } = findManualLog(ctx, t, m, refund);
  if (sure) {
    ctx.usedEntries.add(sure.id);
    return { txn: { ...txn, status: 'logged', how: 'matched' }, action: 'match', matchEntryId: sure.id, refund };
  }
  const prediction = predict(ctx.model, m, Math.abs(t.flow), t.bankCategory);
  // An amount rule you set comes before what the app learned about the store (and its "always" setting); it's the
  // first suggestion even when the purchase still needs a look.
  const hit = amountRuleFor(ctx.data.bank.amountRules, m, t.flow, (id) => ctx.model.budgets.has(id)) ?? undefined;
  const learned = prediction.suggestions.map((s) => ({ extraId: s.extraId, p: round2(s.p) }));
  const suggest = hit ? [{ extraId: hit.extraId, p: 1 }, ...learned.filter((s) => s.extraId !== hit.extraId)].slice(0, 3) : learned;
  const filed = { ...txn, suggest, maybeSameAs: maybe?.id };
  const withSuggest = { ...filed, ...(billGuess ? { billGuess } : {}) };
  if (hit && rule?.action !== 'ask' && !maybe && !ruleAsks) {
    return { txn: { ...filed, status: 'logged', how: 'amount' }, action: 'log', extraId: hit.extraId, refund, prediction, amountRule: hit };
  }
  if (hit) return { txn: withSuggest, action: 'review', refund, prediction, amountRule: hit };
  if (rule?.action === 'budget' && rule.extraId && ctx.model.budgets.has(rule.extraId) && !maybe && !ruleAsks) {
    return { txn: { ...filed, status: 'logged', how: 'rule' }, action: 'log', extraId: rule.extraId, refund, prediction };
  }
  const mustAsk = rule?.action === 'ask' || m.kind === 'p2p' || m.kind === 'fee' || !!maybe || !!billGuess;
  if (!mustAsk && prediction.auto) {
    return { txn: { ...filed, status: 'logged', how: 'auto' }, action: 'log', extraId: prediction.suggestions[0].extraId, refund, prediction };
  }
  return { txn: withSuggest, action: 'review', refund, prediction };
}

/** What an import would do, without changing anything. */
export function planImport(data: AppData, parsed: ParsedStatement, today: IsoDate, opts: { includePending?: boolean } = {}): ImportPlan {
  const model = buildModel(data, today);
  const bills = [
    ...data.bills.map((b) => ({ id: b.id, name: b.name, amount: Number(b.amount) || 0, debt: false })),
    ...data.debts.map((x) => ({ id: x.id, name: x.name, amount: round2(Number(x.minPayment || 0) + Number(x.extraPayment || 0)), debt: true })),
  ].map((b) => {
    const info = describeMerchant(b.name);
    return { ...b, key: info.key, known: info.known, words: nameWords(b.name), strict: GENERAL_STORES.has(info.key) || model.byKey.has(info.key) };
  }).filter((b) => b.key);
  const ids = txnIds(parsed.txns);
  const internal = new Set([...internalPairs(parsed.txns)].map((i) => ids[i]));
  const days = [...parsed.txns.map((t) => t.date), ...data.bank.txns.filter((t) => t.how.startsWith('bill:')).map((t) => t.date)].sort();
  const dues = new BillDues(data, days[0] ?? today, days[days.length - 1] ?? today);
  claimFiled(data, dues);
  const ctx: Ctx = { data, model, today, bills, usedEntries: new Set(), internal, dues, exact: new Map() };
  const known = new Set(data.bank.txns.map((t) => t.id));
  const items: PlanItem[] = [];
  let alreadyImported = 0, pending = 0;
  const fresh: Array<{ t: RawTxn; id: string }> = [];
  parsed.txns.forEach((t, i) => {
    if (t.pending && !opts.includePending) { pending++; return; }
    const id = ids[i];
    if (known.has(id)) { alreadyImported++; return; }
    // Same transaction from the other file type (CSV vs QFX/OFX).
    const key = merchantOf(t).key;
    const crossFormat = data.bank.txns.some((o) => format(o.id) !== format(id) && Math.abs(o.amount - t.flow) < 0.005 && Math.abs(dayDiff(o.date, t.date)) <= 3 && (!key || !o.merchantKey || sameStore(o.merchantKey, key)));
    if (crossFormat) { alreadyImported++; return; }
    fresh.push({ t, id });
  });
  // Charges for a bill's exact amount pay their due dates first, whatever order the file is in.
  for (const { t, id } of [...fresh].sort((a, b) => a.t.date.localeCompare(b.t.date))) {
    const m = merchantOf(t);
    if (t.flow >= 0 || m.kind === 'transfer' || m.kind === 'cardPayment' || (m.key && data.bank.rules.some((r) => r.action === 'skip' && sameStore(r.key, m.key)))) continue;
    const bill = exactBill(ctx, t, m);
    if (bill) ctx.exact.set(id, bill);
  }
  for (const { t, id } of fresh) items.push(classify(ctx, id, t));
  const dates = items.map((x) => x.txn.date).sort();
  return { items, alreadyImported, pending, skippedRows: parsed.skippedRows, from: dates[0], to: dates[dates.length - 1], account: parsed.account };
}

/**
 * Your pick for one purchase in an import's preview: file it in this budget, or ('review') look at it after
 * importing. Only that purchase changes; your amount rules and store settings stay as they are.
 */
export function overridePlanItem(plan: ImportPlan, txnId: string, choice: string): ImportPlan {
  return {
    ...plan,
    items: plan.items.map((i) => {
      if (i.txn.id !== txnId || (i.action !== 'log' && i.action !== 'review')) return i;
      if (choice === 'review') return { ...i, action: 'review', extraId: undefined, overridden: true, txn: { ...i.txn, status: 'review', how: '' } };
      return { ...i, action: 'log', extraId: choice, overridden: true, txn: { ...i.txn, status: 'logged', how: 'you' } };
    }),
  };
}

function budgetName(d: AppData, id: string) {
  return id === MISC_ID ? 'Misc' : d.extras.find((x) => x.id === id)?.name || 'Budget';
}

function makeEntry(d: AppData, t: BankTxn, extraId: string, amount: number, refund: boolean, nowIso: string, note?: string): SpendEntry {
  const a = round2(Math.abs(amount));
  return {
    id: newId('xs'), extraId, extraName: budgetName(d, extraId), amount: refund ? -a : a, entryType: refund ? 'refund' : 'spend',
    date: t.date, note: note ?? t.merchant, createdAt: nowIso, merchant: t.merchant, merchantKey: t.merchantKey, bankTxnId: t.id,
  };
}

export interface ImportCounts { logged: number; matched: number; review: number; skipped: number }

/** Saves an import plan into the data (use inside update()). */
export function applyImport(d: AppData, plan: ImportPlan, nowIso: string): ImportCounts {
  const counts: ImportCounts = { logged: 0, matched: 0, review: 0, skipped: 0 };
  for (const item of plan.items) {
    const t: BankTxn = { ...item.txn, importedAt: nowIso, entryIds: [] };
    if (item.action === 'log' && item.extraId) {
      const e = makeEntry(d, t, item.extraId, t.amount, item.refund, nowIso);
      d.spendEntries.push(e);
      t.entryIds = [e.id];
      counts.logged++;
    } else if (item.action === 'match' && item.matchEntryId) {
      const e = d.spendEntries.find((x) => x.id === item.matchEntryId);
      if (e) {
        e.bankTxnId = t.id;
        if (!e.merchantKey) { e.merchantKey = t.merchantKey; e.merchant = t.merchant; }
        t.entryIds = [e.id];
        counts.matched++;
      } else { t.status = 'review'; counts.review++; }
    } else if (item.action === 'skip') counts.skipped++;
    else counts.review++;
    d.bank.txns.push(t);
  }
  d.bank.lastImportAt = nowIso;
  if (plan.to && (!d.bank.lastTxnDate || plan.to > d.bank.lastTxnDate)) d.bank.lastTxnDate = plan.to;
  return counts;
}

// ---------- resolving "To review" ----------

const txnOf = (d: AppData, id: string) => d.bank.txns.find((t) => t.id === id);

/** Undo what a transaction put in your logs: delete logs it created, unlink a log of yours it matched. */
function clearEntries(d: AppData, t: BankTxn) {
  const ids = new Set(t.entryIds);
  if (t.how === 'matched') {
    for (const e of d.spendEntries) if (ids.has(e.id) && e.bankTxnId === t.id) delete e.bankTxnId;
  } else {
    d.spendEntries = d.spendEntries.filter((e) => !(ids.has(e.id) && e.bankTxnId === t.id));
  }
  t.entryIds = [];
}

/** File a transaction in one budget, or split it across several (amounts add up to the transaction). */
export function fileTxn(d: AppData, txnId: string, parts: Array<{ extraId: string; amount: number }>, nowIso: string): boolean {
  const t = txnOf(d, txnId);
  if (!t || !parts.length) return false;
  const total = round2(Math.abs(t.amount));
  const sum = round2(parts.reduce((s, p) => s + Math.abs(p.amount), 0));
  if (Math.abs(sum - total) > 0.005) return false;
  clearEntries(d, t);
  const refund = t.amount > 0;
  const split = parts.length > 1;
  for (const p of parts) {
    if (!(Math.abs(p.amount) > 0)) continue;
    const e = makeEntry(d, t, p.extraId, p.amount, refund, nowIso, split ? `${t.merchant} (split)` : undefined);
    d.spendEntries.push(e);
    t.entryIds.push(e.id);
  }
  t.status = 'logged';
  t.how = 'you';
  delete t.maybeSameAs;
  return true;
}

/** Not spending (or not this budget's business). With always, the store is skipped from now on. */
export function skipTxn(d: AppData, txnId: string, always = false) {
  const t = txnOf(d, txnId);
  if (!t) return;
  clearEntries(d, t);
  t.status = 'skipped';
  t.how = 'you';
  delete t.maybeSameAs;
  if (always && t.merchantKey) {
    d.bank.rules = d.bank.rules.filter((r) => r.key !== t.merchantKey);
    d.bank.rules.push({ key: t.merchantKey, name: t.merchant, action: 'skip' });
  }
}

/**
 * It's one of your bills, not spending. Pass a new bill to add it to your bills as well. Options:
 *  - updateAmount: the bill costs this much from this charge on (earlier payments keep their amount);
 *  - extraTo: a one-time extra; the plan's amount is the bill and what's above it is spending in this budget.
 * The bank's text is remembered for the bill, so the next charge like it is recognized on its own.
 */
export function markAsBill(d: AppData, txnId: string, bill: string | RecurringItem, opts: { updateAmount?: boolean; extraTo?: string } = {}, nowIso = ''): boolean {
  const t = txnOf(d, txnId);
  if (!t) return false;
  let b: RecurringItem | undefined;
  if (typeof bill === 'string') b = d.bills.find((x) => x.id === bill);
  else if (!d.bills.some((x) => x.id === bill.id)) {
    b = { ...bill };
    d.bills.push(b);
    d.order.bills = [...d.order.bills.filter((id) => id !== b!.id), b.id];
  } else b = d.bills.find((x) => x.id === bill.id);
  if (!b) return false;
  const amount = round2(Math.abs(t.amount));
  const planned = plannedAmount(d, b, t.date);
  if (opts.updateAmount) changePrice(d, b, amount, t.date, nowIso.slice(0, 10) || undefined);
  clearEntries(d, t);
  t.how = `bill:${b.name}`;
  t.billId = b.id;
  t.billOk = true;
  delete t.maybeSameAs;
  delete t.billGuess;
  const extra = opts.extraTo && !opts.updateAmount ? round2(amount - planned) : 0;
  if (extra > 0) {
    const note = t.merchant.toLowerCase() === b.name.toLowerCase() ? `${t.merchant}: extra over the bill` : `${t.merchant}: extra over the ${b.name} bill`;
    const e = makeEntry(d, t, opts.extraTo!, extra, false, nowIso, note);
    d.spendEntries.push(e);
    t.entryIds = [e.id];
    t.status = 'logged';
  } else t.status = 'skipped';
  // Remember the usual amount after a one-time extra, so a charge that size again is asked about.
  const text = billPhrase(t.description);
  const remember = extra > 0 ? planned : amount;
  if (text) d.bank.billLinks = [...(d.bank.billLinks || []).filter((l) => !(l.text === text && l.billId === b!.id)), { billId: b.id, text, amount: remember }];
  return true;
}

/** The bill whose remembered bank text is in this transaction (so a second charge like one you just marked is spotted). */
export function linkedBill(d: AppData, t: BankTxn): RecurringItem | undefined {
  const words = textOf(describeMerchant(t.merchant), t);
  const amt = Math.abs(t.amount);
  const links = (d.bank.billLinks || []).filter((x) => x.text && words.includes(` ${x.text} `) && d.bills.some((b) => b.id === x.billId));
  // Of several bills with this bank text, the one charged closest to this amount.
  const l = links.sort((a, b) => Math.abs(a.amount - amt) - Math.abs(b.amount - amt))[0];
  return l ? d.bills.find((b) => b.id === l.billId) : undefined;
}

/** One of your bills named in a transaction's text, by the same rules the import uses (for items already in To review). */
export function namedBill(d: AppData, t: BankTxn): RecurringItem | undefined {
  const words = textOf(describeMerchant(t.merchant), t);
  return d.bills.find((b) => {
    const info = describeMerchant(b.name);
    if (!info.key || (info.key.length < 4 && !info.known)) return false;
    if (!GENERAL_STORES.has(info.key)) return sameStore(info.key, t.merchantKey) || words.includes(` ${info.key} `);
    const w = nameWords(b.name);
    return w.length > 0 && w.every((x) => words.includes(` ${x} `));
  });
}

/** Your bills with the likeliest first: the one it guessed, a name in the bank text, the same amount, a nearby due day. */
export function billChoices(d: AppData, t: BankTxn): Array<{ bill: RecurringItem; likely: boolean }> {
  const words = textOf(describeMerchant(t.merchant), t);
  const amt = Math.abs(t.amount), day = Number(t.date.slice(8, 10));
  const order = new Map(d.order.bills.map((id, i) => [id, i]));
  const score = (b: RecurringItem) => {
    const info = describeMerchant(b.name);
    let s = 0;
    if (t.billGuess?.id === b.id) s += 8;
    if ((d.bank.billLinks || []).some((l) => l.billId === b.id && words.includes(` ${l.text} `))) s += 6;
    if (info.key && (sameStore(info.key, t.merchantKey) || (info.key.length >= 4 && words.includes(` ${info.key} `)))) s += 4;
    if (amountsOf(b).some((a) => a > 0 && Math.abs(a - amt) <= Math.max(0.5, amt * 0.02))) s += 2;
    if (b.rule.type === 'monthly_dom' && Math.abs(Number(b.rule.dom || 0) - day) <= 3) s += 1;
    return s;
  };
  return d.bills.map((bill) => ({ bill, s: score(bill) }))
    .sort((a, b) => b.s - a.s || (order.get(a.bill.id) ?? 999) - (order.get(b.bill.id) ?? 999))
    .map(({ bill, s }) => ({ bill, likely: s >= 3 }));
}

/** It's the same purchase as a log you already have: link them instead of adding another. */
export function linkTxn(d: AppData, txnId: string, entryId: string) {
  const t = txnOf(d, txnId);
  const e = d.spendEntries.find((x) => x.id === entryId);
  if (!t || !e) return;
  clearEntries(d, t);
  e.bankTxnId = t.id;
  if (!e.merchantKey) { e.merchantKey = t.merchantKey; e.merchant = t.merchant; }
  t.entryIds = [e.id];
  t.status = 'logged';
  t.how = 'matched';
  delete t.maybeSameAs;
}

/** Put a skipped transaction back in "To review". */
export function reviewAgain(d: AppData, txnId: string) {
  const t = txnOf(d, txnId);
  if (!t) return;
  clearEntries(d, t);
  t.status = 'review';
  t.how = '';
  delete t.billId;
  delete t.billOk;
}

/** A store rule you set on the Bank import page ('learn' removes it). */
export function setRule(d: AppData, key: string, name: string, action: 'budget' | 'ask' | 'skip' | 'learn', extraId?: string) {
  d.bank.rules = d.bank.rules.filter((r) => r.key !== key);
  if (action !== 'learn') d.bank.rules.push({ key, name, action, ...(action === 'budget' && extraId ? { extraId } : {}) });
}

export const reviewTxns = (d: AppData) => d.bank.txns.filter((t) => t.status === 'review').sort((a, b) => b.date.localeCompare(a.date));

/** Takes back one whole import: its transactions and the logs it created (your own matched logs stay). */
export function removeImport(d: AppData, importedAt: string): number {
  const batch = d.bank.txns.filter((t) => t.importedAt === importedAt);
  for (const t of batch) clearEntries(d, t);
  d.bank.txns = d.bank.txns.filter((t) => t.importedAt !== importedAt);
  d.bank.lastImportAt = d.bank.txns.map((t) => t.importedAt).sort().pop();
  d.bank.lastTxnDate = d.bank.txns.map((t) => t.date).sort().pop();
  return batch.length;
}
