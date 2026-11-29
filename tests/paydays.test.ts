import { describe, expect, it } from 'vitest';
import { makeDefaultData } from '../src/data/defaults';
import { isoDate } from '../src/engine/dates';
import { PlanEngine } from '../src/engine/plan';
import { getPaydaysForPay, movePayday, paycheckOn, paydayAmountInfo, paydayMoveTo, setPaydayAmount, usualPayday } from '../src/engine/schedule';
import { periodForDate } from '../src/engine/spending';
import { ALL_FIXES, type AppData } from '../src/engine/types';

const TODAY = '2026-11-12';
const days = (list: number[]) => list.map((ms) => isoDate(ms));

function data(dom1 = 13, dom2 = 29): AppData {
  const d = makeDefaultData(TODAY);
  d.settings.pay = { ...d.settings.pay, frequency: 'semimonthly', semimonthlyDom1: dom1, semimonthlyDom2: dom2, paycheckCap: 2000 };
  d.extras = [{ id: 'gas', name: 'Gas', amount: 80, rule: { type: 'perpay' } }];
  d.order.extras = ['gas'];
  return d;
}

describe('a payday that came early or late', () => {
  it('counts on the day it came, just that once', () => {
    const d = data();
    expect(movePayday(d.settings, '2026-11-13', '2026-11-12')).toBe(true);
    expect(days(getPaydaysForPay('2026-11', d.settings.pay))).toEqual(['2026-11-12', '2026-11-29']);
    expect(days(getPaydaysForPay('2026-12', d.settings.pay))).toEqual(['2026-12-13', '2026-12-29']);
    expect(paydayMoveTo('2026-11-12', d.settings)).toEqual({ from: '2026-11-13', to: '2026-11-12' });
    expect(usualPayday('2026-11-12', d.settings)).toBe('2026-11-13');
    expect(usualPayday('2026-11-29', d.settings)).toBe('2026-11-29');
  });

  it('starts the pay period that day, so a purchase that day is in the new period', () => {
    const d = data();
    const before = periodForDate(new PlanEngine(d, { today: TODAY, fixes: ALL_FIXES }), '2026-11-12');
    expect(isoDate(before.startMs)).toBe('2026-10-29');
    movePayday(d.settings, '2026-11-13', '2026-11-12');
    const e = new PlanEngine(d, { today: TODAY, fixes: ALL_FIXES });
    const p = periodForDate(e, '2026-11-12');
    expect([isoDate(p.startMs), isoDate(p.endMs)]).toEqual(['2026-11-12', '2026-11-28']);
    expect(isoDate(periodForDate(e, '2026-11-11').endMs)).toBe('2026-11-11');
    // The plan moves money and lands per-paycheck budgets on the new day.
    expect(days(e.plan('2026-11').paydays)).toEqual(['2026-11-12', '2026-11-29']);
    const gas = [...e.core('2026-11').xocc.entries()].map(([ms, list]) => [isoDate(ms), list.map((o) => o.name).join()]);
    expect(gas).toContainEqual(['2026-11-12', 'Gas']);
    expect(gas.some(([day]) => day === '2026-11-13')).toBe(false);
  });

  it('can move into the next or previous month, and back to the usual day', () => {
    const d = data(1, 15);
    movePayday(d.settings, '2026-12-01', '2026-11-30');
    expect(days(getPaydaysForPay('2026-11', d.settings.pay))).toEqual(['2026-11-01', '2026-11-15', '2026-11-30']);
    expect(days(getPaydaysForPay('2026-12', d.settings.pay))).toEqual(['2026-12-15']);
    movePayday(d.settings, '2026-12-01', '2026-12-01');
    expect(d.settings.pay.moved).toEqual([]);
    expect(days(getPaydaysForPay('2026-12', d.settings.pay))).toEqual(['2026-12-01', '2026-12-15']);
  });

  it('ignores a move whose usual day is no longer a payday, and refuses a day that is not one', () => {
    const d = data();
    movePayday(d.settings, '2026-11-13', '2026-11-12');
    d.settings.pay.semimonthlyDom1 = 15;
    expect(days(getPaydaysForPay('2026-11', d.settings.pay))).toEqual(['2026-11-15', '2026-11-29']);
    expect(movePayday(d.settings, '2026-11-14', '2026-11-12')).toBe(false);
  });
});

describe('a paycheck that came in a different amount', () => {
  const engineFor = (d: AppData) => new PlanEngine(d, { today: TODAY, fixes: ALL_FIXES });
  const payInfo = (d: AppData, iso: string) => {
    const plan = engineFor(d).plan(iso.slice(0, 7));
    const i = plan.paydays.slice().sort((a, b) => a - b).findIndex((ms) => isoDate(ms) === iso);
    return { cap: plan.payCaps[i], bills: plan.billsPerPaycheck, savings: plan.savingsByPayIndex[i] };
  };

  it('counts the new amount for that one paycheck and leaves the rest alone', () => {
    const d = data();
    const before = engineFor(d).plan('2026-11');
    expect(setPaydayAmount(d.settings, 'pay', '2026-11-13', 1850.25)).toBe(true);
    expect(d.settings.pay.amounts).toEqual([{ date: '2026-11-13', amount: 1850.25 }]);
    expect(paydayAmountInfo('2026-11-13', d.settings)).toEqual({ which: 'pay', usualDate: '2026-11-13', usual: 2000, amount: 1850.25, oneTime: true });
    const after = engineFor(d).plan('2026-11');
    expect(after.payCaps).toEqual([1850.25, 2000]);
    // The Bills and Savings moves stay; only that paycheck's spending money changes.
    expect(after.billsPerPaycheck).toBe(before.billsPerPaycheck);
    expect(payInfo(d, '2026-11-29').cap).toBe(2000);
    expect(engineFor(d).plan('2026-12').payCaps).toEqual([2000, 2000]);
    expect(paycheckOn(d.settings.pay, '2026-12-13')).toBe(2000);
  });

  it('goes back to the usual amount', () => {
    const d = data();
    setPaydayAmount(d.settings, 'pay', '2026-11-13', 1850);
    expect(setPaydayAmount(d.settings, 'pay', '2026-11-13', null)).toBe(true);
    expect(d.settings.pay.amounts).toEqual([]);
    setPaydayAmount(d.settings, 'pay', '2026-11-13', 1850);
    setPaydayAmount(d.settings, 'pay', '2026-11-13', 2000);
    expect(d.settings.pay.amounts).toEqual([]);
    expect(paydayAmountInfo('2026-11-13', d.settings)?.oneTime).toBe(false);
  });

  it('follows the paycheck when it also came on a different day', () => {
    const d = data();
    movePayday(d.settings, '2026-11-13', '2026-11-12');
    setPaydayAmount(d.settings, 'pay', '2026-11-13', 2100);
    expect(paydayAmountInfo('2026-11-12', d.settings)).toMatchObject({ usualDate: '2026-11-13', amount: 2100, oneTime: true });
    expect(payInfo(d, '2026-11-12').cap).toBe(2100);
  });

  it('refuses a day that is not a payday and ignores broken saved amounts', () => {
    const d = data();
    expect(setPaydayAmount(d.settings, 'pay', '2026-11-14', 1500)).toBe(false);
    d.settings.pay.amounts = [{ date: 'nope', amount: 5 }, { date: '2026-11-13', amount: -3 }] as never;
    expect(engineFor(d).plan('2026-11').payCaps).toEqual([2000, 2000]);
  });
});
