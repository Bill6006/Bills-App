import { describe, expect, it } from 'vitest';
import { makeDefaultData } from '../src/data/defaults';
import { PlanEngine } from '../src/engine/plan';
import { graphData } from '../src/engine/spending';
import { ALL_FIXES, MISC_ID, type AppData, type SpendEntry } from '../src/engine/types';

const TODAY = '2026-11-20';

function data(): AppData {
  const d = makeDefaultData(TODAY);
  d.settings.pay = { ...d.settings.pay, frequency: 'semimonthly', semimonthlyDom1: 13, semimonthlyDom2: 29, paycheckCap: 2000 };
  d.extras = [
    { id: 'groc', name: 'Groceries', amount: 200, rule: { type: 'perpay' } },
    { id: 'gas', name: 'Gas', amount: 80, rule: { type: 'perpay' } },
  ];
  d.order.extras = ['groc', 'gas'];
  let n = 0;
  const log = (date: string, extraId: string, amount: number): SpendEntry => ({
    id: `e${++n}`, extraId, extraName: extraId === MISC_ID ? 'Unassigned' : extraId, amount, entryType: amount < 0 ? 'refund' : 'spend', date, note: '', createdAt: `${date}T12:00:00Z`,
  });
  d.spendEntries = [
    // Oct 13 – Oct 28 (finished): $100 budgeted + $40 Unassigned.
    log('2026-10-15', 'groc', 100), log('2026-10-20', MISC_ID, 40),
    // Oct 29 – Nov 12 (finished): $50 budgeted, $10 Unassigned less a $5 Unassigned refund.
    log('2026-11-01', 'gas', 50), log('2026-11-03', MISC_ID, 10), log('2026-11-05', MISC_ID, -5),
    // Nov 13 – Nov 28 (current): $30 Unassigned, left out of the averages.
    log('2026-11-14', MISC_ID, 30),
  ];
  return d;
}

const engineFor = (d: AppData) => new PlanEngine(d, { today: TODAY, fixes: ALL_FIXES });

describe('Trends: Unassigned spending in each bar', () => {
  it('splits each pay period into logged Unassigned spending and the rest, keeping the totals', () => {
    const meta = graphData(engineFor(data()), '2026-11', 'last7', 'last7', []);
    expect(meta.rows.map((r) => [r.id, r.spent, r.unassignedSpent, r.isComplete])).toEqual([
      ['2026-10-13_2026-10-28', 140, 40, true],
      ['2026-10-29_2026-11-12', 55, 5, true],
      ['2026-11-13_2026-11-28', 30, 30, false],
    ]);
  });

  it('averages both over the finished pay periods only', () => {
    const meta = graphData(engineFor(data()), '2026-11', 'last7', 'last7', []);
    expect(meta.completedCount).toBe(2);
    expect(meta.averageSpent).toBe(97.5);
    expect(meta.averageUnassigned).toBe(22.5);
  });

  it('leaves hidden pay periods out of both averages', () => {
    const meta = graphData(engineFor(data()), '2026-11', 'custom', 'last7', ['2026-10-13_2026-10-28']);
    expect(meta.rows).toHaveLength(2);
    expect(meta.averageSpent).toBe(55);
    expect(meta.averageUnassigned).toBe(5);
  });

  it('is 0 with nothing logged to Unassigned, and the totals stay as they were', () => {
    const d = data();
    d.spendEntries = d.spendEntries.filter((e) => e.extraId !== MISC_ID);
    const meta = graphData(engineFor(d), '2026-11', 'last7', 'last7', []);
    expect(meta.averageUnassigned).toBe(0);
    expect(meta.rows.every((r) => r.unassignedSpent === 0)).toBe(true);
    expect(meta.averageSpent).toBe(75);
  });
});
