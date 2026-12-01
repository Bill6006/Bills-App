/** Plain-language reason a bank transaction was left out of your spending. */
export const skipReason = (how: string): string => {
  if (how.startsWith('bill:')) return `Your ${how.slice(5)} bill`;
  return ({ transfer: 'Transfer', paycheck: 'Paycheck', 'card payment': 'Card payment', 'money in': 'Money in', rule: 'You skip this store', you: 'You said not spending' } as Record<string, string>)[how] || 'Not spending';
};

/** Groups of money that isn't spending, in the order they're shown. */
export const SKIP_GROUPS = [
  { key: 'transfer', title: 'Transfers between your accounts', one: 'transfer', many: 'transfers' },
  { key: 'card', title: 'Credit card payments', one: 'card payment', many: 'card payments' },
  { key: 'bill', title: 'Bills already in your plan', one: 'planned bill', many: 'planned bills' },
  { key: 'paycheck', title: 'Paychecks', one: 'paycheck', many: 'paychecks' },
  { key: 'moneyIn', title: 'Other money in', one: 'other deposit', many: 'other deposits' },
  { key: 'store', title: 'Stores you skip', one: 'from a store you skip', many: 'from stores you skip' },
  { key: 'you', title: 'You said not spending', one: 'marked not spending', many: 'marked not spending' },
] as const;
export type SkipGroupKey = (typeof SKIP_GROUPS)[number]['key'];

export function skipGroup(how: string): SkipGroupKey {
  if (how.startsWith('bill:')) return 'bill';
  return ({ transfer: 'transfer', 'card payment': 'card', paycheck: 'paycheck', 'money in': 'moneyIn', rule: 'store', you: 'you' } as Record<string, SkipGroupKey>)[how] ?? 'you';
}

/** Skipped transactions sorted into their groups, empty groups left out. */
export function groupSkipped<T>(items: T[], how: (t: T) => string): Array<{ group: (typeof SKIP_GROUPS)[number]; items: T[] }> {
  return SKIP_GROUPS.map((group) => ({ group, items: items.filter((t) => skipGroup(how(t)) === group.key) })).filter((g) => g.items.length > 0);
}

/** "6 transfers · 1 card payment · 9 planned bills". */
export function skipSummary<T>(items: T[], how: (t: T) => string): string {
  return groupSkipped(items, how).map(({ group, items: list }) => `${list.length} ${list.length === 1 ? group.one : group.many}`).join(' · ');
}
