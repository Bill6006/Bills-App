/**
 * Pausing a bill: no payments are planned from `from` up to (not including) `until`, or until you turn it back on when
 * there's no `until`. Finished pauses stay with the bill, so past months keep showing what really happened.
 */
import type { IsoDate } from './dates';
import type { BillPause, RecurringItem } from './types';

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Saved pauses that make sense (undefined when there are none). */
export function cleanPauses(v: unknown): BillPause[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: BillPause[] = [];
  for (const p of v as Array<Partial<BillPause> | null>) {
    if (!p || !ISO_RE.test(String(p.from))) continue;
    if (p.until == null || p.until === '') out.push({ from: p.from! });
    else if (ISO_RE.test(String(p.until)) && p.until > p.from!) out.push({ from: p.from!, until: p.until });
  }
  return out.length ? out : undefined;
}

export const inPause = (pauses: BillPause[], iso: IsoDate) => pauses.some((p) => iso >= p.from && (!p.until || iso < p.until));
export const isPausedOn = (b: Pick<RecurringItem, 'pauses'>, iso: IsoDate) => { const p = cleanPauses(b.pauses); return !!p && inPause(p, iso); };

/** The pause that's on now or still to come. */
export const currentPause = (b: Pick<RecurringItem, 'pauses'> | undefined, today: IsoDate): BillPause | undefined =>
  cleanPauses(b?.pauses)?.find((p) => !p.until || p.until > today);

/** The bill's pauses with the current one changed: a new one, or null to turn the bill back on from today. */
export function withPause(b: Pick<RecurringItem, 'pauses'> | undefined, next: BillPause | null, today: IsoDate): BillPause[] | undefined {
  const all = cleanPauses(b?.pauses) ?? [];
  const cur = currentPause(b, today);
  const rest = all.filter((p) => p !== cur && !(cur && p.from === cur.from && p.until === cur.until));
  if (next) rest.push(next);
  // Payments already skipped stay skipped.
  else if (cur && cur.from < today) rest.push({ from: cur.from, until: today });
  return cleanPauses(rest);
}
