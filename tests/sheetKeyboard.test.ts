import { describe, expect, it } from 'vitest';
import { keyboardInset } from '../src/ui/components/keyboard';

describe('sheets and the on-screen keyboard', () => {
  it('lifts sheets by the height the keyboard covers', () => {
    // A 915px-tall screen with a 340px keyboard showing.
    expect(keyboardInset(915, 575, 0)).toBe(340);
    // The browser scrolled the visible area down a little: still the part the keyboard hides.
    expect(keyboardInset(915, 575, 40)).toBe(300);
  });

  it("ignores small differences like the address bar sliding, and no keyboard at all", () => {
    expect(keyboardInset(915, 915, 0)).toBe(0);
    expect(keyboardInset(915, 860, 0)).toBe(0);
  });
});
