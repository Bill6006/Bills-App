import { describe, expect, it } from 'vitest';
import { makeDefaultData } from '../src/data/defaults';
import { makeBackupText, parseImportText } from '../src/data/backup';
import { upgradeData } from '../src/data/upgrade';
import { PlanEngine } from '../src/engine/plan';
import { occurrencesForMonth } from '../src/engine/schedule';
import { ALL_FIXES, type AppData } from '../src/engine/types';
import { cleanVariable, occurrenceAmount, setOccurrenceAmount, upcomingOverrides } from '../src/engine/variableBills';
import { paydayInfo } from '../src/state/models';
import { unassignedImpact } from '../src/state/impact';
import { parseISOToMs } from '../src/engine/dates';

const TODAY = '2026-11-30';

function data(): AppData {
  const d = makeDefaultData(TODAY);
  d.settings.pay = { ...d.settings.pay, frequency: 'semimonthly', semimonthlyDom1: 13, semimonthlyDom2: 29, paycheckCap: 2000 };
  d.settings.cushion = 10;
  d.extras = [{ id: 'groc', name: 'Groceries', amount: 200, rule: { type: 'perpay' } }];
  d.order.extras = ['groc'];
  d.bills = [
    { id: 'rent', name: 'Rent', amount: 900, rule: { type: 'monthly_dom', dom: 1 } },
    { id: 'power', name: 'Power', amount: 120, rule: { type: 'monthly_dom', dom: 20 }, amountType: 'variable', payMethod: 'autopay', payAccount: 'cc' },
    { id: 'water', name: 'Water', amount: 40, rule: { type: 'weekly_dow', dow: 5 }, amountType: 'variable' },
  ];
  d.order.bills = ['rent', 'power', 'water'];
  return d;
}
const engineFor = (d: AppData) => new PlanEngine(d, { today: TODAY, fixes: ALL_FIXES });
const plain = (v: unknown) => JSON.stringify(v, (_k, x) => (x instanceof Map ? [...x.entries()] : x));
const power = (d: AppData) => d.bills.find((b) => b.id === 'power')!;

describe('variable bills', () => {
  it('use the usual amount for every due date until one is updated', () => {
    const d = data();
    const occ = occurrencesForMonth('2027-01', d.bills, d.settings);
    expect(occ.get(parseISOToMs('2027-01-20'))?.find((o) => o.id === 'power')?.amount).toBe(120);
  });

  it('change only the one due date you update, everywhere the plan uses it', () => {
    const before = data();
    const after = data();
    expect(setOccurrenceAmount(power(after), '2027-01-20', 165.4)).toBe(true);
    const a = engineFor(before), b = engineFor(after);
    // That payment, and only that one.
    const jan = (e: PlanEngine) => [...e.core('2027-01').occ.entries()].flatMap(([ms, l]) => l.map((o) => `${ms}:${o.id}:${o.amount}`));
    expect(jan(b).filter((x) => x.includes(':power:'))).toEqual([`${parseISOToMs('2027-01-20')}:power:165.4`]);
    expect(engineFor(after).core('2027-02').occ.get(parseISOToMs('2027-02-20'))?.find((o) => o.id === 'power')?.amount).toBe(120);
    // The Bills move for January goes up; spending money and Unassigned go down to match.
    expect(b.plan('2027-01').billsPerPaycheck).toBeGreaterThan(a.plan('2027-01').billsPerPaycheck);
    const pay = parseISOToMs('2027-01-13');
    expect(paydayInfo(b, pay)!.free).toBeLessThan(paydayInfo(a, pay)!.free);
    expect(unassignedImpact(before, after, TODAY).changed).toBe(true);
    // The recurring default, the other settings and the schedule stay.
    expect(power(after)).toMatchObject({ amount: 120, rule: { type: 'monthly_dom', dom: 20 }, payMethod: 'autopay', payAccount: 'cc', amountType: 'variable' });
  });

  it("never touches months before the updated due date", () => {
    const before = data();
    const after = data();
    setOccurrenceAmount(power(after), '2027-01-20', 300);
    for (const mk of ['2026-11', '2026-12']) expect(plain(engineFor(after).plan(mk).rows)).toBe(plain(engineFor(before).plan(mk).rows));
  });

  it('can be edited or cleared, and the usual amount clears it', () => {
    const d = data();
    setOccurrenceAmount(power(d), '2027-01-20', 150);
    setOccurrenceAmount(power(d), '2027-01-20', 175);
    expect(occurrenceAmount(power(d), '2027-01-20')).toBe(175);
    setOccurrenceAmount(power(d), '2027-01-20', null);
    expect(power(d).overrides).toBeUndefined();
    setOccurrenceAmount(power(d), '2027-01-20', 120);
    expect(power(d).overrides).toBeUndefined();
    // Each week of a weekly variable bill is its own due date.
    const water = d.bills.find((b) => b.id === 'water')!;
    setOccurrenceAmount(water, '2027-01-08', 55);
    const fridays = [...occurrencesForMonth('2027-01', d.bills, d.settings).entries()].flatMap(([, l]) => l.filter((o) => o.id === 'water').map((o) => o.amount));
    expect(fridays).toEqual([40, 55, 40, 40, 40]);
    expect(upcomingOverrides(water, TODAY)).toEqual([{ date: '2027-01-08', amount: 55 }]);
  });

  it('leaves fixed bills exactly as they were', () => {
    const d = data();
    const rent = d.bills.find((b) => b.id === 'rent')!;
    expect(setOccurrenceAmount(rent, '2027-01-01', 1000)).toBe(false);
    // Even a stray saved amount on a fixed bill is ignored.
    const stray = data();
    stray.bills[0] = { ...stray.bills[0], overrides: { '2027-01-01': 1000 } };
    expect(plain(engineFor(stray).plan('2027-01').rows)).toBe(plain(engineFor(data()).plan('2027-01').rows));
    expect(cleanVariable(stray.bills[0]).overrides).toBeUndefined();
  });

  it('keep their type and one-time amounts through saving, sync data and backups, and drop broken ones', () => {
    const d = data();
    setOccurrenceAmount(power(d), '2027-01-20', 165.4);
    const back = parseImportText(makeBackupText(d), TODAY).data;
    expect(back.bills.find((b) => b.id === 'power')).toMatchObject({ amountType: 'variable', overrides: { '2027-01-20': 165.4 } });
    expect(back.bills.find((b) => b.id === 'rent')!.amountType).toBeUndefined();
    const raw = JSON.parse(JSON.stringify(d));
    raw.bills[1].overrides = { '2027-01-20': 165.4, nope: 5, '2027-02-20': -3, '2027-03-20': 'x' };
    raw.bills[2].amountType = 'sometimes';
    const loaded = upgradeData(raw, TODAY);
    expect(loaded.bills[1].overrides).toEqual({ '2027-01-20': 165.4 });
    expect(loaded.bills[2].amountType).toBeUndefined();
  });
});
