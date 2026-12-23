import { describe, expect, it } from 'vitest';
import { makeDefaultData } from '../src/data/defaults';
import { upgradeData } from '../src/data/upgrade';
import { applyImport, fileTxn, markAsBill, planImport, reviewAgain, setRule } from '../src/engine/bank/importer';
import { acceptPrice, billMixups, keepAsBills, priceChecks } from '../src/engine/bank/billDues';
import type { RawTxn } from '../src/engine/bank/statement';
import type { AppData, BankTxn, RecurringItem } from '../src/engine/types';

const TODAY = '2026-11-28', NOW = '2026-11-28T12:00:00.000Z';
const bill = (id: string, name: string, amount: number, dom: number, more: Partial<RecurringItem> = {}): RecurringItem => ({ id, name, amount, rule: { type: 'monthly_dom', dom }, ...more });
function withBills(...bills: RecurringItem[]): AppData {
  const d = makeDefaultData(TODAY);
  d.settings.pay.paycheckCap = 2000;
  d.extras = [{ id: 'fun', name: 'Fun', amount: 60, rule: { type: 'perpay' } }];
  d.bills = bills;
  return d;
}
const charge = (date: string, amount: number, description: string): RawTxn => ({ date, flow: -amount, description });
const plan = (d: AppData, ...txns: RawTxn[]) => planImport(d, { txns, skippedRows: 0 } as never, TODAY);
const what = (d: AppData, ...txns: RawTxn[]) => plan(d, ...txns).items.map((i) => `${i.txn.date.slice(5)} ${-i.txn.amount} ${i.action === 'skip' ? i.txn.how : i.action}`);
/** A charge an older version filed as a bill, by name and a rough amount. */
const filed = (id: string, date: string, amount: number, b: RecurringItem, more: Partial<BankTxn> = {}): BankTxn => ({
  id, date, amount: -amount, description: b.name, merchant: b.name, merchantKey: b.name.toLowerCase(), status: 'skipped', how: `bill:${b.name}`, billId: b.id, entryIds: [], importedAt: '', ...more,
});

describe('one charge per bill due date', () => {
  const gym = [bill('g1', 'Pinewood Gym', 9, 6), bill('g2', 'Pinewood Gym', 9, 20)];

  it("doesn't hide small purchases at a company that also bills you", () => {
    expect(what(withBills(...gym), charge('2026-11-05', 5.25, 'PINEWOOD GYM 12'), charge('2026-11-06', 9, 'PINEWOOD GYM 12'), charge('2026-11-10', 6.1, 'PINEWOOD GYM 12'), charge('2026-11-20', 9, 'PINEWOOD GYM 12')))
      .toEqual(['11-05 5.25 review', '11-06 9 bill:Pinewood Gym', '11-10 6.1 review', '11-20 9 bill:Pinewood Gym']);
  });

  it('counts payments from earlier imports', () => {
    const d = withBills(bill('p', 'Hilltop Phone', 80, 5));
    applyImport(d, plan(d, charge('2026-11-05', 80, 'HILLTOP PHONE')), NOW);
    expect(what(d, charge('2026-11-07', 85, 'HILLTOP PHONE'))).toEqual(['11-07 85 review']);
    expect(what(d, charge('2026-12-05', 85, 'HILLTOP PHONE'))).toEqual(['12-05 85 bill:Hilltop Phone']);
  });

  it('files a bill that costs a little more, and asks about one that is far off', () => {
    const d = withBills(bill('p', 'Hilltop Phone', 80, 5), bill('w', 'Lakeside Water', 40, 12, { amountType: 'variable' }));
    expect(what(d, charge('2026-11-04', 86, 'HILLTOP PHONE'))).toEqual(['11-04 86 bill:Hilltop Phone']);
    expect(what(d, charge('2026-11-04', 130, 'HILLTOP PHONE'))).toEqual(['11-04 130 review']);
    // A variable bill may be up to double (or half).
    expect(what(d, charge('2026-11-13', 71, 'LAKESIDE WATER'))).toEqual(['11-13 71 bill:Lakeside Water']);
    // Nowhere near a due date.
    expect(what(d, charge('2026-11-20', 86, 'HILLTOP PHONE'))).toEqual(['11-20 86 review']);
  });

  it('uses each due date once for a charge that only shares the amount', () => {
    const d = withBills(bill('r', 'Rent', 700, 1));
    expect(what(d, charge('2026-11-02', 700, 'CHECK 1041'), charge('2026-11-03', 700, 'CHECK 1042')).filter((x) => x.includes('bill:'))).toHaveLength(1);
  });

  it('lets your own rule for the store decide once the bill is paid', () => {
    const d = withBills(...gym);
    const key = plan(d, charge('2026-11-06', 9, 'PINEWOOD GYM 12')).items[0].txn.merchantKey;
    setRule(d, key, 'Pinewood Gym', 'budget', 'fun');
    expect(what(d, charge('2026-11-06', 9, 'PINEWOOD GYM 12'), charge('2026-11-07', 5.25, 'PINEWOOD GYM 12'))).toEqual(['11-06 9 bill:Pinewood Gym', '11-07 5.25 log']);
    expect(what(d, charge('2026-11-07', 5.25, 'PINEWOOD GYM 12'))).toEqual(['11-07 5.25 review']);
  });

  it('asks about a charge from a paused bill', () => {
    const d = withBills(bill('a', 'Storyshelf', 15, 9, { pauses: [{ from: '2026-11-01', until: '2027-02-01' }] }));
    expect(what(d, charge('2026-11-09', 15, 'STORYSHELF'))).toEqual(['11-09 15 review']);
  });
});

describe('charges an older version filed as bills', () => {
  const g1 = bill('g1', 'Pinewood Gym', 9, 6);
  const old = () => {
    const d = withBills(g1, bill('p', 'Hilltop Phone', 80, 5));
    d.bank.txns = [filed('a', '2026-11-04', 5.25, g1), filed('b', '2026-11-06', 9, g1), filed('c', '2026-11-08', 6.1, g1), filed('e', '2026-11-05', 86, d.bills[1])];
    return d;
  };
  it('finds the ones beyond a paid due date, and only those', () => {
    expect(billMixups(old()).map((t) => t.id)).toEqual(['c', 'a']);
  });
  it('is settled by moving them to review, or by saying they are bills', () => {
    const d = old();
    reviewAgain(d, 'a');
    fileTxn(d, 'a', [{ extraId: 'fun', amount: 5.25 }], NOW);
    keepAsBills(d, ['c']);
    expect(billMixups(d)).toEqual([]);
  });
  it("doesn't question what you marked yourself or what a newer import filed", () => {
    const d = old();
    reviewAgain(d, 'a'); reviewAgain(d, 'c');
    markAsBill(d, 'a', 'g1'); markAsBill(d, 'c', 'g1');
    expect(billMixups(d)).toEqual([]);
    const n = withBills(bill('p', 'Hilltop Phone', 80, 5));
    applyImport(n, plan(n, charge('2026-11-05', 86, 'HILLTOP PHONE')), NOW);
    n.bills[0].rule.dom = 25; // moving the due day later doesn't bring old charges up
    expect(billMixups(n)).toEqual([]);
  });
});

describe('bills charged more than planned', () => {
  const phone = bill('p', 'Hilltop Phone', 80, 5);
  const charged = (...amounts: Array<[string, number]>) => { const d = withBills({ ...phone }); d.bank.txns = amounts.map(([date, a], i) => filed(`t${i}`, date, a, phone)); return d; };
  it('goes by the latest charge', () => {
    expect(priceChecks(charged(['2026-10-05', 86], ['2026-11-05', 87]), TODAY)).toMatchObject([{ charged: 87, planned: 80, date: '2026-11-05' }]);
    expect(priceChecks(charged(['2026-10-05', 86], ['2026-11-05', 80]), TODAY)).toEqual([]);
    expect(priceChecks(charged(['2026-11-05', 80.3]), TODAY)).toEqual([]);
    expect(priceChecks(charged(['2026-11-05', 70]), TODAY)).toEqual([]);
  });
  it('is answered by updating the plan or keeping your amount', () => {
    const d = charged(['2026-11-05', 87]);
    acceptPrice(d, 'p', 87, false);
    expect(d.bills[0].amount).toBe(80);
    expect(priceChecks(d, TODAY)).toEqual([]);
    d.bank.txns.push(filed('t9', '2026-11-26', 95, phone, { billOk: true }));
    expect(priceChecks(d, TODAY)).toHaveLength(1);
    acceptPrice(d, 'p', 95, true);
    expect(d.bills[0].amount).toBe(95);
    expect(priceChecks(d, TODAY)).toEqual([]);
  });
  it('leaves variable bills and one-time extras alone', () => {
    const v = charged(['2026-11-05', 99]); v.bills[0].amountType = 'variable';
    expect(priceChecks(v, TODAY)).toEqual([]);
    const d = charged(['2026-11-05', 95]);
    markAsBill(d, 't0', 'p', { extraTo: 'fun' }, NOW);
    expect(priceChecks(d, TODAY)).toEqual([]);
  });
  it('survives a backup', () => {
    const d = charged(['2026-11-05', 87]);
    acceptPrice(d, 'p', 87, false); keepAsBills(d, ['t0']);
    const back = upgradeData(JSON.parse(JSON.stringify(d)), TODAY);
    expect(back.bank.priceOk).toEqual({ p: 87 });
    expect(back.bank.txns[0].billOk).toBe(true);
  });
});
