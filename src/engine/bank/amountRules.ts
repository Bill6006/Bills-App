/**
 * Amount rules: "at gas stations, under $20 is Fast Food, $20 or more is Gas". They come before what the app has
 * learned about a store, and a rule for one store comes before a rule for its kind of store. They're only used when
 * a statement is imported (and to suggest a budget for purchases waiting in To review); nothing already filed moves.
 */
import { fmtMoney, round2 } from '../money';
import type { AmountRule, AmountRuleKind, BankData } from '../types';
import { sameStore, type MerchantKind } from './merchant';

export const AMOUNT_RULE_KINDS: Array<{ kind: AmountRuleKind; name: string; any: string }> = [
  { kind: 'gas', name: 'Gas stations', any: 'Any gas station' },
  { kind: 'restaurant', name: 'Restaurants', any: 'Any restaurant' },
  { kind: 'grocery', name: 'Grocery stores', any: 'Any grocery store' },
  { kind: 'atm', name: 'ATM withdrawals', any: 'Any ATM withdrawal' },
];
const KINDS = new Set<string>(AMOUNT_RULE_KINDS.map((k) => k.kind));

export interface AmountHit { rule: AmountRule; extraId: string; side: 'under' | 'over' }

/** Saved rules that make sense: a store or a kind, an amount above zero and at least one budget. */
export function validAmountRules(list: AmountRule[] | undefined): AmountRule[] {
  return (Array.isArray(list) ? list : []).filter((r) => r && typeof r.id === 'string'
    && ((typeof r.key === 'string' && r.key) || (typeof r.kind === 'string' && KINDS.has(r.kind)))
    && Number.isFinite(Number(r.threshold)) && Number(r.threshold) > 0 && (!!r.under || !!r.over));
}

/**
 * The rule that files a purchase of `amount` at this store, if any: this store's rule first, then its kind's. A side
 * with no budget (or a budget that's gone) falls through, to the kind's rule and then to the usual learning.
 */
export function amountRuleFor(rules: AmountRule[] | undefined, m: { key: string; kind?: MerchantKind }, amount: number, budgetExists: (id: string) => boolean): AmountHit | null {
  const list = validAmountRules(rules);
  const forStore = m.key ? list.find((r) => r.key && sameStore(r.key, m.key)) : undefined;
  const forKind = m.kind ? list.find((r) => !r.key && r.kind === m.kind) : undefined;
  const a = round2(Math.abs(amount));
  for (const rule of [forStore, forKind]) {
    if (!rule) continue;
    const side = a < round2(Number(rule.threshold)) ? 'under' : 'over';
    const extraId = rule[side];
    if (extraId && budgetExists(extraId)) return { rule, extraId, side };
  }
  return null;
}

/** "under $20.00" or "$20.00 or more". */
export const sideText = (rule: Pick<AmountRule, 'threshold'>, side: 'under' | 'over') =>
  side === 'under' ? `under ${fmtMoney(rule.threshold)}` : `${fmtMoney(rule.threshold)} or more`;

/** Add a rule or replace the one with its id; one rule per store or kind, so another for the same one is replaced. */
export function saveAmountRule(bank: BankData, rule: AmountRule) {
  const same = (r: AmountRule) => r.id === rule.id || (rule.key ? !!r.key && sameStore(r.key, rule.key) : !r.key && r.kind === rule.kind);
  const clean: AmountRule = { id: rule.id, name: rule.name, threshold: round2(rule.threshold), ...(rule.key ? { key: rule.key } : { kind: rule.kind }), ...(rule.under ? { under: rule.under } : {}), ...(rule.over ? { over: rule.over } : {}) };
  bank.amountRules = [...(bank.amountRules || []).filter((r) => !same(r)), clean];
}

export function removeAmountRule(bank: BankData, id: string) {
  bank.amountRules = (bank.amountRules || []).filter((r) => r.id !== id);
}
