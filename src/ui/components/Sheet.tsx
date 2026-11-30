import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react';
import { closeSheet, useSheets } from '../../state/sheets';
import { IconClose } from '../icons';
import { keyboardInset } from './keyboard';

const SheetCtx = createContext<{ id: number; closing: boolean }>({ id: 0, closing: false });

/** Renders every open sheet; place once at the app root. */
/**
 * While sheets are open and the keyboard is up, pin sheets to the keyboard's top edge: the bottom of the visible area
 * (the visual viewport), measured from the top of the page rather than from the window height, which some phones
 * report taller than the area sheets are placed in. Re-measured as the keyboard slides in, when focus moves between
 * fields, and a few times a second while it's up (switching between the letter keyboard and the shorter number pad
 * doesn't always report a resize). Only a change in the measurement touches the page.
 */
function useKeyboardInset(active: boolean) {
  useEffect(() => {
    const vv = window.visualViewport;
    const root = document.documentElement;
    let last = '';
    let poll = 0;
    const clear = () => {
      last = '';
      window.clearInterval(poll);
      poll = 0;
      root.style.removeProperty('--sheet-bottom');
      root.style.removeProperty('--sheet-room');
      root.classList.remove('kb-open');
    };
    if (!active || !vv) { clear(); return; }
    const set = () => {
      if (keyboardInset(window.innerHeight, vv.height, vv.offsetTop) > 0) {
        const bottom = Math.round(vv.offsetTop + vv.height), room = Math.round(vv.height);
        const key = `${bottom}|${room}`;
        if (key !== last) {
          last = key;
          root.style.setProperty('--sheet-bottom', `calc(100% - ${bottom}px)`);
          root.style.setProperty('--sheet-room', `${room}px`);
          root.classList.add('kb-open');
        }
        if (!poll) poll = window.setInterval(set, 250);
      } else if (last || poll) clear();
    };
    const timers: number[] = [];
    const settle = () => { set(); for (const ms of [120, 320, 650]) timers.push(window.setTimeout(set, ms)); };
    set();
    vv.addEventListener('resize', set);
    vv.addEventListener('scroll', set);
    window.addEventListener('resize', set);
    document.addEventListener('focusin', settle);
    document.addEventListener('focusout', settle);
    return () => {
      vv.removeEventListener('resize', set);
      vv.removeEventListener('scroll', set);
      window.removeEventListener('resize', set);
      document.removeEventListener('focusin', settle);
      document.removeEventListener('focusout', settle);
      for (const t of timers) window.clearTimeout(t);
      clear();
    };
  }, [active]);
}

export function SheetHost() {
  const stack = useSheets((s) => s.stack);
  useKeyboardInset(stack.length > 0);
  return (
    <>
      {stack.map((e) => (
        <SheetCtx.Provider key={e.id} value={{ id: e.id, closing: e.closing }}>
          <div className={`scrim${e.closing ? ' closing' : ''}`} onClick={() => closeSheet(e.id)} />
          {e.render(() => closeSheet(e.id))}
        </SheetCtx.Provider>
      ))}
    </>
  );
}

export interface SheetProps {
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  eyebrow?: ReactNode;
  headerAction?: ReactNode;
  label?: string;
}

/** A bottom sheet on phones and a centered dialog on wider screens. Swipe down on the header to close. */
export function Sheet({ title, onClose, children, footer, eyebrow, headerAction, label }: SheetProps) {
  const ref = useRef<HTMLDivElement>(null);
  const { id, closing } = useContext(SheetCtx);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const prev = document.activeElement as HTMLElement | null;
    const t = window.setTimeout(() => {
      const auto = el.querySelector<HTMLElement>('[data-autofocus]');
      (auto || el).focus({ preventScroll: true });
    }, 80);
    // Escape closes the top sheet even when focus was lost (e.g. the button you tapped disappeared).
    const onDocKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const open = useSheets.getState().stack.filter((x) => !x.closing);
      if (open[open.length - 1]?.id !== id) return;
      e.preventDefault();
      closeRef.current();
    };
    const onFocusOut = (e: FocusEvent) => {
      if (e.relatedTarget) return;
      requestAnimationFrame(() => { if (document.activeElement === document.body && el.isConnected) el.focus({ preventScroll: true }); });
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Tab') {
        const items = Array.from(el.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')).filter((x) => !x.hasAttribute('disabled'));
        if (!items.length) return;
        const a = items[0], b = items[items.length - 1];
        if (e.shiftKey && document.activeElement === a) { e.preventDefault(); b.focus(); }
        else if (!e.shiftKey && document.activeElement === b) { e.preventDefault(); a.focus(); }
      }
    };
    el.addEventListener('keydown', onKey);
    el.addEventListener('focusout', onFocusOut);
    document.addEventListener('keydown', onDocKey);
    const body = document.body;
    const prevOverflow = body.style.overflow;
    body.style.overflow = 'hidden';
    return () => {
      window.clearTimeout(t);
      el.removeEventListener('keydown', onKey);
      el.removeEventListener('focusout', onFocusOut);
      document.removeEventListener('keydown', onDocKey);
      body.style.overflow = prevOverflow;
      prev?.focus?.({ preventScroll: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Swipe down on the header to dismiss (phones only).
  useEffect(() => {
    const el = ref.current;
    const grab = el?.querySelector<HTMLElement>('.sheet-drag');
    if (!el || !grab) return;
    let startY = 0, dy = 0, active = false;
    const down = (e: PointerEvent) => {
      if (window.matchMedia('(min-width: 760px)').matches) return;
      if ((e.target as HTMLElement).closest('button')) return;
      active = true; startY = e.clientY; dy = 0;
      el.style.transition = 'none';
      grab.setPointerCapture(e.pointerId);
    };
    const move = (e: PointerEvent) => {
      if (!active) return;
      dy = Math.max(0, e.clientY - startY);
      el.style.transform = `translateY(${dy}px)`;
    };
    const up = () => {
      if (!active) return;
      active = false;
      el.style.transition = 'transform 220ms cubic-bezier(.22,1,.36,1)';
      if (dy > 110) closeRef.current();
      else el.style.transform = '';
    };
    grab.addEventListener('pointerdown', down);
    grab.addEventListener('pointermove', move);
    grab.addEventListener('pointerup', up);
    grab.addEventListener('pointercancel', up);
    return () => {
      grab.removeEventListener('pointerdown', down);
      grab.removeEventListener('pointermove', move);
      grab.removeEventListener('pointerup', up);
      grab.removeEventListener('pointercancel', up);
    };
  }, []);

  return (
    <div ref={ref} className={`sheet${closing ? ' closing' : ''}`} role="dialog" aria-modal="true"
      aria-label={label || (typeof title === 'string' ? title : undefined)} tabIndex={-1}>
      <div className="sheet-drag">
        <div className="sheet-grab" aria-hidden="true" />
        <div className="sheet-head">
          <div className="grow">
            {eyebrow && <div className="eyebrow">{eyebrow}</div>}
            <h2>{title}</h2>
          </div>
          {headerAction}
          <button type="button" className="icon-btn plain" onClick={onClose} aria-label="Close"><IconClose /></button>
        </div>
      </div>
      <div className="sheet-body">{children}</div>
      {footer && <div className="sheet-foot">{footer}</div>}
    </div>
  );
}
