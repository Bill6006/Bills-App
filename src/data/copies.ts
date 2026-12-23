/**
 * The rules for keeping spare copies of the data on the device. Pure, so they can be tested without a browser.
 *
 * Every save gets the next revision number and goes to three places: the browser's database (the main copy), its local
 * storage and its file cache (the spares). They fail differently. On a phone that ran completely out of space, Chrome
 * later throws the database away, often local storage too, but the file cache keeps the newest save; when Chrome
 * clears a site to make room, local storage is the one that stays.
 */
import type { AppData } from '../engine/types';

export interface Stamp {
  /** Goes up by one with every save, from any open copy of the app. */
  rev: number;
  /** When it was saved. */
  at: string;
  /** Fingerprint of the data saved with this stamp, to notice when something else wrote over it. */
  print: string;
}
export interface StoredCopy { stamp: Stamp | null; data: unknown }

/** Short fingerprint of a text (FNV-1a, 32 bit, plus its length). */
export function fingerprint(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return `${(h >>> 0).toString(36)}.${text.length}`;
}

const list = (d: unknown, key: string): unknown[] => { const v = (d as Record<string, unknown> | null)?.[key]; return Array.isArray(v) ? v : []; };
const changedAt = (d: unknown) => String((d as Partial<AppData> | null)?.meta?.updatedAt ?? '');
/** Nothing in it: no bills, budgets, loans or logs. */
export const looksBlank = (d: unknown): boolean => !['bills', 'extras', 'debts', 'events', 'spendEntries'].some((k) => list(d, k).length);

/** The spare from the latest save. */
export const newestSpare = (spares: Array<StoredCopy | null>): StoredCopy | null =>
  spares.reduce((m, c) => (c && (!m || (c.stamp?.rev ?? 0) > (m.stamp?.rev ?? 0)) ? c : m), null);

/** Which stored copy to open: the one from the latest save, and the main copy when both are from the same one. */
export function pickCopy(main: StoredCopy | null, second: StoredCopy | null): 'main' | 'second' | null {
  if (!main || !second) return main ? 'main' : second ? 'second' : null;
  const m = main.stamp?.rev ?? 0, s = second.stamp?.rev ?? 0;
  if (m !== s) return m > s ? 'main' : 'second';
  if (!main.stamp || main.stamp.print === fingerprint(JSON.stringify(main.data))) return 'main';
  // Same save, but the main copy isn't what was saved: a tab still running an older version of the app wrote over it.
  // Keep that only when it's a real later change, not an old or empty tab's copy.
  return !looksBlank(main.data) && changedAt(main.data) > changedAt(second.data) ? 'main' : 'second';
}

/** A spare is kept as text: its stamp on the first line, the data after it. */
export const packCopy = (stamp: Stamp, json: string): string => `${JSON.stringify(stamp)}\n${json}`;

export function readStamp(text: string | null): Stamp | null {
  if (!text) return null;
  try {
    const s = JSON.parse(text.slice(0, text.indexOf('\n'))) as Partial<Stamp>;
    return typeof s?.rev === 'number' && typeof s.print === 'string' ? { rev: s.rev, at: String(s.at ?? ''), print: s.print } : null;
  } catch {
    return null;
  }
}

/** Null when it's missing or cut short. */
export function unpackCopy(text: string | null): StoredCopy | null {
  const stamp = readStamp(text);
  if (!stamp || !text) return null;
  const json = text.slice(text.indexOf('\n') + 1);
  if (fingerprint(json) !== stamp.print) return null;
  try { return { stamp, data: JSON.parse(json) as unknown }; } catch { return null; }
}
