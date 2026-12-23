import { describe, expect, it } from 'vitest';
import { fingerprint, looksBlank, packCopy, pickCopy, readStamp, unpackCopy, type StoredCopy } from '../src/data/copies';
import { makeDefaultData } from '../src/data/defaults';
import { upgradeData } from '../src/data/upgrade';
import type { AppData } from '../src/engine/types';

const T = '2026-11-06';
const make = (bills: number, changedAt: string): AppData => {
  const d = makeDefaultData(T, changedAt);
  d.bills = Array.from({ length: bills }, (_, i) => ({ id: `b${i}`, name: `Bill ${i}`, amount: 10, rule: { type: 'monthly_dom', dom: 1 } }));
  return d;
};
const saved = (d: AppData, rev: number): StoredCopy => ({ data: d, stamp: { rev, at: '', print: fingerprint(JSON.stringify(d)) } });

describe('the two saved copies', () => {
  const older = make(2, '2026-11-01T00:00:00Z'), newer = make(3, '2026-11-05T00:00:00Z');

  it('opens whichever copy is left', () => {
    expect(pickCopy(null, null)).toBeNull();
    expect(pickCopy(saved(newer, 4), null)).toBe('main');
    expect(pickCopy(null, saved(newer, 4))).toBe('second'); // Chrome threw the database away
    expect(pickCopy({ data: older, stamp: null }, null)).toBe('main'); // saved by an older version
  });

  it('opens the one from the latest save when one of the saves failed', () => {
    expect(pickCopy(saved(older, 4), saved(newer, 6))).toBe('second'); // the phone was full: only the second went through
    expect(pickCopy(saved(newer, 6), saved(older, 4))).toBe('main');
    expect(pickCopy(saved(newer, 6), saved(newer, 6))).toBe('main');
  });

  it("isn't fooled by a tab running an older version, which writes the data without a stamp", () => {
    const over = (d: AppData): StoredCopy => ({ data: d, stamp: saved(newer, 6).stamp });
    expect(pickCopy(over(older), saved(newer, 6))).toBe('second');
    // An empty tab opened after the last change has a later date, but there's nothing in it.
    expect(pickCopy(over(make(0, '2026-11-06T00:00:00Z')), saved(newer, 6))).toBe('second');
    // A change really made there is kept.
    expect(pickCopy(over(make(4, '2026-11-06T00:00:00Z')), saved(newer, 6))).toBe('main');
  });

  it('packs a copy with its stamp, and notices one that was cut short', () => {
    const c = saved(newer, 7);
    const text = packCopy(c.stamp!, JSON.stringify(newer));
    expect(readStamp(text)).toEqual(c.stamp);
    expect(unpackCopy(text)).toEqual({ stamp: c.stamp, data: JSON.parse(JSON.stringify(newer)) });
    expect(unpackCopy(text.slice(0, -40))).toBeNull();
    for (const bad of [null, '', 'x', '{}\n{}', JSON.stringify(newer)]) expect(unpackCopy(bad)).toBeNull();
  });

  it('knows an empty app', () => {
    expect(looksBlank(make(0, ''))).toBe(true);
    expect(looksBlank(null)).toBe(true);
    expect(looksBlank(older)).toBe(false);
  });
});

describe('broken entries in saved data', () => {
  it('drops entries that are not records instead of breaking the screens', () => {
    const d = JSON.parse(JSON.stringify(make(1, ''))) as Record<string, unknown[]>;
    d.spendEntries = [null, { id: 's', extraId: 'x', extraName: 'x', amount: 5, date: T, note: '', entryType: 'spend', createdAt: '' }];
    d.events = [null]; d.bills.push(null); d.extras = ['x'];
    const u = upgradeData(d, T);
    expect([u.spendEntries.length, u.events.length, u.bills.length, u.extras.length]).toEqual([1, 0, 1, 0]);
  });
});
