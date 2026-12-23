/**
 * Variable bills (electric, water): the bill's amount is the default for every due date, and any single upcoming due
 * date can get its own amount. That one payment changes everywhere (the Bills move, spending money, Unassigned,
 * balances and warnings), and nothing else does: not the default, not other due dates, not past ones.
 */
import { amountOn } from './amounts';
import { round2 } from './money';
import type { IsoDate } from './dates';
import type { RecurringItem } from './types';

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

export const isVariable = (b: Pick<RecurringItem, 'amountType'> | null | undefined) => b?.amountType === 'variable';

/** The amount you set for this bill's due date `iso`, if it's a variable bill and you set one. */
export function occurrenceAmount(b: RecurringItem, iso: string): number | undefined {
  if (b.amountType !== 'variable' || !b.overrides) return undefined;
  const v = b.overrides[iso];
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? round2(v) : undefined;
}

/**
 * Set the amount for one due date (or put it back to the default with null, or with the default amount itself).
 * Only variable bills take one. Returns false when nothing could be set.
 */
export function setOccurrenceAmount(b: RecurringItem, iso: IsoDate, amount: number | null): boolean {
  if (b.amountType !== 'variable' || !ISO_RE.test(iso)) return false;
  const rest = { ...(b.overrides || {}) };
  delete rest[iso];
  if (amount != null && Number.isFinite(amount) && amount >= 0 && Math.abs(round2(amount) - amountOn(b, iso)) >= 0.005) rest[iso] = round2(amount);
  if (Object.keys(rest).length) b.overrides = rest; else delete b.overrides;
  return true;
}

/** The one-time amounts due today or later, soonest first. */
export function upcomingOverrides(b: RecurringItem, today: IsoDate): Array<{ date: IsoDate; amount: number }> {
  if (b.amountType !== 'variable' || !b.overrides) return [];
  return Object.entries(b.overrides).filter(([d, v]) => ISO_RE.test(d) && d >= today && Number.isFinite(v)).map(([date, amount]) => ({ date, amount })).sort((a, z) => a.date.localeCompare(z.date));
}

/** Saved amount type and one-time amounts, cleaned up: unknown types and broken entries are dropped. */
export function cleanVariable<T extends RecurringItem>(b: T): T {
  if (!b || typeof b !== 'object') return b;
  const out = { ...b };
  if ('amountType' in out && out.amountType !== 'fixed' && out.amountType !== 'variable') delete out.amountType;
  if ('overrides' in out) {
    const o = out.overrides && typeof out.overrides === 'object' && !Array.isArray(out.overrides) ? out.overrides : {};
    const clean: Record<string, number> = {};
    for (const [d, v] of Object.entries(o)) if (ISO_RE.test(d) && typeof v === 'number' && Number.isFinite(v) && v >= 0) clean[d] = round2(v);
    if (out.amountType === 'variable' && Object.keys(clean).length) out.overrides = clean; else delete out.overrides;
  }
  return out;
}
