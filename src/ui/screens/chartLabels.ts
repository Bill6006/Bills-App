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

/**
 * Baseline for a small label on a stacked bar, sitting just above the bar's bottom part (which ends at `splitY`), or
 * null when it can't fit cleanly. It must stay inside the bar, clear of the given horizontal lines (limit markers,
 * average lines) and fit the bar's width. Tries just above the split, a little higher, then just inside the top of
 * the bottom part.
 */
export function placeInBarLabel(o: { barTop: number; barBottom: number; splitY: number; lines: number[]; textW: number; barW: number; size?: number }): number | null {
  const size = o.size ?? 9.5;
  if (o.textW > o.barW - 4) return null;
  const ascent = size * 0.78, descent = 2;
  const fits = (base: number) => {
    const y1 = base - ascent, y2 = base + descent;
    if (y1 < o.barTop + 2 || y2 > o.barBottom - 1.5) return false;
    return !o.lines.some((ly) => ly > y1 - 1.5 && ly < y2 + 1.5);
  };
  const above = o.splitY - descent - 1.5;
  const inside = o.splitY + ascent + 2;
  return [above, above - 6, above - 12, inside].find(fits) ?? null;
}
