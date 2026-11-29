import { describe, expect, it } from 'vitest';
import { makeDefaultData } from '../src/data/defaults';
import { PlanEngine } from '../src/engine/plan';
import { graphData, spendingMoneyForPeriod } from '../src/engine/spending';
import { ALL_FIXES, MISC_ID, type AppData, type SpendEntry } from '../src/engine/types';
import { overlaps, placeAvgLabels, textWidth, type Box } from '../src/ui/screens/chartLabels';
import { overBudgeted, periodBalance, periodStatus } from '../src/state/spendingModels';
import { paydayInfo } from '../src/state/models';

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

describe('Trends: average labels stay apart', () => {
  const H = 210, bottom = 34, right = 334;
  const place = (items: Array<{ lineY: number; text: string }>, avoid: Box[] = []) => placeAvgLabels(items, avoid, right, 9, H - bottom - 3);
  const box = (base: number, text: string): Box => ({ x1: right - textWidth(text, 10), x2: right, y1: base - 8, y2: base + 2 });

  it('puts each label just above its line when there is room', () => {
    expect(place([{ lineY: 80, text: 'avg $510' }, { lineY: 140, text: 'avg $155' }])).toEqual([76, 136]);
  });

  it('moves the second label below its line when the averages are close, so they never overlap', () => {
    for (const gap of [0, 2, 5, 9]) {
      const [a, b] = place([{ lineY: 100, text: 'avg $300' }, { lineY: 100 + gap, text: 'avg $290' }]);
      expect(overlaps(box(a, 'avg $300'), box(b, 'avg $290'))).toBe(false);
    }
  });

  it("steps around a bar's total sitting where a label would go", () => {
    const total: Box = { x1: right - 30, x2: right, y1: 66, y2: 78 };
    const [a] = place([{ lineY: 80, text: 'avg $510' }], [total]);
    expect(a).toBe(91);
    expect(overlaps(box(a, 'avg $510'), total)).toBe(false);
  });

  it('stays inside the chart near the top and the axis', () => {
    const [a, b] = place([{ lineY: 2, text: 'avg $900' }, { lineY: H - bottom, text: 'avg $1' }]);
    expect(a).toBeGreaterThanOrEqual(9);
    expect(b).toBeLessThanOrEqual(H - bottom - 3);
  });
});

describe("Trends: what is left of a pay period's spending limit", () => {
  it('shows leftover (with the savings note) for a finished period under its limit', () => {
    expect(periodBalance(500, 320.5, true)).toEqual({ kind: 'leftover', label: 'Leftover', amount: 179.5, note: 'Potential additional savings' });
  });
  it('says remaining for a period that is not finished', () => {
    expect(periodBalance(500, 100, false)).toEqual({ kind: 'remaining', label: 'Remaining', amount: 400 });
  });
  it('shows how far over the limit', () => {
    expect(periodBalance(500, 680.25, true)).toEqual({ kind: 'over', label: 'Over limit', amount: 180.25 });
    expect(periodBalance(500, 600, false).kind).toBe('over');
  });
  it('is fully spent at exactly the limit', () => {
    expect(periodBalance(440, 440, true)).toEqual({ kind: 'even', label: 'Fully spent', amount: 0 });
  });
});

describe('Trends: the spending limit is the real spending money', () => {
  // A small paycheck with a big bill: after the Bills move, less is left than the $400 of budgets.
  function shortData(): AppData {
    const d = data();
    d.settings.pay = { ...d.settings.pay, paycheckCap: 700 };
    d.settings.cushion = 0;
    d.extras = [
      { id: 'groc', name: 'Groceries', amount: 300, rule: { type: 'perpay' } },
      { id: 'gas', name: 'Gas', amount: 100, rule: { type: 'perpay' } },
    ];
    d.bills = [{ id: 'rent', name: 'Rent', amount: 900, rule: { type: 'monthly_dom', dom: 1 } }];
    d.order.bills = ['rent'];
    // $280 logged in Oct 13 – Oct 28.
    d.spendEntries = d.spendEntries.filter((e) => e.date < '2026-10-29').map((e) => ({ ...e, extraId: 'groc', amount: 140 }));
    return d;
  }
  const oct = (d: AppData) => graphData(engineFor(d), '2026-11', 'last7', 'last7', []).rows.find((r) => r.id === '2026-10-13_2026-10-28')!;

  it('uses the spending money after the Bills and Savings moves, even when budgets add up to more', () => {
    const e = engineFor(shortData());
    const row = oct(shortData());
    expect(row.budget).toBe(400);
    expect(row.limit).toBe(250);
    expect(paydayInfo(e, row.startMs)!.spending).toBe(250);
    expect(spendingMoneyForPeriod(e, row.startMs, '2026-10')).toBe(250);
  });

  it('measures leftover, over and the status dot against it', () => {
    const row = oct(shortData());
    expect(row.spent).toBe(280);
    // Against the budgets total this used to look like $120 left over; against the real money it's $30 over.
    expect(periodBalance(row.budget, row.spent, true)).toMatchObject({ kind: 'leftover', amount: 120 });
    expect(periodBalance(row.limit, row.spent, true)).toEqual({ kind: 'over', label: 'Over limit', amount: 30 });
    expect(periodStatus(row.limit, row.spent, false)).toBe('bad');
    expect(periodStatus(row.limit, 230, false)).toBe('warn');
    expect(periodStatus(row.limit, 100, true)).toBe('save');
    expect(periodStatus(row.limit, 100, false)).toBe('');
  });

  it('warns by how much budgets go past the spending money, and not when they fit', () => {
    const row = oct(shortData());
    expect(overBudgeted(engineFor(shortData()), row.startMs, row.endMs, row.budget)).toEqual({ spendingMoney: 250, over: 150 });
    const fits = oct(data());
    expect(overBudgeted(engineFor(data()), fits.startMs, fits.endMs, fits.budget)).toBeNull();
  });

  it('equals the budgets total when there is money left after budgets', () => {
    const rows = graphData(engineFor(data()), '2026-11', 'last7', 'last7', []).rows;
    for (const r of rows) expect(r.limit).toBe(r.budget);
  });

  it("doesn't roll unspent money into the next pay period", () => {
    const withLogs = graphData(engineFor(data()), '2026-11', 'last7', 'last7', []).rows;
    const d = data();
    d.spendEntries = d.spendEntries.filter((e) => e.date >= '2026-11-13');
    const quiet = graphData(engineFor(d), '2026-11', 'last7', 'last7', []).rows;
    const nov = (rows: typeof quiet) => rows.find((r) => r.id === '2026-11-13_2026-11-28')!.limit;
    expect(nov(withLogs)).toBe(nov(quiet));
  });
});
