import { describe, expect, it } from 'vitest';
import { makeDefaultData } from '../src/data/defaults';
import { upgradeData } from '../src/data/upgrade';
import { PlanEngine } from '../src/engine/plan';
import { ALL_FIXES, type AppData } from '../src/engine/types';
import { unassignedImpact } from '../src/state/impact';

const TODAY = '2026-11-15';

/** Plain copy of plan output (Maps become arrays) with the payment-method label taken off the bills it carries. */
const plain = (v: unknown): unknown => {
  if (v instanceof Map) return [...v.entries()].map(plain);
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'payMethod').map(([k, x]) => [k, plain(x)]));
  return v;
};

function data(): AppData {
  const d = makeDefaultData(TODAY);
  d.settings.pay = { ...d.settings.pay, frequency: 'semimonthly', semimonthlyDom1: 13, semimonthlyDom2: 29, paycheckCap: 2000 };
  d.settings.cushion = 10;
  d.bills = [
    { id: 'rent', name: 'Rent', amount: 900, rule: { type: 'monthly_dom', dom: 1 } },
    { id: 'power', name: 'Power', amount: 120, rule: { type: 'monthly_dom', dom: 20 } },
    { id: 'phone', name: 'Phone', amount: 60, rule: { type: 'monthly_dom', dom: 5 } },
  ];
  d.order.bills = ['rent', 'power', 'phone'];
  return d;
}

describe("a bill's payment method", () => {
  it('is kept when saved data loads, and bills without one stay unclassified', () => {
    const d = data();
    d.bills[0].payMethod = 'manual';
    d.bills[1].payMethod = 'autopay';
    const back = upgradeData(JSON.parse(JSON.stringify(d)), TODAY);
    expect(back.bills.map((b) => b.payMethod)).toEqual(['manual', 'autopay', undefined]);
    expect('payMethod' in back.bills[2]).toBe(false);
  });

  it('drops a value the app does not know', () => {
    const raw = JSON.parse(JSON.stringify(data()));
    raw.bills[0].payMethod = 'card';
    const back = upgradeData(raw, TODAY);
    expect('payMethod' in back.bills[0]).toBe(false);
    expect(back.bills[0]).toMatchObject({ id: 'rent', name: 'Rent', amount: 900 });
  });

  it('is a label only: the plan and Unassigned are the same either way', () => {
    const before = data();
    const after = data();
    after.bills[0].payMethod = 'manual';
    after.bills[1].payMethod = 'autopay';
    after.bills[2].payMethod = 'autopay';
    const a = new PlanEngine(before, { today: TODAY, fixes: ALL_FIXES });
    const b = new PlanEngine(after, { today: TODAY, fixes: ALL_FIXES });
    for (const mk of ['2026-11', '2026-12', '2027-01']) expect(plain(b.core(mk))).toEqual(plain(a.core(mk)));
    expect(unassignedImpact(before, after, TODAY).changed).toBe(false);
  });
});
