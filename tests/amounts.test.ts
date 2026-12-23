import { describe, expect, it } from 'vitest';
import { makeDefaultData } from '../src/data/defaults';
import { upgradeData } from '../src/data/upgrade';
import { amountOn, correctAmount, knownOn, savingsGoalFor, startAmount } from '../src/engine/amounts';
import { acceptPrice, plannedAmount, priceChecks } from '../src/engine/bank/billDues';
import { applyImport, markAsBill, planImport } from '../src/engine/bank/importer';
import { applyChange, buildSearch, measure } from '../src/engine/billOpt';
import { addDaysMs, addMonthsKey, isoDate, parseISOToMs } from '../src/engine/dates';
import { round2 } from '../src/engine/money';
import { withPast } from '../src/engine/pastMoves';
import { PlanEngine } from '../src/engine/plan';
import { movePayday, paydayAmountInfo, setPaydayAmount } from '../src/engine/schedule';
import { setOccurrenceAmount } from '../src/engine/variableBills';
import { changePaycheck, changeSavings, datedItem, dropEarlier, itemStart, settledLater, type Opened, type When } from '../src/state/amountChange';
import { alertsFor, monthStartAdjustment } from '../src/state/models';
import { ALL_FIXES, type AppData, type BankTxn, type RecurringItem } from '../src/engine/types';

const TODAY = '2026-12-23';
const monthly = (id: string, name: string, amount: number, dom: number, more: Partial<RecurringItem> = {}): RecurringItem => ({ id, name, amount, rule: { type: 'monthly_dom', dom }, ...more });
function data(): AppData {
  const d = makeDefaultData('2026-08-01');
  Object.assign(d.settings.pay, { frequency: 'semimonthly', semimonthlyDom1: 13, semimonthlyDom2: 29, paycheckCap: 2000 });
  Object.assign(d.settings, { baseMonth: '2026-08', trueSavingsMonth: '2026-08', baseSavingsBalance: 1000, cushion: 100 });
  d.settings.savings.monthlyGoal = 300;
  d.bills = [monthly('rent', 'Rent', 600, 5), monthly('phone', 'Hilltop Phone', 80, 20), monthly('gas', 'Gas', 120, 24)];
  d.extras = [{ id: 'food', name: 'Food', amount: 200, rule: { type: 'perpay' } }];
  return d;
}
const engine = (d: AppData, today = TODAY) => new PlanEngine(d, { today, fixes: ALL_FIXES });
/** Everything a month shows, day by day. */
const month = (d: AppData, mk: string, today = TODAY) => {
  const p = engine(d, today).plan(mk);
  return p.rows.map((r) => ({ in: r.transferIn, bills: r.bills.map((b) => `${b.name} ${b.amount}`), food: r.pocketOut, saved: r.savingsIn, bal: r.billsBalanceWorking, sav: r.savingsBalance }));
};
const PAST = ['2026-08', '2026-09', '2026-10', '2026-11', '2026-12'], AHEAD = ['2027-01', '2027-02', '2027-03', '2027-06'];
const moves = (d: AppData, mk: string, today = TODAY) => engine(d, today).plan(mk).rows.filter((r) => r.isPayday).map((r) => r.transferIn);

/** What the bill, budget or income editor saves. */
function change(d: AppData, list: 'bills' | 'extras', id: string, amount: number, when: When, today = TODAY): AppData {
  const next = structuredClone(d);
  withPast(next, (x) => {
    const item = x[list].find((b) => b.id === id)!;
    const start = when === 'next' ? itemStart(item, x.settings, today) : null;
    const out = datedItem(item, amount, start, today);
    delete item.was;
    Object.assign(item, out);
  }, when === 'next' ? 'keep' : 'correct', today);
  return next;
}
const always = (d: AppData, id: string, amount: number): AppData => {
  const next = structuredClone(d);
  [...next.bills, ...next.extras].find((b) => b.id === id)!.amount = amount;
  return next;
};
const opened = (d: AppData, what: 'savings' | 'pay' | 'pay2'): Opened => (what === 'savings'
  ? { amount: d.settings.savings.monthlyGoal, was: d.settings.savings.was, moves: d.settings.pastMoves }
  : { amount: d.settings[what]!.paycheckCap, was: d.settings[what]!.was, moves: d.settings.pastMoves });

describe('amounts that start on a date', () => {
  it('keeps what each date had, through several changes', () => {
    let x = startAmount({ amount: 80 }, 90, '2026-10-20');
    x = startAmount(x, 95, '2027-01-20');
    expect(x).toEqual({ amount: 95, was: [{ amount: 80, before: '2026-10-20' }, { amount: 90, before: '2027-01-20' }] });
    const on = (iso: string) => amountOn({ amount: x.amount, was: x.was }, iso);
    expect([on('2026-09-20'), on('2026-10-20'), on('2026-12-31'), on('2027-01-20'), on('2030-01-01')]).toEqual([80, 90, 90, 95, 95]);
    // Changed again before it started: only the new one counts. Back to the old amount: nothing is left of it.
    expect(startAmount(x, 97, '2027-01-20')).toEqual({ amount: 97, was: x.was });
    expect(startAmount(x, 90, '2027-01-20')).toEqual({ amount: 90, was: [{ amount: 80, before: '2026-10-20' }] });
    // A mistake is corrected back to the last change that already started.
    expect(correctAmount(x, 99, TODAY)).toEqual({ amount: 99, was: [{ amount: 80, before: '2026-10-20' }] });
    expect(correctAmount({ amount: 80 }, 99, TODAY)).toEqual({ amount: 99 });
    // An old charge fills in its own time without undoing a newer price.
    expect(startAmount(x, 85, '2026-08-20', undefined, true)).toEqual({ amount: 95, was: [{ amount: 80, before: '2026-08-20' }, { amount: 85, before: '2026-10-20' }, { amount: 90, before: '2027-01-20' }] });
  });

  it('knows what the amounts were before a change was made', () => {
    let x = startAmount({ amount: 80 }, 90, '2026-10-20', '2026-10-02');
    x = startAmount(x, 95, '2027-01-20', '2026-12-23');
    expect(knownOn(x, '2027-02-01')).toEqual(x);
    expect(knownOn(x, '2026-12-13')).toEqual({ amount: 90, was: [x.was![0]] });
    expect(knownOn(x, '2026-10-01')).toEqual({ amount: 80 });
    // A charge from October, only noticed in December, wasn't known in November.
    const late = startAmount(x, 85, '2026-09-20', '2026-12-24', true);
    expect(amountOn({ amount: 0, was: late.was }, '2026-10-01')).toBe(85);
    expect(knownOn(late, '2026-12-24')).toEqual(x);
  });

  it('asks only when there is a past to keep', () => {
    const d = data(), at = (x: RecurringItem) => itemStart(x, d.settings, TODAY);
    expect(at(d.bills[1])).toBe('2027-01-20');
    expect(at(d.bills[2])).toBe('2026-12-24');
    expect(at(monthly('b', 'Due today', 5, 23))).toBe(TODAY);
    expect(at(d.extras[0])).toBe('2026-12-29');
    expect(at({ ...d.bills[1], pauses: [{ from: '2026-12-01' }] })).toBe(TODAY);
    expect(at({ id: 'one', name: 'Gift', amount: 50, rule: { type: 'one_time', anchor: '2026-12-01' } })).toBeNull();
    // Added today: you're fixing what you just typed.
    const now = Date.parse('2026-12-23T18:00:00Z');
    expect(itemStart(monthly(`b${(now - 3600_000).toString(36)}1abcd`, 'New', 5, 20), d.settings, TODAY, now)).toBeNull();
    expect(itemStart(monthly(`b${(now - 90 * 3600_000).toString(36)}1abcd`, 'Older', 5, 20), d.settings, TODAY, now)).toBe('2027-01-20');
  });
});

describe('changing a bill or budget', () => {
  it('from the next one on: past months and paydays stay, later months use the new amount', () => {
    const d = data();
    for (const [id, amount] of [['phone', 95], ['rent', 650], ['rent', 480]] as const) {
      const after = change(d, 'bills', id, amount, 'next');
      for (const mk of PAST) expect(month(after, mk), `${id} ${mk}`).toEqual(month(d, mk));
      for (const mk of AHEAD) {
        expect(month(after, mk), `${id} ${mk}`).toEqual(month(always(d, id, amount), mk));
        expect(moves(after, mk)[0]).toBe(moves(after, mk)[1]);
      }
    }
  });

  it("makes up the difference on the 1st when this month's paydays already moved money", () => {
    const d = data(), after = change(d, 'bills', 'rent', 650, 'next');
    expect(moves(after, '2026-12')).toEqual(moves(d, '2026-12'));
    expect(after.settings.pastMoves).toEqual([{ month: '2026-12', bills: moves(d, '2026-12')[0], paydays: 2 }]);
    expect(monthStartAdjustment(engine(d), '2027-01')).toBe(0);
    expect(monthStartAdjustment(engine(after), '2027-01')).toBe(50);
    expect(settledLater(d, after, TODAY)).toEqual({ kept: true, month: '2026-12', now: 0, next: 50, nextTotal: 50 });
    expect(settledLater(d, change(d, 'bills', 'rent', 480, 'next'), TODAY)).toMatchObject({ kept: true, next: -120, nextTotal: -120 });
  });

  it('it was always this: the same as if it had never been anything else', () => {
    const d = data();
    expect(change(d, 'bills', 'phone', 95, 'always')).toEqual(always(d, 'phone', 95));
    // Also after an earlier change kept this month's moves: they move by what the correction adds.
    const kept = change(d, 'bills', 'rent', 650, 'next');
    const fixed = change(kept, 'bills', 'gas', 140, 'always');
    expect(moves(fixed, '2026-12')[0]).toBeCloseTo(moves(always(d, 'gas', 140), '2026-12')[0], 2);
    expect(monthStartAdjustment(engine(fixed), '2027-01')).toBeCloseTo(50, 2);
    expect(month(fixed, '2026-11')).toEqual(month(always(d, 'gas', 140), '2026-11'));
  });

  it('leaves nothing behind when you change it back', () => {
    const d = data();
    expect(change(change(d, 'bills', 'rent', 650, 'next'), 'bills', 'rent', 600, 'next')).toEqual(d);
    expect(change(change(d, 'extras', 'food', 250, 'next'), 'extras', 'food', 200, 'next')).toEqual(d);
  });

  it('corrects the past after all when you remove the earlier amount', () => {
    const d = data(), forget = (x: AppData, id: string) => {
      const next = structuredClone(x), b = next.bills.find((y) => y.id === id)!;
      withPast(next, () => dropEarlier(b, b.was![b.was!.length - 1]), 'correct', TODAY);
      return next;
    };
    const rent = change(d, 'bills', 'rent', 650, 'next');
    expect(forget(rent, 'rent')).toEqual(always(d, 'rent', 650));
    // Another bill's change made the same month still leaves its past alone.
    const both = forget(change(rent, 'bills', 'gas', 100, 'next'), 'rent');
    const other = change(always(d, 'rent', 650), 'bills', 'gas', 100, 'next');
    expect(both.bills).toEqual(other.bills);
    for (const mk of [...PAST, ...AHEAD]) expect(month(both, mk), mk).toEqual(month(other, mk));
    // The same for savings and paychecks that this month's moves depended on.
    d.settings.pay.paycheckCap = 700;
    d.bills[0].amount = 1000;
    const pay = structuredClone(d), plain = structuredClone(d);
    changePaycheck(pay, 'pay', opened(d, 'pay'), 500, 'next', TODAY);
    withPast(pay, (x) => dropEarlier(x.settings.pay, x.settings.pay.was![0]), 'correct', TODAY);
    plain.settings.pay.paycheckCap = 500;
    expect(pay).toEqual(plain);
  });

  it("splits the change over both paydays when this month's are still ahead", () => {
    const d = data(), today = '2026-12-10';
    const after = change(d, 'bills', 'rent', 650, 'next', today);
    expect(after.settings.pastMoves).toBeUndefined();
    expect(moves(after, '2026-12', today)).toEqual(moves(d, '2026-12', today).map((x) => x + 25));
    for (const mk of PAST.slice(0, 4)) expect(month(after, mk, today)).toEqual(month(d, mk, today));
    expect(monthStartAdjustment(engine(after, today), '2027-01')).toBe(0);
  });

  it('counts a payday today once you check off its move', () => {
    const d = data(), today = '2026-12-13';
    expect(moves(change(d, 'bills', 'rent', 650, 'next', today), '2026-12', today)[0]).toBe(moves(d, '2026-12', today)[0] + 25);
    d.prefs.paydayChecks[today] = { bills: true };
    expect(moves(change(d, 'bills', 'rent', 650, 'next', today), '2026-12', today)).toEqual(moves(d, '2026-12', today));
  });

  it('asks for more right away when a kept month would dip under the cushion', () => {
    const d = data();
    d.bills.push(monthly('ins', 'Insurance', 100, 28));
    const after = change(d, 'bills', 'ins', 900, 'next');
    expect(moves(after, '2026-12')).toEqual(moves(d, '2026-12'));
    const p = engine(after).plan('2026-12');
    expect(p.extraFunding).toBeGreaterThan(0);
    expect(p.lowestBillsBal).toBeGreaterThanOrEqual(100 - 0.005);
    expect(settledLater(d, after, TODAY).now).toBe(p.extraFunding);
    expect(alertsFor(engine(after)).find((a) => a.id === 'fund-2026-12')?.text).toMatch(/^Your bills changed after December's first payday\. Add \$[\d,.]+ to the Bills account now/);
  });

  it('starts a budget with the next payday, so this pay period keeps its budget', () => {
    const d = data(), after = change(d, 'extras', 'food', 250, 'next');
    const food = (mk: string) => engine(after).plan(mk).rows.filter((r) => r.pocketOut).map((r) => r.pocketOut);
    expect([food('2026-11'), food('2026-12'), food('2027-01')]).toEqual([[200, 200], [200, 250], [250, 250]]);
    expect(moves(after, '2026-12')).toEqual(moves(d, '2026-12'));
  });

  it('keeps moves that already happened when a bill is paused', () => {
    const d = data(), after = structuredClone(d);
    withPast(after, (x) => { x.bills[0].pauses = [{ from: TODAY }]; }, 'keep', TODAY);
    for (const mk of PAST) expect(month(after, mk)).toEqual(month(d, mk));
    expect(monthStartAdjustment(engine(after), '2027-01')).toBe(-600);
  });

  it("goes back to normal when the month's number of paydays changes", () => {
    const after = change(data(), 'bills', 'rent', 650, 'next');
    after.settings.pay.frequency = 'monthly';
    after.settings.pay.monthlyDom = 13;
    expect(engine(after).plan('2026-12').keptMove).toBe(false);
  });

  it("uses the amount a variable bill's date had", () => {
    const d = data();
    d.bills[1].amountType = 'variable';
    const b = change(d, 'bills', 'phone', 95, 'next').bills[1];
    setOccurrenceAmount(b, '2027-01-20', 80);
    expect(b.overrides).toEqual({ '2027-01-20': 80 });
    setOccurrenceAmount(b, '2027-01-20', 95);
    expect(b.overrides).toBeUndefined();
  });

  it('starts with the same payment when its due date moves earlier', () => {
    const d = change(data(), 'bills', 'phone', 95, 'next');
    applyChange(d, { kind: 'bill', id: 'phone', toDay: 6, from: '2027-01-20', to: '2027-01-06' });
    const paid = PAST.concat(AHEAD).flatMap((mk) => engine(d).plan(mk).rows.flatMap((r) => r.bills.filter((b) => b.id === 'phone').map((b) => `${isoDate(r.ms)} ${b.amount}`)));
    expect(paid.slice(3, 7)).toEqual(['2026-11-20 80', '2026-12-20 80', '2027-01-06 95', '2027-02-06 95']);
  });
});

describe('changing the monthly savings', () => {
  it('starts next month when this month already saved, and the balance adds up what each month had', () => {
    const d = data(), after = structuredClone(d);
    changeSavings(after, opened(d, 'savings'), 500, 'next', TODAY);
    expect(after.settings.savings).toMatchObject({ monthlyGoal: 500, was: [{ amount: 300, before: '2027-01' }] });
    for (const mk of PAST) expect(month(after, mk)).toEqual(month(d, mk));
    expect(engine(after).plan('2027-01').startSavings).toBe(1000 + 5 * 300);
    expect(engine(after).plan('2027-03').startSavings).toBe(1000 + 5 * 300 + 2 * 500);
    expect(engine(after).plan('2027-01').savingsByPayIndex).toEqual([250, 250]);
    // Looking back from a later starting month works the same way.
    after.settings.trueSavingsMonth = '2027-03';
    expect(engine(after).plan('2026-12').startSavings).toBe(1000 - 2 * 500 - 300);
  });

  it('starts this month while its paydays are ahead, and "always" changes every month', () => {
    const d = data(), early = structuredClone(d), fixed = structuredClone(d);
    changeSavings(early, opened(d, 'savings'), 500, 'next', '2026-12-10');
    expect([savingsGoalFor(early.settings, '2026-11'), savingsGoalFor(early.settings, '2026-12')]).toEqual([300, 500]);
    changeSavings(fixed, opened(d, 'savings'), 500, 'always', TODAY);
    expect(fixed.settings.savings).toEqual({ ...d.settings.savings, monthlyGoal: 500 });
  });

  it('ends the same however you type it, and typing the old amount puts everything back', () => {
    const d = data(), from = opened(d, 'savings'), after = structuredClone(d), direct = structuredClone(d);
    for (const v of [5, 50, 500]) changeSavings(after, from, v, 'next', TODAY);
    changeSavings(after, from, 500, 'always', TODAY);
    changeSavings(after, from, 500, 'next', TODAY);
    changeSavings(direct, from, 500, 'next', TODAY);
    expect(after).toEqual(direct);
    changeSavings(after, from, 300, 'next', TODAY);
    expect(after).toEqual(d);
  });
});

describe('changing your paycheck', () => {
  it('starts with the next payday; earlier paychecks stay', () => {
    const d = data(), after = structuredClone(d);
    changePaycheck(after, 'pay', opened(d, 'pay'), 2200, 'next', TODAY);
    const caps = (mk: string) => engine(after).plan(mk).pay1Caps;
    expect([caps('2026-11'), caps('2026-12'), caps('2027-01')]).toEqual([[2000, 2000], [2000, 2200], [2200, 2200]]);
    expect(moves(after, '2026-12')).toEqual(moves(d, '2026-12'));
    expect(paydayAmountInfo('2026-12-13', after.settings)).toMatchObject({ usual: 2000, amount: 2000, oneTime: false });
    // "Back to the usual amount" for an earlier payday means what was usual then.
    setPaydayAmount(after.settings, 'pay', '2026-12-13', 2200);
    expect(paydayAmountInfo('2026-12-13', after.settings)).toMatchObject({ usual: 2000, amount: 2200, oneTime: true });
    setPaydayAmount(after.settings, 'pay', '2026-12-13', 2000);
    expect(after.settings.pay.amounts).toEqual([]);
  });

  it('skips a payday that already came early', () => {
    const d = data();
    movePayday(d.settings, '2026-12-29', '2026-12-22');
    changePaycheck(d, 'pay', opened(d, 'pay'), 2200, 'next', TODAY);
    expect(d.settings.pay.was).toEqual([{ amount: 2000, before: '2027-01-13', made: TODAY }]);
    expect(engine(d).plan('2026-12').pay1Caps).toEqual([2000, 2000]);
  });

  it('keeps the moves of a month that a smaller paycheck would have cut', () => {
    const d = data();
    d.settings.pay.paycheckCap = 700;
    d.bills[0].amount = 1000;
    const after = structuredClone(d);
    changePaycheck(after, 'pay', opened(d, 'pay'), 500, 'next', TODAY);
    expect(moves(after, '2026-12')).toEqual(moves(d, '2026-12'));
    expect(month(after, '2026-11')).toEqual(month(d, '2026-11'));
  });
});

describe('bank charges and changed prices', () => {
  const NOW = '2026-12-23T12:00:00.000Z';
  const filed = (id: string, date: string, amount: number, b: RecurringItem): BankTxn => ({
    id, date, amount: -amount, description: b.name, merchant: b.name, merchantKey: b.name.toLowerCase(), status: 'skipped', how: `bill:${b.name}`, billId: b.id, entryIds: [], importedAt: '',
  });
  const phone = (d: AppData) => d.bills[1];

  it('changes the price from the first charge at that price on', () => {
    const d = data();
    d.bank.txns = [filed('a', '2026-10-20', 80, phone(d)), filed('b', '2026-11-21', 90, phone(d)), filed('c', '2026-12-20', 90, phone(d))];
    expect(priceChecks(d, TODAY)).toMatchObject([{ charged: 90, planned: 80 }]);
    const after = structuredClone(d);
    withPast(after, (x) => acceptPrice(x, 'phone', 90, true), 'keep', TODAY);
    expect(phone(after)).toMatchObject({ amount: 90, was: [{ amount: 80, before: '2026-11-20' }] });
    expect(priceChecks(after, TODAY)).toEqual([]);
    expect(month(after, '2026-10')).toEqual(month(d, '2026-10'));
    expect(moves(after, '2026-11')).toEqual(moves(d, '2026-11'));
    expect(moves(after, '2026-12')).toEqual(moves(d, '2026-12'));
  });

  it("doesn't flag an old charge after the price went down", () => {
    const d = change(data(), 'bills', 'phone', 60, 'next');
    d.bank.txns = [filed('c', '2026-12-20', 80, phone(d))];
    expect(priceChecks(d, TODAY)).toEqual([]);
    expect(plannedAmount(d, phone(d), '2026-12-21')).toBe(80);
    expect(plannedAmount(d, phone(d), '2027-01-19')).toBe(60);
  });

  it('recognizes the bill at its old and new price', () => {
    const d = change(data(), 'bills', 'phone', 90, 'next');
    const plan = planImport(d, { txns: [['2026-12-20', 80], ['2027-01-20', 90], ['2027-02-20', 80]].map(([date, a]) => ({ date, flow: -a, description: 'HILLTOP PHONE' })), skippedRows: 0 } as never, '2027-02-21');
    expect(plan.items.map((i) => i.txn.how)).toEqual(Array(3).fill('bill:Hilltop Phone'));
    applyImport(d, plan, NOW);
  });

  it('"The price went up" starts with that charge, and an old one never undoes a newer price', () => {
    const d = data();
    const t = (id: string, date: string, amount: number): BankTxn => ({ ...filed(id, date, amount, phone(d)), status: 'review', how: '', billId: undefined });
    d.bank.txns = [t('x', '2026-12-21', 95), t('y', '2026-10-20', 85)];
    markAsBill(d, 'x', 'phone', { updateAmount: true }, NOW);
    expect(phone(d)).toMatchObject({ amount: 95, was: [{ amount: 80, before: '2026-12-20' }] });
    markAsBill(d, 'y', 'phone', { updateAmount: true }, NOW);
    expect(phone(d)).toMatchObject({ amount: 95, was: [{ amount: 80, before: '2026-10-20' }, { amount: 85, before: '2026-12-20' }] });
  });
});

describe('saved data', () => {
  it('keeps earlier amounts through a backup and drops broken ones', () => {
    let d = change(change(data(), 'bills', 'rent', 650, 'next'), 'extras', 'food', 250, 'next');
    changeSavings(d, opened(d, 'savings'), 500, 'next', TODAY);
    changePaycheck(d, 'pay', opened(d, 'pay'), 2200, 'next', TODAY);
    d = upgradeData(d, TODAY);
    expect(upgradeData(JSON.parse(JSON.stringify(d)), TODAY)).toEqual(d);
    expect(d.settings.pastMoves).toHaveLength(1);
    const bad = structuredClone(d) as unknown as Record<string, any>;
    bad.bills[0].was = [null, { amount: 'x', before: '2026-01-01' }, { amount: 5, before: 'soon' }];
    bad.extras[0].was = 'no';
    bad.settings.savings.was = [{ amount: 5, before: '2026-01-01' }];
    bad.settings.pay.was = {};
    bad.settings.pastMoves = [{ month: '2026-12', bills: 'x', paydays: 2 }, { month: 'x', bills: 1, paydays: 2 }];
    const up = upgradeData(bad, TODAY);
    expect(up.bills[0]).not.toHaveProperty('was');
    expect(up.extras[0]).not.toHaveProperty('was');
    expect(up.settings.savings).not.toHaveProperty('was');
    expect(up.settings.pay).not.toHaveProperty('was');
    expect(up.settings).not.toHaveProperty('pastMoves');
    expect(engine(up).plan('2026-12').rows.length).toBe(31);
  });
});

describe('on many made-up plans', () => {
  let seed = 7;
  const rnd = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));

  it('never rewrites the past, keeps paydays equal, and later months match the plain new amount', () => {
    for (let k = 0; k < 120; k++) {
      const d = data();
      d.settings.pay.semimonthlyDom1 = int(1, 14);
      d.settings.pay.semimonthlyDom2 = int(16, 31);
      d.settings.pay.paycheckCap = int(500, 2500);
      d.settings.cushion = int(0, 300);
      d.bills = Array.from({ length: int(2, 9) }, (_, i) => monthly(`b${i}`, `Bill ${i}`, int(5, 400), int(1, 31)));
      const today = isoDate(addDaysMs(parseISOToMs('2026-11-01'), int(0, 60)));
      const mk = today.slice(0, 7), id = `b${int(0, d.bills.length - 1)}`, amount = int(5, 500);
      const after = change(d, 'bills', id, amount, 'next', today), plain = always(d, id, amount);
      const e = engine(after, today), b = engine(d, today), p = engine(plain, today);
      // Removing the earlier amount afterwards is the same as if it was always so.
      const undone = structuredClone(after), item = undone.bills.find((x) => x.id === id)!;
      if (item.was) withPast(undone, () => dropEarlier(item, item.was![0]), 'correct', today);
      if (item.amount === amount) expect(undone, `#${k} removed`).toEqual(plain);
      const at = `#${k} ${today} ${id} → ${amount}`;
      for (let i = -3; i <= 4; i++) {
        const m = addMonthsKey(mk, i), x = e.plan(m), y = b.plan(m);
        const ins = x.rows.filter((r) => r.isPayday).map((r) => r.transferIn);
        expect(new Set(ins).size, at).toBeLessThanOrEqual(1);
        // Balances never dip under the cushion.
        expect(x.lowestBillsBal, at).toBeGreaterThanOrEqual(d.settings.cushion - 0.011);
        const paydays = x.paydays.map(isoDate);
        if (paydays[0] && paydays[0] < today) expect(x.billsPerPaycheck, `${at} ${m}`).toBeCloseTo(y.billsPerPaycheck, 2);
        if (i < 0) expect(x.rows.map((r) => r.billsBalanceWorking), at).toEqual(y.rows.map((r) => r.billsBalanceWorking));
        for (const r of x.rows) if (isoDate(r.ms) < today) expect(r.bills, at).toEqual(y.rows.find((q) => q.ms === r.ms)!.bills);
        if (i > 0) expect(x.rows, at).toEqual(p.plan(m).rows.map((r, j) => ({ ...r, savingsBalance: x.rows[j].savingsBalance })));
      }
    }
  });

  it('Bill Optimization scores a plan with kept paydays exactly like the full plan', () => {
    for (let k = 0; k < 12; k++) {
      const d = data();
      d.bills = Array.from({ length: 5 }, (_, i) => monthly(`b${i}`, `Bill ${i}`, int(20, 400), int(1, 28)));
      let x = change(d, 'bills', 'b0', int(20, 500), 'next');
      x = change(x, 'bills', 'b1', int(20, 500), 'next');
      const s = buildSearch(x, TODAY, 12), score = s.score(s.keep), m = measure(x, TODAY, 12);
      const lowest = Math.min(...m.periods.map((p) => p.unassigned));
      expect(round2(score.min)).toBeCloseTo(lowest, 2);
      expect(score.released).toBeCloseTo(round2(m.releases.filter((r) => r.mk > '2026-12').reduce((t, r) => t + r.amount, 0)), 2);
      expect(m.equalMoves).toBe(true);
    }
  });
});
