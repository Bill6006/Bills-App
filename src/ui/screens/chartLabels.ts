/** Keeping chart labels apart: rough text boxes and a placement for the Trends chart's average labels. */

export interface Box { x1: number; x2: number; y1: number; y2: number }
export const overlaps = (a: Box, b: Box) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;
/** Rough width of chart text (bold UI face), enough to keep labels apart. */
export const textWidth = (s: string, size: number) => s.length * size * 0.6;

/**
 * Baselines for the average labels, right-aligned at `xRight`: just above each line, or just below it when that
 * would collide with a bar's total or the other label. Placed in order, so the first gets first choice.
 */
export function placeAvgLabels(items: Array<{ lineY: number; text: string }>, avoid: Box[], xRight: number, minY: number, maxY: number): number[] {
  const taken = [...avoid];
  return items.map((it) => {
    const w = textWidth(it.text, 10);
    const box = (base: number): Box => ({ x1: xRight - w, x2: xRight, y1: base - 8, y2: base + 2 });
    const options = [it.lineY - 4, it.lineY + 11].map((base) => Math.max(minY, Math.min(maxY, base)));
    const base = options.find((o) => !taken.some((t) => overlaps(box(o), t))) ?? options[0];
    taken.push(box(base));
    return base;
  });
}

/** A bar's Unassigned amount gets its own label only when it's a part of the bar: not $0, and not all of it (then the total says it). */
export const showsUnassignedLabel = (unassigned: number, spent: number) => unassigned >= 0.005 && unassigned < spent - 0.005;

/**
 * Baseline for a small label on a stacked bar, or null when it can't fit cleanly. All sizes are in the chart's own
 * drawing units, which is the space the text is drawn in.
 *
 * Normally it sits just above the bottom part (which starts at `splitY`), on the top part. When the top part has no
 * room for it (or a line runs through every spot there), it goes inside the bottom part near its upper edge. It
 * stays inside the bar, clear of the given lines (limit markers, average lines), and inside the bar's rounded top and
 * bottom corners (`barRadius`) and the bottom part's rounded top corners (`splitRadius`), so nothing gets clipped.
 */
export function placeInBarLabel(o: { barTop: number; barBottom: number; splitY: number; lines: number[]; textW: number; barW: number; size?: number; barRadius?: number; splitRadius?: number }): number | null {
  const size = o.size ?? 9.5;
  if (o.textW > o.barW - 4) return null;
  const ascent = size * 0.78, descent = 2;
  const half = o.textW / 2 + 1.5;
  const r = Math.max(0, o.barRadius ?? 0), sr = Math.max(0, o.splitRadius ?? 0);
  // How far a rounded corner of radius `rad` cuts in from each side, `dist` in from where the curve starts.
  const cut = (rad: number, dist: number) => (rad <= 0 || dist >= rad ? 0 : rad - Math.sqrt(Math.max(0, rad * rad - (rad - Math.max(0, dist)) ** 2)));
  const roomAt = (y: number, inBottom: boolean) => o.barW / 2 - Math.max(cut(r, y - o.barTop), cut(r, o.barBottom - y), inBottom ? cut(sr, y - o.splitY) : 0);
  const fits = (base: number, inBottom: boolean) => {
    const y1 = base - ascent, y2 = base + descent;
    if (y1 < o.barTop + 2 || y2 > o.barBottom - 1.5) return false;
    if (inBottom ? y1 < o.splitY + 1.5 : y2 > o.splitY - 1.5) return false;
    if (Math.min(roomAt(y1, inBottom), roomAt(y2, inBottom)) < half) return false;
    return !o.lines.some((ly) => ly > y1 - 1.5 && ly < y2 + 1.5);
  };
  // Just above the split (and a little higher to step past a line), else just inside the bottom part's upper edge
  // (a little lower to clear its rounded corners or a line).
  const above = o.splitY - descent - 1.5;
  const inside = o.splitY + 1.5 + ascent;
  for (const b of [above, above - 6, above - 12]) if (fits(b, false)) return b;
  for (const b of [inside, inside + 3, inside + 6]) if (fits(b, true)) return b;
  return null;
}
