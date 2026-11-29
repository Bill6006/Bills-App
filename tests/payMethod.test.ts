import { describe, expect, it } from 'vitest';
import { makeDefaultData } from '../src/data/defaults';
import { upgradeData } from '../src/data/upgrade';
import { makeBackupText, parseImportText } from '../src/data/backup';
import { PlanEngine } from '../src/engine/plan';
import { ALL_FIXES, payAccountOf, payAccountShort, type AppData } from '../src/engine/types';
import { unassignedImpact } from '../src/state/impact';

const TODAY = '2026-11-15';

/** Plain copy of plan output (Maps become arrays) with the payment-method and payment-account labels taken off the bills it carries. */
const plain = (v: unknown): unknown => {
  if (v instanceof Map) return [...v.entries()].map(plain);
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'payMethod' && k !== 'payAccount').map(([k, x]) => [k, plain(x)]));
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
    after.bills[0].payAccount = 'rc';
    after.bills[1].payAccount = 'cc';
    after.prefs.payAccounts = [{ id: 'cc', name: 'Card', short: 'CD' }];
    const a = new PlanEngine(before, { today: TODAY, fixes: ALL_FIXES });
    const b = new PlanEngine(after, { today: TODAY, fixes: ALL_FIXES });
    for (const mk of ['2026-11', '2026-12', '2027-01']) expect(plain(b.core(mk))).toEqual(plain(a.core(mk)));
    expect(unassignedImpact(before, after, TODAY).changed).toBe(false);
  });
});

describe('payment accounts', () => {
  it('start as Credit Card, Bills Account and Regma Checking, for new data and for saves from before they existed', () => {
    const fresh = data();
    expect(fresh.prefs.payAccounts.map((a) => `${a.id} ${a.name} ${a.short}`)).toEqual(['cc Credit Card CC', 'ba Bills Account BA', 'rc Regma Checking RC']);
    const old = JSON.parse(JSON.stringify(fresh));
    delete old.prefs.payAccounts;
    expect(upgradeData(old, TODAY).prefs.payAccounts.map((a) => a.short)).toEqual(['CC', 'BA', 'RC']);
    // No bill has an account until one is picked.
    expect(fresh.bills.every((b) => !('payAccount' in b))).toBe(true);
  });

  it('keep your own list, an emptied list, and drop broken entries', () => {
    const raw = JSON.parse(JSON.stringify(data()));
    raw.prefs.payAccounts = [
      { id: 'cc', name: 'Visa', short: 'VI' },
      { id: 'pa1', name: 'Savings', short: 'SAVINGS' },
      { id: 'cc', name: 'Duplicate', short: 'DU' },
      { name: 'No id', short: 'NI' },
      'junk',
    ];
    expect(upgradeData(raw, TODAY).prefs.payAccounts).toEqual([
      { id: 'cc', name: 'Visa', short: 'VI' },
      { id: 'pa1', name: 'Savings', short: 'SAVI' },
    ]);
    raw.prefs.payAccounts = [];
    expect(upgradeData(raw, TODAY).prefs.payAccounts).toEqual([]);
  });

  it("are kept on bills through a load and a backup, and a bill's broken account is dropped", () => {
    const d = data();
    d.bills[0].payAccount = 'rc';
    d.bills[0].payMethod = 'manual';
    d.bills[1].payAccount = 'cc';
    const back = parseImportText(makeBackupText(d), TODAY).data;
    expect(back.bills.map((b) => b.payAccount)).toEqual(['rc', 'cc', undefined]);
    expect(back.bills[0].payMethod).toBe('manual');
    expect(back.prefs.payAccounts).toEqual(d.prefs.payAccounts);
    const raw = JSON.parse(JSON.stringify(d));
    raw.bills[1].payAccount = 7;
    expect('payAccount' in upgradeData(raw, TODAY).bills[1]).toBe(false);
  });

  it("show the short form, or the name's initials when it has none, and nothing for an account that's gone", () => {
    const d = data();
    expect(payAccountShort({ id: 'x', name: 'Regma Checking', short: '' })).toBe('RC');
    expect(payAccountShort({ id: 'x', name: 'Card', short: ' CC ' })).toBe('CC');
    d.bills[0].payAccount = 'gone';
    expect(payAccountOf(d.bills[0], d.prefs.payAccounts)).toBeUndefined();
    d.bills[0].payAccount = 'ba';
    expect(payAccountOf(d.bills[0], d.prefs.payAccounts)?.short).toBe('BA');
    expect(payAccountOf(d.bills[0], [{ id: 'ba', name: ' ', short: '' }])).toBeUndefined();
  });
});
