import { describe, expect, it } from 'vitest';
import { makeDefaultData } from '../src/data/defaults';
import { makeBackupText, parseImportText } from '../src/data/backup';
import { upgradeData } from '../src/data/upgrade';
import { addMonthsKey, isoDate, parseISOToMs } from '../src/engine/dates';
import {
  allowedDays, applyChange, buildSearch, chooseOptions, comparePrimary, cycleStart, describeDays, measure, MIN_GAIN, optimize, optItems,
  payPeriodBills, pendingSwitches, pinches, planChange, recommendationData, reserveFunding, reserveStartMonth, setAsideIn, shortfall, switchCheck, timingGain, totalWith,
  undoChange, withPlan, worthChanging,
} from '../src/engine/billOpt';
import { round2 } from '../src/engine/money';
import { catchUpAutoPay, debtBillsForMonth, missedDueDates, nextDueFor, payoffSchedule } from '../src/engine/loans';
import { PlanEngine, transferMath } from '../src/engine/plan';
import { occurrencesForMonth } from '../src/engine/schedule';
import { ALL_FIXES, type AppData, type Debt } from '../src/engine/types';
import { monthStartAdjustment } from '../src/state/models';

const TODAY = '2026-12-01';

/** Synthetic data shaped like a real setup: paid the 13th and 29th, a car loan due the 25th, weekly childcare. */
function data(): AppData {
  const d = makeDefaultData(TODAY);
  d.settings.pay = { ...d.settings.pay, frequency: 'semimonthly', semimonthlyDom1: 13, semimonthlyDom2: 29, paycheckCap: 2400 };
  d.settings.cushion = 10;
  d.settings.savings = { ...d.settings.savings, monthlyGoal: 200 };
  d.settings.pocket = { minimumSurvival: 300, thresholdMode: 'net' };
  d.extras = [
    { id: 'groc', name: 'Groceries', amount: 200, rule: { type: 'perpay' } },
    { id: 'gas', name: 'Gas', amount: 60, rule: { type: 'perpay' } },
  ];
  d.order.extras = ['groc', 'gas'];
  d.bills = [
    { id: 'rent', name: 'Rent', amount: 900, rule: { type: 'monthly_dom', dom: 1 } },
    { id: 'phone', name: 'Phone', amount: 70, rule: { type: 'monthly_dom', dom: 5 } },
    { id: 'net', name: 'Internet', amount: 60, rule: { type: 'monthly_dom', dom: 11 } },
    { id: 'stream', name: 'Streaming', amount: 15, rule: { type: 'monthly_dom', dom: 18 } },
    { id: 'gym', name: 'Gym', amount: 25, rule: { type: 'monthly_dom', dom: 20 } },
    { id: 'ins', name: 'Insurance', amount: 110, rule: { type: 'monthly_dom', dom: 21 } },
    { id: 'kids', name: 'Childcare', amount: 180, rule: { type: 'weekly_dow', dow: 1 } },
    { id: 'power', name: 'Power', amount: 120, rule: { type: 'monthly_dom', dom: 31 }, amountType: 'variable' },
  ];
  d.order.bills = d.bills.map((b) => b.id);
  const car: Debt = {
    id: 'car', name: 'Car loan', balance: 20000, originalBalance: 30000, apr: 6, minPayment: 700, extraPayment: 400, dueDay: 25, priority: 1,
    interestStartDate: '2026-01-01', autoPay: true, autoPaidThrough: TODAY,
    payments: [{ id: 'p1', date: '2026-11-25', amount: 1100, principal: 1000, interest: 100, balanceBefore: 21000, balanceAfter: 20000, note: '', createdAt: '2026-11-25T12:00:00Z', auto: true }],
  };
  d.debts = [car];
  return d;
}
const engine = (d: AppData, today = TODAY) => new PlanEngine(d, { today, fixes: ALL_FIXES });
const days = (d: AppData, id: string, mk: string) => [...occurrencesForMonth(mk, d.bills.filter((b) => b.id === id), d.settings).keys()].map((ms) => isoDate(ms));
const plain = (v: unknown) => JSON.stringify(v, (_k, x) => (x instanceof Map ? [...x.entries()] : x));

describe('confirmed due-date changes in the plan', () => {
  it('a bill keeps its old day until the switch and the new day after, with no payment doubled or skipped', () => {
    const later = data();
    const ins = later.bills.find((b) => b.id === 'ins')!;
    ins.dateChange = { was: { type: 'monthly_dom', dom: 21 }, from: '2026-12-21', to: '2027-01-02' };
    ins.rule = { type: 'monthly_dom', dom: 2 };
    expect(days(later, 'ins', '2026-11')).toEqual(['2026-11-21']);
    expect(days(later, 'ins', '2026-12')).toEqual([]); // the Dec 21 payment is made on Jan 2
    expect(days(later, 'ins', '2027-01')).toEqual(['2027-01-02']);
    expect(days(later, 'ins', '2027-02')).toEqual(['2027-02-02']);

    const earlier = data();
    const e2 = earlier.bills.find((b) => b.id === 'ins')!;
    e2.dateChange = { was: { type: 'monthly_dom', dom: 21 }, from: '2027-01-21', to: '2027-01-02' };
    e2.rule = { type: 'monthly_dom', dom: 2 };
    expect(days(earlier, 'ins', '2026-12')).toEqual(['2026-12-21']);
    expect(days(earlier, 'ins', '2027-01')).toEqual(['2027-01-02']); // the Jan 21 payment is made on Jan 2
  });

  it('ignores a broken change and leaves bills without one exactly as before', () => {
    const before = data();
    const broken = data();
    broken.bills[3] = { ...broken.bills[3], dateChange: { was: { type: 'monthly_dom', dom: 9 }, from: 'soon', to: '2027-01-02' } };
    for (const mk of ['2026-12', '2027-01', '2027-06']) expect(plain(engine(broken).plan(mk).rows)).toBe(plain(engine(before).plan(mk).rows));
  });

  it("a loan's due dates follow its switch: schedule, plan, automatic payments and missed-payment checks", () => {
    const d = data();
    const car = d.debts[0];
    const was = payoffSchedule(car, TODAY);
    car.dueChange = { wasDay: 25, from: '2026-12-25', to: '2027-01-01' };
    car.dueDay = 1;
    expect(nextDueFor(car, '2026-11-25', TODAY)).toBe('2027-01-01');
    expect(nextDueFor(car, '2027-01-01', TODAY)).toBe('2027-02-01');
    const now = payoffSchedule(car, TODAY);
    expect(now.payments[0].dueIso).toBe('2027-01-01');
    expect(now.payments[1].dueIso).toBe('2027-02-01');
    // Daily interest runs Nov 25 → Jan 1 for the first payment, so it costs a little more than paying on Dec 25.
    expect(now.payments[0].interest).toBeGreaterThan(was.payments[0].interest);
    expect(debtBillsForMonth('2026-12', [car], TODAY, ALL_FIXES)).toEqual([]);
    expect(debtBillsForMonth('2027-01', [car], TODAY, ALL_FIXES).map((b) => b.rule.anchor)).toEqual(['2027-01-01']);
    // Weeks later: the automatic payment lands on the new day and the longer gap isn't a missed payment.
    const later = catchUpAutoPay(car, '2027-01-05', '2027-01-05T12:00:00Z');
    expect(later.applied.map((p) => p.date)).toEqual(['2027-01-01']);
    expect(missedDueDates(later.debt, '2027-01-05')).toEqual([]);
  });

  it('a loan that switches earlier pays both in the month it switches', () => {
    const car = data().debts[0];
    car.dueChange = { wasDay: 25, from: '2027-01-25', to: '2027-01-01' };
    car.dueDay = 1;
    expect(debtBillsForMonth('2026-12', [car], TODAY, ALL_FIXES).map((b) => b.rule.anchor)).toEqual(['2026-12-25']);
    expect(debtBillsForMonth('2027-01', [car], TODAY, ALL_FIXES).map((b) => b.rule.anchor)).toEqual(['2027-01-01']);
    expect(debtBillsForMonth('2027-02', [car], TODAY, ALL_FIXES).map((b) => b.rule.anchor)).toEqual(['2027-02-01']);
  });
});

describe('smoothing reserve', () => {
  it('sits on top of what each month needs from its start month on, and evens out the Bills move', () => {
    const d = data();
    const before = engine(d);
    expect(before.plan('2026-12').billsPerPaycheck).toBeGreaterThan(before.plan('2026-12').nominalBillsPerPaycheck);
    const r = data();
    r.settings.reserve = { amount: 400, from: '2026-12' };
    const after = engine(r);
    expect(after.core('2026-11').AS2).toBe(before.core('2026-11').AS2);
    expect(after.core('2026-12').AS2).toBe(before.core('2026-12').AS2 + 400);
    for (let i = 0; i < 12; i++) {
      const p = after.plan(addMonthsKey('2026-12', i));
      expect(p.billsPerPaycheck).toBe(p.nominalBillsPerPaycheck);
      expect(p.lowestBillsBal).toBeGreaterThanOrEqual(r.settings.cushion);
      expect(p.extraFunding).toBeCloseTo(0, 6);
    }
    // It's set aside on the 1st it starts (less extra to move out that day), never charged to last month's paychecks.
    expect(monthStartAdjustment(after, '2026-12')).toBe(Math.round((monthStartAdjustment(before, '2026-12') + 400) * 100) / 100);
    expect(plain(after.plan('2026-11'))).toBe(plain(before.plan('2026-11')));
    // Starting next month instead: this month's paychecks don't change; next month's 1st sets it aside.
    const next = data();
    next.settings.reserve = { amount: 400, from: '2027-01' };
    const en = engine(next);
    expect(plain(en.plan('2026-12'))).toBe(plain(before.plan('2026-12')));
    expect(monthStartAdjustment(en, '2027-01')).toBe(Math.round((monthStartAdjustment(before, '2027-01') + 400) * 100) / 100);
  });

  it('changes nothing when it is off', () => {
    const d = data();
    const off = data();
    off.settings.reserve = { amount: 0, from: '2026-12' };
    for (const mk of ['2026-12', '2027-05']) expect(plain(engine(off).plan(mk).rows)).toBe(plain(engine(d).plan(mk).rows));
  });
});

describe('transfer math', () => {
  it('moves an even share unless a bill due before the second paycheck needs more', () => {
    const dayBills = new Array<number>(30).fill(0);
    const isPay = new Array<boolean>(30).fill(false);
    isPay[12] = true; isPay[28] = true;
    dayBills[0] = 500; dayBills[24] = 900;
    // An even share is (1400 of bills + 510 to carry − 510 already there) ÷ 2 = 700, but 900 is due before the second payday.
    const tm = transferMath({ dayBills, isPay, N: 2, AS2: 510, TargetCarry: 510, TB1: 1400, cushion: 10, maxBills: 5000 });
    expect(tm.nominal).toBe(700);
    expect(tm.minForCushion).toBe(900);
    expect(tm.billsPerPaycheck).toBe(900);
    expect(tm.extraFunding).toBeCloseTo(0, 6);
    // A paycheck too small to move it means money has to be there at the start.
    expect(transferMath({ dayBills, isPay, N: 2, AS2: 510, TargetCarry: 510, TB1: 1400, cushion: 10, maxBills: 600 }).extraFunding).toBe(300);
  });
});

describe('Bill Optimization', () => {
  it('lists every bill and loan, and only monthly ones you have not locked can move, to the days you allow', () => {
    const d = data();
    d.bills.find((b) => b.id === 'rent')!.dueFlex = { fixed: true };
    d.bills.find((b) => b.id === 'gym')!.dueFlex = { from: 25, to: 3 };
    const items = optItems(d, TODAY);
    const by = (k: string) => items.find((i) => i.key === k)!;
    expect(by('bill:rent')).toMatchObject({ movable: false, reason: 'fixed' });
    expect(by('bill:kids')).toMatchObject({ movable: false, reason: 'not-monthly' });
    expect(by('bill:gym').days).toEqual([1, 2, 3, 25, 26, 27, 28, 29, 30, 31]);
    expect(by('loan:car')).toMatchObject({ movable: true, day: 25, amount: 1100 });
    expect(by('bill:ins').days).toHaveLength(30); // any day except the 21st it's on now
    expect(allowedDays()).toHaveLength(31);
    expect(allowedDays({ from: 30, to: 2 })).toEqual([1, 2, 30, 31]);
  });

  it('switches in the same pay cycle, far enough ahead to arrange', () => {
    const d = data();
    const car = optItems(d, TODAY).find((i) => i.key === 'loan:car')!;
    expect(cycleStart('2026-12-25', d.settings)).toBe('2026-12-13');
    expect(cycleStart('2027-01-05', d.settings)).toBe('2026-12-13');
    expect(planChange(d, car, 1, TODAY)).toMatchObject({ from: '2026-12-25', to: '2027-01-01', shift: 7 });
    expect(planChange(d, car, 14, TODAY)).toMatchObject({ from: '2026-12-25', to: '2026-12-14', shift: -11 });
    // Phone is due Dec 5, too soon to change: it starts with January's payment.
    const phone = optItems(d, TODAY).find((i) => i.key === 'bill:phone')!;
    expect(planChange(d, phone, 2, TODAY)).toMatchObject({ from: '2027-01-05', to: '2027-01-02', shift: -3 });
  });

  it("finds the bill that forces the extra Bills move and moves it where both paychecks share it", () => {
    const d = data();
    const before = measure(d, TODAY, 12);
    expect(before.released).toBeGreaterThan(0);
    const o = optimize(d, TODAY, 12);
    const best = o.recommendations.find((r) => r.kind === 'best')!;
    expect(best.changes).toHaveLength(1);
    const c = best.changes[0];
    expect(c).toMatchObject({ key: 'loan:car', fromDay: 25, from: '2026-12-25' });
    // Any day from the 29th to the 12th works the same. The 2nd is suggested: the earliest that isn't on or right after a
    // payday in any month (a Feb 28 payday puts the 1st right after one). The 29th costs less interest and is offered too.
    expect(c.okDays).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 29, 30, 31]);
    expect(c).toMatchObject({ toDay: 2, to: '2027-01-02', shift: 8, tight: 0 });
    expect(c.cost).toBeGreaterThan(0); // eight more days of daily interest, once
    expect(c.cheaper).toMatchObject({ day: 29, to: '2026-12-29' });
    const after = measure(recommendationData(d, best), TODAY, 12);
    expect(after.unassignedMin).toBeGreaterThan(before.unassignedMin);
    expect(after.below).toBe(0);
    expect(before.below).toBeGreaterThan(0);
    expect(after.released).toBeLessThan(0.05);
    expect(after.added).toBe(0);
    for (const p of after.periods) expect(p.billsMove).toBe(engine(recommendationData(d, best)).plan(p.mk).nominalBillsPerPaycheck);
  });

  it('never counts money twice: dates only move it from the 1st to payday (loan interest is the only real cost)', () => {
    const d = data();
    const o12 = optimize(d, TODAY, 12);
    const best = o12.recommendations.find((r) => r.kind === 'best')!;
    const total = (m: ReturnType<typeof measure>) => m.unassignedTotal + m.released - m.added;
    // The loan is still being paid off after 12 months, so the same money just arrives sooner.
    expect(total(measure(recommendationData(d, best), TODAY, 12))).toBeCloseTo(total(measure(d, TODAY, 12)), 1);
    // Over 24 months the loan is paid off, and the switch's extra interest shows up as exactly that much less.
    const b24 = measure(d, TODAY, 24), a24 = measure(recommendationData(d, best), TODAY, 24);
    expect(total(a24) - total(b24)).toBeCloseTo(-best.changes[0].cost, 0);
  });

  it('respects locked bills and allowed days', () => {
    const d = data();
    d.debts[0].dueFlex = { fixed: true };
    d.bills.find((b) => b.id === 'ins')!.dueFlex = { from: 29, to: 3 };
    const o = optimize(d, TODAY, 12);
    for (const r of o.recommendations) {
      for (const c of r.changes) {
        expect(c.key).not.toBe('loan:car');
        const item = o.items.find((i) => i.key === c.key)!;
        expect(item.days).toContain(c.toDay);
        for (const ok of c.okDays) expect(item.days).toContain(ok);
      }
    }
    const ins = o.recommendations.flatMap((r) => r.changes).find((c) => c.key === 'bill:ins');
    if (ins) expect([1, 2, 3, 29, 30, 31]).toContain(ins.toDay);
  });

  it('offers a reserve that needs no calls: every move becomes the even share, built from money already coming back', () => {
    const d = data();
    const o = optimize(d, TODAY, 12);
    const rec = o.recommendations.find((r) => r.kind === 'reserve')!;
    expect(rec.reserve).toEqual({ amount: o.reserveNeeded, from: '2026-12' });
    expect(rec.reserve!.amount % 10).toBe(0);
    const after = recommendationData(d, rec);
    const e = engine(after);
    for (let i = 0; i < 12; i++) {
      const p = e.plan(addMonthsKey('2026-12', i));
      expect(p.billsPerPaycheck).toBe(p.nominalBillsPerPaycheck);
      expect(p.lowestBillsBal).toBeGreaterThanOrEqual(10);
    }
    const m = measure(after, TODAY, 12);
    expect(m.added).toBe(0);
    expect(m.released).toBeLessThan(0.05);
    expect(m.unassignedMin).toBeGreaterThan(measure(d, TODAY, 12).unassignedMin);
    // When nothing can move, it's the only suggestion.
    const locked = data();
    for (const b of locked.bills) b.dueFlex = { fixed: true };
    locked.debts[0].dueFlex = { fixed: true };
    expect(optimize(locked, TODAY, 12).recommendations.map((r) => r.kind)).toEqual(['reserve']);
  });

  it('suggests nothing when the bills are already spread well', () => {
    const d = data();
    d.debts[0].dueDay = 2;
    d.debts[0].payments[0].date = '2026-11-02';
    const o = optimize(d, TODAY, 12);
    expect(o.recommendations).toEqual([]);
    expect(o.reserveNeeded).toBe(0);
    expect(pinches(d, TODAY, 12)).toEqual([]);
  });

  it("the search's numbers are the plan engine's numbers, for any arrangement", () => {
    const d = data();
    let seed = 7;
    const rnd = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
    for (const months of [12, 24]) {
      const s = buildSearch(d, TODAY, months);
      const check = (choice: number[], reserve?: number) => {
        const changes = choice.flatMap((k, i) => (k ? [s.items[i].options[k].change!] : []));
        const res = reserve != null ? { amount: reserve, from: s.frames[s.reserveFrom].mk } : undefined;
        const m = measure(withPlan(d, changes, res), TODAY, months);
        const sc = s.score(choice, reserve);
        expect(sc.min).toBe(m.unassignedMin);
        expect(sc.below).toBe(m.below);
        expect(sc.released).toBeCloseTo(m.released, 2);
        expect(sc.sorted).toEqual(m.periods.map((p) => p.unassigned).sort((a, b) => a - b));
      };
      check(s.keep);
      for (let t = 0; t < 12; t++) check(s.items.map((it) => (rnd() < 0.4 ? Math.floor(rnd() * it.bestAllowed) : 0)));
      check(s.keep, 250);
    }
  });

  it('keeps the equal-transfer model: both paychecks in a month move the same amount, and months can still differ', () => {
    const d = data();
    // Every payday's Bills move in every month, as the plan's own rows record it.
    const movesByMonth = (x: AppData) => {
      const e = engine(x);
      return Array.from({ length: 24 }, (_, i) => e.plan(addMonthsKey('2026-12', i)).rows.filter((r) => r.isPayday).map((r) => r.transferIn));
    };
    const equalWithin = (x: AppData) => movesByMonth(x).every((m) => m.length > 0 && m.every((v) => v === m[0]));
    expect(equalWithin(d)).toBe(true);
    expect(measure(d, TODAY, 24).equalMoves).toBe(true);
    const locked = data();
    locked.debts[0].dueFlex = { fixed: true };
    for (const x of [d, locked]) {
      for (const months of [12, 24]) {
        for (const r of optimize(x, TODAY, months).recommendations) {
          const after = recommendationData(x, r);
          expect(equalWithin(after)).toBe(true);
          expect(measure(after, TODAY, months).equalMoves).toBe(true);
        }
      }
    }
    // Any arrangement the search can reach keeps it too.
    const s = buildSearch(d, TODAY, 12);
    let seed = 11;
    const rnd = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
    for (let t = 0; t < 10; t++) {
      const changes = s.items.flatMap((it) => { const k = Math.floor(rnd() * it.bestAllowed); return k ? [it.options[k].change!] : []; });
      expect(equalWithin(withPlan(d, changes))).toBe(true);
    }
    // Dates aren't used to flatten months: a month with five Mondays of childcare still moves more than one with four.
    const best = recommendationData(d, optimize(d, TODAY, 12).recommendations.find((r) => r.kind === 'best')!);
    expect(new Set(movesByMonth(best).map((m) => m[0])).size).toBeGreaterThan(1);
  });

  it('checks each switch: one payment per pay cycle, and the one longer gap', () => {
    const d = data();
    const best = optimize(d, TODAY, 12).recommendations.find((r) => r.kind === 'best')!;
    const after = recommendationData(d, best);
    const chk = switchCheck(d, after, best.changes[0], TODAY, 12);
    expect(chk).toMatchObject({ sameCount: true, off: [], lastOld: null, firstNew: '2027-01-02' });
    // A switch that pays twice in one cycle is caught.
    const early = { key: 'loan:car', kind: 'loan' as const, id: 'car', name: 'Car loan', fromDay: 25, toDay: 1, from: '2027-01-25', to: '2027-01-01', shift: -24 };
    const twice = withPlan(d, [early]);
    const bad = switchCheck(d, twice, early, TODAY, 12);
    expect(bad.sameCount).toBe(false);
    expect(bad.off[0]).toMatchObject({ cycle: '2026-12-13', before: 1, after: 2 });
    expect(bad.lastOld).toBe('2026-12-25');
    expect(bad.gap).toBe(7);
  });

  it('applies and undoes a change exactly, moving one-time amounts with their payments', () => {
    const d = data();
    const power = d.bills.find((b) => b.id === 'power')!;
    power.overrides = { '2026-12-31': 150, '2027-01-31': 135 };
    const item = optItems(d, TODAY).find((i) => i.key === 'bill:power')!;
    const c = planChange(d, item, 3, TODAY);
    expect(c).toMatchObject({ from: '2026-12-31', to: '2027-01-03' });
    const copy = withPlan(d, [c]);
    expect(d.bills.find((b) => b.id === 'power')!.rule.dom).toBe(31); // the original isn't touched
    const moved = copy.bills.find((b) => b.id === 'power')!;
    expect(moved.overrides).toEqual({ '2027-01-03': 150, '2027-02-03': 135 });
    expect(pendingSwitches(copy, TODAY)).toEqual([{ key: 'bill:power', kind: 'bill', id: 'power', name: 'Power', fromDay: 31, toDay: 3, from: '2026-12-31', to: '2027-01-03' }]);
    expect(undoChange(copy, 'bill', 'power')).toBe(true);
    expect(copy.bills.find((b) => b.id === 'power')).toEqual(d.bills.find((b) => b.id === 'power'));
    const loanCopy = withPlan(d, [planChange(d, optItems(d, TODAY).find((i) => i.key === 'loan:car')!, 3, TODAY)]);
    expect(loanCopy.debts[0]).toMatchObject({ dueDay: 3, dueChange: { wasDay: 25, from: '2026-12-25', to: '2027-01-03' } });
    expect(undoChange(loanCopy, 'loan', 'car')).toBe(true);
    expect(loanCopy.debts[0]).toEqual(d.debts[0]);
    expect(applyChange(d, { kind: 'bill', id: 'kids', toDay: 3, from: '2026-12-07', to: '2026-12-03' })).toBe(false);
  });

  it('shows how bills fall on each payday and why the move goes up', () => {
    const d = data();
    const periods = payPeriodBills(d, TODAY, 4);
    expect(periods.map((p) => isoDate(p.start))).toEqual(['2026-12-13', '2026-12-29', '2027-01-13', '2027-01-29']);
    const dec13 = periods[0];
    expect(dec13.bills[0]).toMatchObject({ name: 'Car loan', amount: 1100, id: 'loan:car' });
    expect(dec13.move).toBe(dec13.billsDue);
    expect(dec13.move).toBeGreaterThan(dec13.evenShare);
    // What the paychecks moved beyond the cycle's bills comes back on Jan 1, in the next pay period.
    expect(periods[1].handBack).toBeGreaterThan(0);
    expect(periods[0].handBack).toBe(0);
    const p = pinches(d, TODAY, 12);
    expect(p[0]).toMatchObject({ mk: '2026-12', from: parseISOToMs('2026-12-13'), through: parseISOToMs('2026-12-28'), paychecks: 1 });
    expect(p[0].top[0]).toMatchObject({ name: 'Car loan', amount: 1100 });
    expect(p[0].extra).toBe(Math.round((p[0].move - p[0].evenShare) * 100) / 100);
  });

  it('starts a reserve this month only while its first payday is still ahead', () => {
    expect(reserveStartMonth(data(), '2026-12-01')).toBe('2026-12');
    expect(reserveStartMonth(data(), '2026-12-13')).toBe('2027-01');
  });

  it('describes allowed days briefly', () => {
    expect(describeDays([1, 2, 3, 4, 5])).toBe('the 1st–5th');
    expect(describeDays([29, 30, 31, 1, 2, 12])).toBe('the 29th–2nd or 12th');
    expect(describeDays([3])).toBe('the 3rd');
    expect(describeDays([5, 9, 20, 21, 22])).toBe('the 5th, 9th or 20th–22nd');
  });

  it('ranks shortfalls first, then the lowest paycheck, then the Safety net, then the rest', () => {
    const base = { adds: 0, min: 100, below: 1, sorted: [100, 200], released: 50, changes: 1, cost: 0, tight: 0, shift: 0 };
    expect(comparePrimary({ ...base, adds: 5, min: 500 }, base)).toBeGreaterThan(0);
    expect(comparePrimary({ ...base, min: 150, below: 3 }, base)).toBeLessThan(0);
    expect(comparePrimary({ ...base, min: 100.5, below: 0 }, base)).toBeLessThan(0);
    expect(comparePrimary({ ...base, sorted: [100, 250] }, base)).toBeLessThan(0);
    expect(comparePrimary({ ...base, released: 10 }, base)).toBeLessThan(0);
    expect(comparePrimary({ ...base, released: 48 }, base)).toBe(0);
  });
});

describe('saving and loading', () => {
  it('keeps due-date changes, limits and the reserve through backups, and drops broken ones', () => {
    const d = data();
    const c = planChange(d, optItems(d, TODAY).find((i) => i.key === 'loan:car')!, 1, TODAY);
    const x = withPlan(d, [c], { amount: 300, from: '2026-12' });
    x.bills[0].dueFlex = { fixed: true };
    x.bills[1].dueFlex = { from: 28, to: 4 };
    x.prefs.billOptMonths = 24;
    const back = parseImportText(makeBackupText(x), TODAY).data;
    expect(back.debts[0]).toMatchObject({ dueDay: 1, dueChange: { wasDay: 25, from: '2026-12-25', to: '2027-01-01' } });
    expect(back.settings.reserve).toEqual({ amount: 300, from: '2026-12' });
    expect(back.bills[0].dueFlex).toEqual({ fixed: true });
    expect(back.bills[1].dueFlex).toEqual({ from: 28, to: 4 });
    expect(back.prefs.billOptMonths).toBe(24);
    const raw = JSON.parse(JSON.stringify(x));
    raw.debts[0].dueChange = { wasDay: 'x', from: '2026-12-25', to: '2027-01-01' };
    raw.bills[0].dueFlex = { fixed: 'yes', from: 0, to: 40 };
    raw.bills[2].dateChange = { was: null, from: '2026-12-11', to: '2027-01-02' };
    raw.settings.reserve = { amount: -5, from: '2026-12' };
    raw.prefs.billOptMonths = 6;
    const loaded = upgradeData(raw, TODAY);
    expect(loaded.debts[0].dueChange).toBeUndefined();
    expect(loaded.bills[0].dueFlex).toBeUndefined();
    expect(loaded.bills[2].dateChange).toBeUndefined();
    expect(loaded.settings.reserve).toBeUndefined();
    expect(loaded.prefs.billOptMonths).toBeUndefined();
  });
});

describe('what Bill Optimization recommends', () => {
  it("doesn't suggest a change worth less than $10 a paycheck", () => {
    const d = data();
    d.settings.pocket.minimumSurvival = 0;
    // A car payment of $832 is just $6 over an even share in the months it overlaps three childcare Mondays.
    d.debts[0].minPayment = 432;
    const p = pinches(d, TODAY, 12);
    expect(p.length).toBeGreaterThan(0);
    expect(Math.max(...p.map((x) => x.extra))).toBeLessThan(MIN_GAIN);
    const o = optimize(d, TODAY, 12);
    expect(o.recommendations).toEqual([]);
    expect(chooseOptions(o.recommendations)).toEqual({ primary: null, alternatives: [], others: [] });
  });

  it('recommends the most practical of the options that do best, and shows the others that do as well', () => {
    const same = chooseOptions(optimize(data(), TODAY, 12).recommendations);
    // One call and nothing set aside beats one reserve of a few hundred dollars for the same result.
    expect(same.primary?.kind).toBe('best');
    expect(same.primary?.changes.map((c) => c.key)).toEqual(['loan:car']);
    expect(same.alternatives).toEqual([{ rec: expect.objectContaining({ kind: 'reserve' }), relation: 'same' }]);
    const partial = data();
    partial.debts[0].dueFlex = { fixed: true };
    partial.bills.find((b) => b.id === 'ins')!.dueFlex = { fixed: true };
    // Only small bills can move, and they can't cover it all: the reserve does better, with no calls, so it's recommended.
    // The bills plus a smaller reserve do as well; the bills alone fall short and wait under More options.
    const p = chooseOptions(optimize(partial, TODAY, 12).recommendations);
    expect(p.primary?.kind).toBe('reserve');
    expect(p.alternatives).toEqual([{ rec: expect.objectContaining({ kind: 'hybrid' }), relation: 'same' }]);
    const alone = p.others.find((o) => o.rec.kind === 'best')!;
    expect(alone.relation).toBe('less');
    expect(alone.rec.changes.every((c) => ['bill:gym', 'bill:stream'].includes(c.key))).toBe(true);
    // Nothing can move: the reserve is the recommendation itself.
    const locked = data();
    for (const b of locked.bills) b.dueFlex = { fixed: true };
    locked.debts[0].dueFlex = { fixed: true };
    const l = chooseOptions(optimize(locked, TODAY, 12).recommendations);
    expect(l.primary?.kind).toBe('reserve');
    expect(l.alternatives).toEqual([]);
  });

  it('says where a reserve comes from on the 1st it starts', () => {
    const d = data();
    const o = optimize(d, TODAY, 12);
    const rec = o.recommendations.find((r) => r.kind === 'reserve')!;
    const now = measure(d, TODAY, 12), after = measure(recommendationData(d, rec), TODAY, 12);
    const f = reserveFunding(now, after, rec.reserve!);
    expect(f.on).toBe('2026-12-01');
    // Whatever the extra handed back that day doesn't cover is added; whatever's left over is still yours.
    expect(round2(f.fromExtra + f.add)).toBe(rec.reserve!.amount);
    expect(round2(f.extra - f.fromExtra)).toBe(f.left);
    // Starting next month instead, it comes from next month's 1st.
    const next = { amount: rec.reserve!.amount, from: '2027-01' };
    const f2 = reserveFunding(now, measure(withPlan(d, [], next), TODAY, 12), next);
    expect(f2.on).toBe('2027-01-01');
    expect(round2(f2.fromExtra + f2.add)).toBe(next.amount);
  });

  it("doesn't count money set aside for a reserve as a shortfall, or as money lost", () => {
    const d = data();
    const now = measure(d, TODAY, 12);
    // Starting this month, it's set aside today, before the months counted: nothing to separate out.
    const rec = optimize(d, TODAY, 12).recommendations.find((r) => r.kind === 'reserve')!;
    const here = measure(recommendationData(d, rec), TODAY, 12);
    expect(setAsideIn(now, here, rec.reserve)).toEqual({ kept: 0, add: 0 });
    expect(shortfall(now, here, rec.reserve)).toBe(0);
    expect(totalWith(now, here, rec.reserve)).toBeCloseTo(totalWith(now, now), 2);
    // Starting next month, its 1st falls inside the months counted. A reserve bigger than what Bills returns that day needs
    // money moved in; that isn't a bill that needed money, and the money is still yours: the totals stay the same.
    const next = { amount: 1000, from: '2027-01' };
    const later = measure(withPlan(d, [], next), TODAY, 12);
    const p = setAsideIn(now, later, next);
    expect(round2(p.kept + p.add)).toBe(next.amount);
    expect(p.add).toBeGreaterThan(0);
    expect(later.added).toBeGreaterThan(now.added);
    expect(shortfall(now, later, next)).toBe(now.added);
    expect(totalWith(now, later, next)).toBeCloseTo(totalWith(now, now), 2);
  });
});

describe('how thoroughly it searches', () => {
  /** Every combination of every real option (no pruning), for comparing with the optimizer. */
  const bruteForce = (d: AppData, months = 12) => {
    const s = buildSearch(d, TODAY, months);
    const choice = s.keep.slice();
    let best: { score: ReturnType<typeof s.score>; choice: number[] } | null = null;
    const rec = (k: number) => {
      if (k === s.items.length) {
        const sc = s.score(choice);
        if (!best || comparePrimary(sc, best.score) < 0) best = { score: sc, choice: choice.slice() };
        return;
      }
      for (let o = 0; o < s.items[k].bestAllowed; o++) { choice[k] = o; rec(k + 1); }
      choice[k] = 0;
    };
    rec(0);
    return best!;
  };
  /** Only these bills (and maybe the loan) can move. */
  const only = (d: AppData, ids: string[], loan = false) => {
    for (const b of d.bills) if (!ids.includes(b.id)) b.dueFlex = { fixed: true };
    if (!loan) d.debts[0].dueFlex = { fixed: true };
    return d;
  };

  it('checks every combination when it can, and that matches trying every option of every bill', () => {
    const d = only(data(), ['stream', 'gym', 'ins'], true);
    const o = optimize(d, TODAY, 12);
    expect(o.status).toMatchObject({ method: 'exact', optimal: true });
    expect(o.status.evaluated).toBeGreaterThan(0);
    const bf = bruteForce(d);
    const all = o.recommendations.find((r) => r.kind === 'all') ?? o.recommendations.find((r) => r.kind === 'best')!;
    expect(comparePrimary(all.score, bf.score)).toBe(0);
    // Nothing beats the upper bound, and the result reaches it.
    expect(comparePrimary(bf.score, o.status.bound)).toBeGreaterThanOrEqual(0);
    expect(comparePrimary(all.score, o.status.bound)).toBe(0);
  });

  it('falls back to a step-by-step search for big problems and still proves the best when it reaches the bound', () => {
    const d = data();
    const exact = optimize(d, TODAY, 12);
    const step = optimize(d, TODAY, 12, { exactLimit: 1 });
    expect(step.status.method).toBe('search');
    expect(step.status.optimal).toBe(true);
    const pick = (o: typeof exact) => o.recommendations.find((r) => r.kind === 'best')!;
    expect(pick(step).changes.map((c) => [c.key, c.toDay])).toEqual(pick(exact).changes.map((c) => [c.key, c.toDay]));
    expect(comparePrimary(pick(step).score, pick(exact).score)).toBe(0);
  });

  it('applies the $10 threshold to the changes left out all together, not one bill at a time', () => {
    // Two small bills move the paychecks less than $10 each, but more than $10 together: both are suggested.
    const both = only(data(), ['stream', 'gym']);
    both.settings.pocket.minimumSurvival = 0;
    both.bills.find((b) => b.id === 'stream')!.amount = 8;
    both.bills.find((b) => b.id === 'gym')!.amount = 7;
    const o = optimize(both, TODAY, 12);
    const best = o.recommendations.find((r) => r.kind === 'best')!;
    expect(best.changes.map((c) => c.key).sort()).toEqual(['bill:gym', 'bill:stream']);
    for (const c of best.changes) expect(c.effect.min).toBeLessThan(MIN_GAIN);
    // Together they add less than $10: neither is suggested, and that's what it says.
    const small = only(data(), ['stream', 'gym']);
    small.settings.pocket.minimumSurvival = 0;
    small.bills.find((b) => b.id === 'stream')!.amount = 4;
    small.bills.find((b) => b.id === 'gym')!.amount = 3;
    const o2 = optimize(small, TODAY, 12);
    expect(o2.recommendations.filter((r) => r.kind !== 'reserve')).toEqual([]);
    expect(o2.status.belowThreshold).toBe(true);
    // A small extra change on top of a big one is left out, and reported as left out.
    const extra = data();
    extra.settings.pocket.minimumSurvival = 0;
    extra.bills.push({ id: 'tiny', name: 'Tiny', amount: 3, rule: { type: 'monthly_dom', dom: 22 } });
    extra.debts[0].minPayment = 1240; // a bigger car payment, so the tiny bill would still matter a little after it moves
    const o3 = optimize(extra, TODAY, 12);
    const b3 = o3.recommendations.find((r) => r.kind === 'best')!;
    expect(b3.changes.map((c) => c.key)).toEqual(['loan:car']);
    if (o3.status.leftOut) {
      expect(o3.status.leftOut.changes).toBe(1);
      expect(Math.max(o3.status.leftOut.min, o3.status.leftOut.avg)).toBeLessThan(MIN_GAIN);
      expect(o3.recommendations.find((r) => r.kind === 'all')!.changes.map((c) => c.key).sort()).toEqual(['bill:tiny', 'loan:car']);
    }
  });

  it('has no limit on the number of changes', () => {
    const d = only(data(), []);
    d.settings.pocket.minimumSurvival = 0;
    for (let i = 0; i < 10; i++) d.bills.push({ id: `sub${i}`, name: `Subscription ${i}`, amount: 20, rule: { type: 'monthly_dom', dom: 14 + i } });
    const o = optimize(d, TODAY, 12);
    const best = o.recommendations.find((r) => r.kind === 'best')!;
    expect(best.changes.length).toBeGreaterThan(8);
    expect(o.status.optimal).toBe(true);
  });

  it('tries the 29th to the 31st, which fall on the last day of shorter months, unless the company limits the days', () => {
    const d = data();
    const car = optItems(d, TODAY).find((i) => i.key === 'loan:car')!;
    const to31 = withPlan(d, [planChange(d, car, 31, TODAY)]);
    const dates = paymentDatesFor(to31, '2027-02', '2027-04');
    expect(dates).toEqual(['2027-02-28', '2027-03-31', '2027-04-30']);
    // Any day: the 29th–31st work as well as the 1st–12th. The suggestion keeps a buffer after payday (the 2nd), and the
    // 29th, on payday, is offered beside it with the interest it would save.
    const any = optimize(data(), TODAY, 12).recommendations.find((r) => r.kind === 'best')!.changes[0];
    expect(any.toDay).toBe(2);
    expect(any.tight).toBe(0);
    expect(any.okDays).toEqual(expect.arrayContaining([29, 30, 31]));
    expect(any.cheaper).toMatchObject({ day: 29, tight: 12 });
    expect(any.cheaper!.cost).toBeLessThan(any.cost);
    expect(any.cheaper!.saves).toBeCloseTo(any.cost - any.cheaper!.cost, 2);
    // Limited to the 1st–28th: none of those days are offered, not even as the cheaper one.
    const limited = data();
    limited.debts[0].dueFlex = { from: 1, to: 28 };
    const c1 = optimize(limited, TODAY, 12).recommendations.find((r) => r.kind === 'best')!.changes[0];
    expect(c1.toDay).toBeLessThanOrEqual(12);
    expect(c1.okDays.every((x) => x <= 28)).toBe(true);
    expect(c1.cheaper?.day ?? 1).toBeLessThanOrEqual(28);
  });

  it('offers changes plus a smaller reserve when the changes alone fall short', () => {
    // The car and insurance can't move; streaming and the gym ($40) can't cover the car's $140 a paycheck alone.
    const d = only(data(), ['stream', 'gym']);
    d.settings.pocket.minimumSurvival = 0;
    const o = optimize(d, TODAY, 12);
    const best = o.recommendations.find((r) => r.kind === 'best')!;
    const hybrid = o.recommendations.find((r) => r.kind === 'hybrid')!;
    const alone = o.recommendations.find((r) => r.kind === 'reserve')!;
    expect(best.reserveAfter).toBeGreaterThan(0);
    expect(hybrid.reserve!.amount).toBe(best.reserveAfter);
    expect(hybrid.reserve!.amount).toBeLessThan(alone.reserve!.amount);
    expect(hybrid.changes.map((c) => c.key)).toEqual(best.changes.map((c) => c.key));
    // Same result as the bigger reserve alone: every month moves an even share.
    expect(comparePrimary(hybrid.score, alone.score)).toBe(0);
    const e = engine(recommendationData(d, hybrid));
    for (let i = 0; i < 12; i++) { const p = e.plan(addMonthsKey('2026-12', i)); expect(p.billsPerPaycheck).toBe(p.nominalBillsPerPaycheck); }
    // The reserve alone does just as well with no calls, so it's recommended; the hybrid sits beside it as the same result.
    const pick = chooseOptions(o.recommendations);
    expect(pick.primary).toBe(alone);
    expect(pick.alternatives).toContainEqual({ rec: hybrid, relation: 'same' });
    // Both paychecks in a month still move the same amount.
    expect(measure(recommendationData(d, hybrid), TODAY, 12).equalMoves).toBe(true);
  });

  it('says when your limits hold it back: a fixed bill, limited days, or a payment due too soon to switch', () => {
    // With the car and insurance fixed, the small bills left can't cover it: both limits are named, with what they'd add.
    const fixed = only(data(), ['stream', 'gym']);
    const lf = optimize(fixed, TODAY, 12).status.limits;
    const car = lf.find((l) => l.keys[0] === 'loan:car')!, ins = lf.find((l) => l.keys[0] === 'bill:ins')!;
    expect(car).toMatchObject({ kind: 'fixed', names: ['Car loan'] });
    expect(ins).toMatchObject({ kind: 'fixed', names: ['Insurance'] });
    expect(car.avg).toBeGreaterThan(MIN_GAIN);
    const days = only(data(), ['stream', 'gym'], true);
    days.debts[0].dueFlex = { from: 15, to: 28 };
    expect(optimize(days, TODAY, 12).status.limits.find((l) => l.keys[0] === 'loan:car')).toMatchObject({ kind: 'days' });
    // Only the car is fixed, but the other bills cover it: nothing held back, so no limits.
    const covered = data();
    covered.debts[0].dueFlex = { fixed: true };
    expect(optimize(covered, TODAY, 12).status.limits).toEqual([]);
    expect(optimize(data(), TODAY, 12).status.limits).toEqual([]);
    // Two weeks into December the car's Dec 20 payment is too close to switch; January's can.
    const soon = data();
    soon.debts[0].dueDay = 20;
    soon.debts[0].payments[0].date = '2026-11-20';
    const late = '2026-12-16';
    const o = optimize(soon, late, 12);
    expect(o.recommendations.find((r) => r.kind === 'best')!.changes[0]).toMatchObject({ key: 'loan:car', from: '2027-01-20' });
    expect(o.status.limits.find((l) => l.kind === 'timing')).toMatchObject({ keys: expect.arrayContaining(['loan:car']) });
  });
});

function paymentDatesFor(d: AppData, fromMk: string, toMk: string) {
  const e = new PlanEngine(d, { today: TODAY, fixes: ALL_FIXES });
  const out: string[] = [];
  for (let mk = fromMk; mk <= toMk; mk = addMonthsKey(mk, 1)) for (const [ms, list] of e.core(mk).occ) for (const o of list) if (o.debtId === 'car') out.push(isoDate(ms));
  return out.sort();
}

describe('12 months and 24 months', () => {
  /** No timing problem in the next 12 months (the car loan already moved to the 2nd); a big one-time bill on Feb 20, 2028. */
  const later = () => {
    const d = data();
    const car = optItems(d, TODAY).find((i) => i.key === 'loan:car')!;
    applyChange(d, planChange(d, car, 2, TODAY));
    d.bills.push({ id: 'roof', name: 'Roof repair', amount: 2500, rule: { type: 'one_time', anchor: '2028-02-20' } });
    d.settings.pay.paycheckCap = 4000;
    return d;
  };

  it('finds an improvement that only starts after the first 12 months, and says when it starts', () => {
    const d = later();
    const g12 = timingGain(d, TODAY, 12), g24 = timingGain(d, TODAY, 24);
    expect(worthChanging(g12)).toBe(false);
    expect(g12).toMatchObject({ avg: 0, max: 0, firstMs: null });
    expect(worthChanging(g24)).toBe(true);
    expect(isoDate(g24.firstMs!)).toBe('2028-02-13');
    // The optimizer agrees: nothing at 12 months, a recommendation at 24.
    expect(chooseOptions(optimize(d, TODAY, 12).recommendations).primary).toBeNull();
    const pick = chooseOptions(optimize(d, TODAY, 24).recommendations).primary!;
    expect(pick).not.toBeNull();
    const now = measure(d, TODAY, 24), after = measure(recommendationData(d, pick), TODAY, 24);
    const first = after.periods.findIndex((p, i) => p.unassigned - now.periods[i].unassigned >= 0.5);
    expect(isoDate(after.periods[first].ms)).toBe('2028-02-13');
    // Its average over the 24 months is the tile's figure.
    expect(round2(after.unassignedAvg - now.unassignedAvg)).toBeCloseTo(g24.avg, 0);
  });

  it('agrees with itself when both timeframes see the same thing', () => {
    const d = data();
    expect(worthChanging(timingGain(d, TODAY, 12))).toBe(true);
    expect(isoDate(timingGain(d, TODAY, 12).firstMs!)).toBe('2026-12-13');
    const none = later();
    none.bills = none.bills.filter((b) => b.id !== 'roof');
    expect(worthChanging(timingGain(none, TODAY, 12)) || worthChanging(timingGain(none, TODAY, 24))).toBe(false);
  });
});
