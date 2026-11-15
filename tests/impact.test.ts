import { describe, expect, it } from 'vitest';
import { makeDefaultData } from '../src/data/defaults';
import { unassignedImpact, withItem } from '../src/state/impact';
import type { AppData } from '../src/engine/types';

const TODAY = '2026-11-15';

function data(): AppData {
  const d = makeDefaultData(TODAY);
  d.settings.pay = { ...d.settings.pay, frequency: 'semimonthly', semimonthlyDom1: 13, semimonthlyDom2: 29, paycheckCap: 2000 };
  d.settings.savings.monthlyGoal = 400;
  d.settings.cushion = 10;
  d.extras = [
    { id: 'groc', name: 'Groceries', amount: 200, rule: { type: 'perpay' } },
    { id: 'gas', name: 'Gas', amount: 80, rule: { type: 'perpay' } },
  ];
  d.order.extras = ['groc', 'gas'];
  d.bills = [{ id: 'rent', name: 'Rent', amount: 900, rule: { type: 'monthly_dom', dom: 1 } }];
  d.order.bills = ['rent'];
  return d;
}

describe('what a change does to Unassigned', () => {
  it('shows each pay period before and after, with no change when nothing differs', () => {
    const d = data();
    const same = unassignedImpact(d, d, TODAY);
    expect(same.changed).toBe(false);
    expect(same.rows).toHaveLength(4);
    expect(same.rows[0].before).toBe(same.rows[0].after);
  });

  it('takes more savings out of every paycheck', () => {
    const d = data();
    const after = { ...d, settings: { ...d.settings, savings: { ...d.settings.savings, monthlyGoal: 600 } } };
    const imp = unassignedImpact(d, after, TODAY, { skipSavings: true });
    expect(imp.changed).toBe(true);
    for (const r of imp.rows) expect(r.diff).toBe(-100);
  });

  it('counts a new bill against the paychecks that pay for it', () => {
    const d = data();
    const imp = unassignedImpact(d, withItem(d, 'bill', { id: 'phone', name: 'Phone', amount: 100, rule: { type: 'monthly_dom', dom: 20 } }), TODAY);
    expect(imp.rows.every((r) => r.diff < 0)).toBe(true);
    // Spread across a month's two paychecks.
    expect(imp.rows[1].diff).toBeCloseTo(-50, 2);
  });

  it('says how short a pay period would be and what would cover it', () => {
    const d = data();
    const before = unassignedImpact(d, d, TODAY).rows[1].before;
    const big = withItem(d, 'budget', { id: 'fun', name: 'Fun', amount: before + 30, rule: { type: 'perpay' } });
    const imp = unassignedImpact(d, big, TODAY, { skipBudgetId: 'fun' });
    expect(imp.shortBy).toBeCloseTo(30, 2);
    expect(imp.suggestions).toEqual([
      { label: 'Savings', amount: 60, per: 'month', covers: true },
      { label: 'Groceries', amount: 30, per: 'paycheck', covers: true },
      { label: 'Gas', amount: 30, per: 'paycheck', covers: true },
    ]);
  });

  it('adds extra income and budgets to the right lists', () => {
    const d = data();
    expect(withItem(d, 'income', { id: 'bonus', name: 'Bonus', amount: 300, rule: { type: 'one_time', anchor: '2026-11-20' } }).settings.otherIncomes).toHaveLength(1);
    const b = withItem(d, 'budget', { id: 'groc', name: 'Groceries', amount: 150, rule: { type: 'perpay' } });
    expect(b.extras.find((x) => x.id === 'groc')!.amount).toBe(150);
    expect(b.extras).toHaveLength(2);
    expect(d.extras.find((x) => x.id === 'groc')!.amount).toBe(200);
  });
});
