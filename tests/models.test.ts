import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { importV117 } from '../src/data/importV117';
import { PlanEngine } from '../src/engine/plan';
import { ALL_FIXES, type AppData } from '../src/engine/types';
import { isoDate } from '../src/engine/dates';
import { homeModel, importReminder, monthDetails, timelineModel } from '../src/state/models';
import { historyMatch } from '../src/state/spendingModels';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const raw = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'sample-biweekly.v117.json'), 'utf8'));
const { data } = importV117(raw, '2026-11-06');
const engine = new PlanEngine(data, { today: '2026-11-06', fixes: ALL_FIXES });

describe('home model (sample data, Fri Nov 6 2026)', () => {
  const m = homeModel(engine);
  it('shows what the Bills account and Savings should have today', () => {
    expect(m.billsNow).toBe(196.99);
    expect(m.savingsNow).toBe(3200);
    expect(m.billsBeforeTodaysBills).toBeNull();
  });
  it('current pay period and left to spend', () => {
    expect(m.current.period.startIso).toBe('2026-10-30');
    expect(m.current.period.endIso).toBe('2026-11-12');
    expect(m.current.snapshot.totals.spent).toBe(128.7);
    expect(m.current.snapshot.totals.remaining).toBe(699.8);
    expect(m.current.daysLeft).toBe(7);
    expect(m.lowest).toEqual({ amount: 100, ms: Date.UTC(2026, 10, 12) });
  });
  it('next payday moves', () => {
    const p = m.nextPayday!;
    expect(isoDate(p.ms)).toBe('2026-11-13');
    expect(p.billsMove).toBe(1158.74);
    expect(p.savingsMove).toBe(200);
    expect(p.spending).toBe(491.26);
    expect(p.planned).toBe(340);
    expect(p.free).toBe(151.26);
    expect(p.minimum?.shortBy).toBe(148.74);
    expect(m.daysToPayday).toBe(7);
  });
  it('coming up and alerts', () => {
    expect(m.comingUp.slice(0, 3).map((e) => [isoDate(e.ms), e.title, e.amount, e.billsAfter])).toEqual([
      ['2026-11-09', 'Spotify', -11.99, 185],
      ['2026-11-12', 'Phone', -85, 100],
      ['2026-11-13', 'Payday', 1158.74, 1258.74],
    ]);
    expect(m.alerts.some((a) => a.id === 'min-2026-11-13')).toBe(true);
  });
});

describe('timeline', () => {
  it('groups November by pay period with running balances', () => {
    const groups = timelineModel(engine, '2026-11', 'period', 'activity');
    expect(groups.map((g) => g.key)).toEqual(['2026-10-30_2026-11-12', '2026-11-13_2026-11-26', '2026-11-27_2026-12-10']);
    const first = groups[0];
    expect(first.isCurrent).toBe(true);
    const titles = first.days.flatMap((d) => d.entries.map((e) => `${isoDate(e.ms)} ${e.title} ${e.billsAfter}`));
    expect(titles).toContain('2026-11-01 Rent 361.99');
    expect(titles).toContain('2026-11-12 Phone 100');
    expect(first.days.some((d) => d.isToday && d.entries.length === 0)).toBe(true);
  });
  it('month details', () => {
    const d = monthDetails(engine, '2026-11');
    expect(d.plan.AS2).toBe(1811.99);
    expect(d.plan.TargetCarry).toBe(1726.99);
    expect(d.billsTotal).toBe(2402.48);
    expect(d.startBalance).toBe(1811.99);
    expect(d.endBalance).toBe(1726.99);
  });
});

describe('running balances are continuous and exact', () => {
  for (const name of ['sample-biweekly', 'two-incomes', 'tight-monthly']) {
    it(name, async () => {
      const { importV117: imp } = await import('../src/data/importV117');
      const { entriesForDay, rowAt, monthStartAdjustment } = await import('../src/state/models');
      const { addMonthsKey, monthStartMs, monthEndMs, addDaysMs } = await import('../src/engine/dates');
      const rawF = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', `${name}.v117.json`), 'utf8'));
      const eng = new PlanEngine(imp(rawF, '2026-11-06').data, { today: '2026-11-06', fixes: ALL_FIXES });
      for (let i = -1; i < 13; i++) {
        const mk = addMonthsKey('2026-11', i);
        for (let ms = monthStartMs(mk); ms <= monthEndMs(mk); ms = addDaysMs(ms, 1)) {
          const entries = entriesForDay(eng, ms);
          const row = rowAt(eng, ms)!;
          if (entries.length) expect(entries[entries.length - 1].billsAfter).toBe(row.billsBalanceWorking);
        }
        const first = entriesForDay(eng, monthStartMs(mk));
        const delta = monthStartAdjustment(eng, mk);
        const prevEnd = rowAt(eng, addDaysMs(monthStartMs(mk), -1))!.billsBalanceWorking;
        if (Math.abs(delta) >= 1) {
          expect(first[0].kind).toBe('adjust');
          expect(Math.round((prevEnd + first[0].amount) * 100) / 100).toBe(eng.plan(mk).seedWanted);
        } else {
          expect(first.some((e) => e.kind === 'adjust')).toBe(false);
        }
      }
    });
  }
});

describe('extra income in the Timeline', async () => {
  const { entriesForDay, paydayInfo, rowAt, timelineEntriesForDay } = await import('../src/state/models');
  const { addDaysMs, monthEndMs, monthStartMs, parseISOToMs } = await import('../src/engine/dates');
  const withIncome = () => {
    const d = structuredClone(data);
    d.settings.otherIncomes = [
      { id: 'oi1', name: 'Side gig', amount: 95.5, rule: { type: 'one_time', anchor: '2026-11-18' } },
      // Before December's first payday (Dec 11): the plan counts it with that paycheck.
      { id: 'oi2', name: 'Refund', amount: 40, rule: { type: 'one_time', anchor: '2026-12-02' } },
      { id: 'oi3', name: 'Tips', amount: 25, rule: { type: 'perpay' } },
      // Saved without a date: counted nowhere, shown nowhere, and no date is made up for it.
      { id: 'oi4', name: 'No date', amount: 60, rule: { type: 'one_time' } },
    ];
    return d;
  };
  const eng = new PlanEngine(withIncome(), { today: '2026-11-06', fixes: ALL_FIXES });
  const incomeRows = (mk: '2026-11' | '2026-12') => timelineModel(eng, mk, 'month', 'activity')[0].days
    .flatMap((d) => d.entries.filter((e) => e.kind === 'income').map((e) => [isoDate(e.ms), e.title, e.amount, e.detail]));

  it('shows each one on the day it was received, with where it goes', () => {
    expect(incomeRows('2026-11')).toEqual([
      ['2026-11-13', 'Tips', 25, 'Added to Unassigned · with each paycheck'],
      ['2026-11-18', 'Side gig', 95.5, 'Added to Unassigned'],
      ['2026-11-27', 'Tips', 25, 'Added to Unassigned · with each paycheck'],
    ]);
    expect(incomeRows('2026-12')).toEqual([
      ['2026-12-02', 'Refund', 40, 'Added to Unassigned · counted with your Dec 11 paycheck'],
      ['2026-12-11', 'Tips', 25, 'Added to Unassigned · with each paycheck'],
      ['2026-12-25', 'Tips', 25, 'Added to Unassigned · with each paycheck'],
    ]);
    // After the payday on the same day, and before its bills.
    const nov13 = timelineEntriesForDay(eng, parseISOToMs('2026-11-13'));
    expect(nov13.slice(0, 2).map((e) => e.kind)).toEqual(['payday', 'income']);
  });

  it("doesn't change the Bills account or Savings: every other entry and balance stays exactly the same", () => {
    for (const mk of ['2026-11', '2026-12']) {
      for (let ms = monthStartMs(mk); ms <= monthEndMs(mk); ms = addDaysMs(ms, 1)) {
        const all = timelineEntriesForDay(eng, ms);
        expect(all.filter((e) => e.kind !== 'income')).toEqual(entriesForDay(eng, ms));
        // An income entry leaves the balances where the entry before it left them.
        all.forEach((e, i) => {
          if (e.kind !== 'income' || i === 0) return;
          expect([e.billsAfter, e.savingsAfter]).toEqual([all[i - 1].billsAfter, all[i - 1].savingsAfter]);
        });
        if (all.length) expect(all[all.length - 1].billsAfter).toBe(rowAt(eng, ms)!.billsBalanceWorking);
      }
    }
  });

  it('counts each one once, in the Payday breakdown as before', () => {
    const base = new PlanEngine(data, { today: '2026-11-06', fixes: ALL_FIXES });
    const extra = (e: PlanEngine, iso: string) => paydayInfo(e, parseISOToMs(iso))!.sources.find((s) => s.label === 'Extra income')?.amount ?? 0;
    // The Nov 18 income is in the pay period that starts Nov 13, beside that payday's tips.
    expect(extra(eng, '2026-11-13')).toBe(120.5);
    expect(extra(eng, '2026-11-27')).toBe(25);
    expect(paydayInfo(eng, parseISOToMs('2026-11-13'))!.spending).toBeCloseTo(paydayInfo(base, parseISOToMs('2026-11-13'))!.spending + 25 + 95.5, 2);
    expect(extra(eng, '2026-12-11')).toBe(65);
    // The undated one isn't counted.
    expect(eng.plan('2026-11').otherIncomeTotal).toBe(145.5);
    // Home's Coming up is unchanged: income rows are only in the Timeline.
    expect(homeModel(eng).comingUp.some((e) => e.kind === 'income')).toBe(false);
  });
});

describe('the import reminder', () => {
  const bank = (id: string, lastImportAt: string, lastTxnDate: string) => ({ lastImportAt, lastTxnDate, txns: [{ id, importedAt: lastImportAt }] }) as unknown as AppData['bank'];
  const on = (b: AppData['bank'], iso: string) => importReminder(b, Date.parse(iso));
  it('waits for the next monthly statement after a PDF', () => {
    const pdf = bank('pdf:x:0', '2026-12-02T15:00:00Z', '2026-11-28');
    expect(on(pdf, '2026-12-20')).toBeNull();
    expect(on(pdf, '2027-01-02')).toMatch(/next bank statement/);
  });
  it('comes 8 days after a download, and never before a first import', () => {
    const csv = bank('csv:x:0', '2026-12-02T15:00:00Z', '2026-12-01');
    expect(on(csv, '2026-12-09')).toBeNull();
    expect(on(csv, '2026-12-13')).toMatch(/10 days ago/);
    expect(on({ txns: [] } as unknown as AppData['bank'], '2026-12-13')).toBeNull();
  });
});

describe('searching History', () => {
  const e = { note: 'Kroger run', amount: 45.1, date: '2026-12-10' };
  const finds = (q: string, x = e) => historyMatch(q)(x, 'Groceries');
  it('finds amounts the way they are shown', () => {
    for (const q of ['45.10', '45.1', '$45', '$45.10', '45']) expect(finds(q), q).toBe(true);
    for (const q of ['45.11', '$4', '$5', '$145']) expect(finds(q), q).toBe(false);
    expect(finds('1,200', { ...e, amount: 1200 })).toBe(true);
    expect(finds('$1,200.50', { ...e, amount: -1200.5 })).toBe(true);
  });
  it('finds dates', () => {
    for (const q of ['dec 10', 'December', 'Dec 10, 2026', '12/10', '12/10/26', '2026-12-10', '2026-12']) expect(finds(q), q).toBe(true);
    for (const q of ['dec 1', 'nov 10', 'dec 10 2025', '12/11', '10/12']) expect(finds(q), q).toBe(false);
  });
  it('still finds words, and shows everything without a search', () => {
    for (const q of ['kroger', 'grocer', '', '  ']) expect(finds(q), q).toBe(true);
    expect(finds('walmart')).toBe(false);
  });
});
