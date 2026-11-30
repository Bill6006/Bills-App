/**
 * How much of the screen the on-screen keyboard covers, from the visual viewport: Android Chrome and iOS Safari slide
 * the keyboard over the page without resizing it, so a sheet pinned to the bottom would sit behind it.
 */
export function keyboardInset(innerHeight: number, vvHeight: number, vvOffsetTop: number): number {
  const kb = Math.round(innerHeight - vvHeight - vvOffsetTop);
  // Small differences are browser chrome (the address bar sliding), not a keyboard.
  return kb > 80 ? kb : 0;
}
