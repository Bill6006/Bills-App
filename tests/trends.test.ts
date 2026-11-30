import { describe, expect, it } from 'vitest';
import { makeDefaultData } from '../src/data/defaults';
import { PlanEngine } from '../src/engine/plan';
import { graphData, monthSpendingLimit, periodForDate, periodSpendingLimit, periodsEndingInMonth, snapshotForRange, spendingMoneyForPeriod } from '../src/engine/spending';
import { ALL_FIXES, MISC_ID, type AppData, type SpendEntry } from '../src/engine/types';
import { overlaps, placeAvgLabels, placeInBarLabel, showsUnassignedLabel, textWidth, type Box } from '../src/ui/screens/chartLabels';
import { periodBalance, periodStatus, scopeRange, spendTotals } from '../src/state/spendingModels';
import { currentPeriod } from '../src/state/models';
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

  it('says by how much budgets go past the spending money, and nothing when they fit', () => {
    const e = engineFor(shortData());
    const row = oct(shortData());
    const snap = snapshotForRange(e, row.startMs, row.endMs);
    expect(spendTotals(snap, periodSpendingLimit(e, row.startMs, row.endMs, snap.totals.budget))).toEqual({ limit: 250, spent: 280, remaining: -30, budgets: 400, overBudgeted: 150 });
    const ok = engineFor(data());
    const fits = oct(data());
    const snap2 = snapshotForRange(ok, fits.startMs, fits.endMs);
    expect(spendTotals(snap2, periodSpendingLimit(ok, fits.startMs, fits.endMs, snap2.totals.budget)).overBudgeted).toBe(0);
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

describe('Left to spend uses the real spending money everywhere', () => {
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
    d.spendEntries = [];
    return d;
  }

  it("Home's left to spend and per-day amount come from the spending money, not the $400 of budgets", () => {
    const d = shortData();
    d.spendEntries = [{ id: 's1', extraId: 'groc', extraName: 'Groceries', amount: 60, entryType: 'spend', date: '2026-11-15', note: '', createdAt: '2026-11-15T12:00:00Z' }];
    const cur = currentPeriod(engineFor(d), TODAY);
    expect(cur.snapshot.totals.budget).toBe(400);
    expect(cur.totals).toEqual({ limit: 250, spent: 60, remaining: 190, budgets: 400, overBudgeted: 150 });
    expect(cur.daysLeft).toBe(9);
    expect(cur.perDay).toBe(21.11);
    // Each budget keeps its own amount.
    expect(cur.snapshot.items.find((r) => r.id === 'groc')?.budget).toBe(300);
  });

  it('the Spending summary for a pay period does too', () => {
    const e = engineFor(shortData());
    const r = scopeRange(e, { kind: 'period', period: periodForDate(e, TODAY) });
    expect(r.totals).toMatchObject({ limit: 250, remaining: 250, overBudgeted: 150 });
  });

  it('a month adds up the spending money of the pay periods ending in it', () => {
    const e = engineFor(shortData());
    const periods = periodsEndingInMonth(e, '2026-11');
    expect(periods).toHaveLength(2);
    const sum = periods.reduce((s, p) => s + periodSpendingLimit(e, p.startMs, p.endMs), 0);
    expect(monthSpendingLimit(e, '2026-11')).toBe(Math.round(sum * 100) / 100);
    const r = scopeRange(e, { kind: 'month', mk: '2026-11' });
    expect(r.snapshot.totals.budget).toBe(800);
    expect(r.totals.limit).toBe(monthSpendingLimit(e, '2026-11'));
    expect(r.totals.overBudgeted).toBe(Math.round((800 - r.totals.limit) * 100) / 100);
  });

  it('is unchanged when the budgets fit in the spending money', () => {
    const e = engineFor(data());
    const cur = currentPeriod(e, TODAY);
    expect(cur.totals.limit).toBe(cur.snapshot.totals.budget);
    expect(cur.totals.remaining).toBe(cur.snapshot.totals.remaining);
    const month = scopeRange(e, { kind: 'month', mk: '2026-11' });
    expect(month.totals.limit).toBe(month.snapshot.totals.budget);
    expect(month.totals.overBudgeted).toBe(0);
  });
});

describe('Trends: the Unassigned amount on each bar', () => {
  // A bar from y=40 to y=176 (bigger y is lower), its purple bottom part starting at y=120.
  const bar = { barTop: 40, barBottom: 176, splitY: 120, textW: 22, barW: 29, size: 9.5 };

  it('sits just above the purple part', () => {
    const base = placeInBarLabel({ ...bar, lines: [] })!;
    expect(base).toBeLessThan(bar.splitY);
    expect(base).toBeGreaterThan(bar.splitY - 6);
  });

  it('steps up past a limit marker or the average line in the way', () => {
    const plain = placeInBarLabel({ ...bar, lines: [] })!;
    const moved = placeInBarLabel({ ...bar, lines: [plain - 3] })!;
    expect(moved).toBeLessThan(plain - 3 - 1.5 - 2);
    // Clear of the line: the text spans [base - 7.4, base + 2].
    expect(moved + 2 + 1.5).toBeLessThanOrEqual(plain - 3);
  });

  it('goes just inside the purple part when the blue part is too short', () => {
    const base = placeInBarLabel({ ...bar, barTop: 112, lines: [] })!;
    expect(base).toBeGreaterThan(bar.splitY);
    expect(base + 2).toBeLessThanOrEqual(bar.barBottom - 1.5);
  });

  it("is left off when it can't fit cleanly: too short, too narrow, or boxed in by lines", () => {
    expect(placeInBarLabel({ ...bar, barTop: 160, splitY: 165, lines: [] })).toBeNull();
    expect(placeInBarLabel({ ...bar, textW: 28, lines: [] })).toBeNull();
    expect(placeInBarLabel({ ...bar, barTop: 100, lines: [104, 110, 116, 125, 131] })).toBeNull();
  });
});

describe('Trends: adaptive placement of the Unassigned amount', () => {
  it('has no label at $0 or when the whole bar is Unassigned (the total already says it)', () => {
    expect(showsUnassignedLabel(0, 120)).toBe(false);
    expect(showsUnassignedLabel(120, 120)).toBe(false);
    expect(showsUnassignedLabel(130, 120)).toBe(false);
    expect(showsUnassignedLabel(40, 120)).toBe(true);
  });

  it("moves inside the purple part when the bar's rounded top leaves the blue part too narrow", () => {
    // Blue part only 14 units tall, right under the bar's rounded top (radius 8): a 24-wide label won't fit there.
    const o = { barTop: 100, barBottom: 176, splitY: 114, lines: [], textW: 24, barW: 29, size: 9.5 };
    const square = placeInBarLabel({ ...o })!;
    expect(square).toBeLessThan(114);
    const rounded = placeInBarLabel({ ...o, barRadius: 8 })!;
    expect(rounded).toBeGreaterThan(114);
  });

  it("drops a little lower inside the purple part to clear its rounded top corners", () => {
    const o = { barTop: 110, barBottom: 176, splitY: 116, lines: [], textW: 24, barW: 29, size: 9.5, barRadius: 8 };
    const inside = 116 + 1.5 + 9.5 * 0.78;
    expect(placeInBarLabel({ ...o, splitRadius: 0 })).toBeCloseTo(inside, 5);
    expect(placeInBarLabel({ ...o, splitRadius: 5 })).toBeCloseTo(inside + 3, 5);
  });

  it('never reaches into the rounded bottom of a short bar', () => {
    // A short bar: the purple part is 12 units tall and sits in the rounded bottom; a wide label can't fit cleanly.
    expect(placeInBarLabel({ barTop: 150, barBottom: 176, splitY: 164, lines: [], textW: 24, barW: 29, size: 9.5, barRadius: 8, splitRadius: 5 })).toBeNull();
  });
});
