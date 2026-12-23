import { describe, expect, it } from 'vitest';
import { makeDefaultData } from '../src/data/defaults';
import { upgradeData } from '../src/data/upgrade';
import { optItems } from '../src/engine/billOpt';
import { cleanPauses, currentPause, withPause } from '../src/engine/pause';
import { PlanEngine } from '../src/engine/plan';
import { occurrencesForMonth } from '../src/engine/schedule';
import { isoDate } from '../src/engine/dates';
import { ALL_FIXES, type AppData, type RecurringItem } from '../src/engine/types';

const TODAY = '2026-12-10';
const show: RecurringItem = { id: 's', name: 'Storyshelf', amount: 15, rule: { type: 'monthly_dom', dom: 20 } };
function data(pauses?: RecurringItem['pauses']): AppData {
  const d = makeDefaultData('2026-10-01');
  Object.assign(d.settings.pay, { frequency: 'semimonthly', semimonthlyDom1: 13, semimonthlyDom2: 29, paycheckCap: 2000 });
  d.settings.baseMonth = '2026-10';
  d.bills = [{ id: 'r', name: 'Rent', amount: 600, rule: { type: 'monthly_dom', dom: 5 } }, { ...show, ...(pauses ? { pauses } : {}) }];
  return d;
}
const months = ['2026-11', '2026-12', '2027-01', '2027-02', '2027-03'];
const dates = (d: AppData) => months.flatMap((mk) => [...occurrencesForMonth(mk, d.bills.filter((b) => b.id === 's'), d.settings).keys()].map(isoDate));

describe('pausing a bill', () => {
  it('skips payments from the first day until the day it starts again', () => {
    expect(dates(data([{ from: TODAY, until: '2027-02-20' }]))).toEqual(['2026-11-20', '2027-02-20', '2027-03-20']);
    expect(dates(data([{ from: TODAY }]))).toEqual(['2026-11-20']);
    expect(dates(data())).toHaveLength(5);
  });

  it('lowers the Bills transfers while paused, keeps both paydays equal, and leaves other months alone', () => {
    const plan = (d: AppData) => new PlanEngine(d, { today: TODAY, fixes: ALL_FIXES });
    const on = plan(data()), off = plan(data([{ from: '2027-01-01', until: '2027-02-01' }]));
    const moves = (e: PlanEngine, mk: string) => e.plan(mk).rows.filter((r) => r.isPayday).map((r) => r.transferIn);
    for (const mk of months) {
      const a = moves(on, mk), b = moves(off, mk);
      expect(b[0]).toBeCloseTo(b[1], 2);
      if (mk === '2027-01') expect(b[0]).toBeLessThan(a[0]);
      if (mk < '2027-01') expect(b).toEqual(a);
    }
  });

  it('keeps finished pauses, so past months stay as they were', () => {
    const d = data([{ from: '2026-11-01' }]);
    const b = d.bills[1];
    b.pauses = withPause(b, null, TODAY);
    expect(b.pauses).toEqual([{ from: '2026-11-01', until: TODAY }]);
    expect(currentPause(b, TODAY)).toBeUndefined();
    expect(dates(d)).toEqual(['2026-12-20', '2027-01-20', '2027-02-20', '2027-03-20']);
    b.pauses = withPause(b, { from: '2027-01-01', until: '2027-02-01' }, TODAY);
    expect(dates(d)).toEqual(['2026-12-20', '2027-02-20', '2027-03-20']);
    b.pauses = withPause(b, { from: '2027-01-01' }, TODAY); // changing the coming pause replaces it
    expect(dates(d)).toEqual(['2026-12-20']);
    expect(withPause({ pauses: [{ from: '2027-01-01' }] }, null, TODAY)).toBeUndefined();
  });

  it('drops broken pauses from saved data', () => {
    expect(cleanPauses([null, { from: 'x' }, { from: '2026-12-10', until: '2026-12-01' }, { from: '2026-12-10', until: '' }])).toEqual([{ from: '2026-12-10' }]);
    expect(cleanPauses('no')).toBeUndefined();
    const up = upgradeData(JSON.parse(JSON.stringify({ ...data([{ from: TODAY }]) })), TODAY);
    expect(up.bills[1].pauses).toEqual([{ from: TODAY }]);
    expect('pauses' in upgradeData({ ...data(), bills: [{ ...show, pauses: 'no' }] }, TODAY).bills[0]).toBe(false);
  });

  it("isn't moved by Bill Optimization while it's paused", () => {
    expect(optItems(data([{ from: TODAY, until: '2027-02-20' }]), TODAY).find((i) => i.id === 's')).toMatchObject({ movable: false, reason: 'paused' });
    expect(optItems(data([{ from: '2026-10-01', until: '2026-11-01' }]), TODAY).find((i) => i.id === 's')?.movable).toBe(true);
  });
});
