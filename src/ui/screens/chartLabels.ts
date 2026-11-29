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
