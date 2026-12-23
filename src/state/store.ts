import { create } from 'zustand';
import { msUntilNextMidnight, todayIso, type IsoDate } from '../engine/dates';
import { catchUpAutoPay } from '../engine/loans';
import { withPast } from '../engine/pastMoves';
import type { AppData } from '../engine/types';
import { makeDefaultData } from '../data/defaults';
import { loadAll, saveAll, storedRev } from '../data/storage';
import { requestPersistentStorage } from '../app/pwa';
import { onOtherCopies, tellOtherCopies } from './otherCopies';
import { dismissActions, toast } from './toast';

interface State {
  hydrated: boolean;
  data: AppData;
  /** Sandbox copy while What-if mode is on; edits go here and are thrown away unless kept. */
  whatIf: AppData | null;
  today: IsoDate;
  undoSnap: { label: string; data: AppData; whatIf: AppData | null } | null;
  /** Saving on this device is failing (usually a full phone). */
  saveFailing: boolean;
  /** The saved data couldn't be read at launch. Nothing is saved over it until the person decides. */
  unreadable: boolean;
  /** Counts the times this copy of the app picked up what another open copy saved (those changes aren't ours to sync). */
  adopted: number;
}

const initialToday = todayIso();
export const useStore = create<State>(() => ({
  hydrated: false,
  data: makeDefaultData(initialToday),
  whatIf: null,
  today: initialToday,
  undoSnap: null,
  saveFailing: false,
  unreadable: false,
  adopted: 0,
}));

export const useActive = () => useStore((s) => s.whatIf ?? s.data);
export const activeData = () => { const s = useStore.getState(); return s.whatIf ?? s.data; };

// ---------- persistence ----------
type Recipe = (d: AppData) => void;
let persistTimer: number | undefined;
let retryTimer: number | undefined;
let askedPersist = false;
/** The stored revision this copy of the app is up to date with. */
let rev = 0;
/** Changes made since the last save: edits can be repeated on newer data; a replacement (import, undo) stands as it is. */
let pending: { recipes: Recipe[]; replaced: boolean } | null = null;
let saving: Promise<void> = Promise.resolve();

function changed(recipe?: Recipe) {
  pending ??= { recipes: [], replaced: false };
  if (recipe) pending.recipes.push(recipe); else pending.replaced = true;
}

/** Shows what another open copy of the app saved, with this copy's unsaved edits (if any) made on top of it. */
async function adopt(): Promise<void> {
  const stored = await loadAll(useStore.getState().today);
  if (!stored.data || stored.rev <= rev) return;
  const s = useStore.getState();
  rev = stored.rev;
  // Something this copy replaced everything with (an import, an undo) is newer than what the other copy had.
  if (pending?.replaced) return;
  let data = stored.data;
  for (const recipe of pending?.recipes ?? []) {
    const next = structuredClone(data);
    try { recipe(next); data = next; } catch { /* what it changed is gone */ }
  }
  useStore.setState({ data, whatIf: s.whatIf && (pending || stored.source === 'second') ? s.whatIf : stored.whatIf, undoSnap: null, adopted: s.adopted + 1 });
  dismissActions();
}

/** Puts unsaved changes back when a save didn't happen, ahead of any made meanwhile. */
function putBack(mine: { recipes: Recipe[]; replaced: boolean }) {
  pending = { recipes: [...mine.recipes, ...(pending?.recipes ?? [])], replaced: mine.replaced || !!pending?.replaced };
}

async function save(): Promise<void> {
  window.clearTimeout(retryTimer);
  for (let attempt = 0; attempt < 4 && pending; attempt++) {
    const mine = pending;
    const s = useStore.getState();
    pending = null;
    const r = await saveAll(s.data, s.whatIf, rev);
    if (r.kind === 'newer') { putBack(mine); await adopt(); continue; }
    rev = r.rev;
    if (r.kind === 'failed') {
      // Keep trying the main copy. What a spare already holds is saved, so it mustn't be made a second time.
      putBack(r.spare ? { recipes: [], replaced: false } : mine);
      if (!s.saveFailing) useStore.setState({ saveFailing: true });
      if (r.spare) tellOtherCopies({ type: 'saved', rev });
      retryTimer = window.setTimeout(() => void flush(), 15_000);
      return;
    }
    if (s.saveFailing) useStore.setState({ saveFailing: false });
    tellOtherCopies({ type: 'saved', rev });
    if (!askedPersist && (s.data.bills.length || s.data.debts.length || s.data.spendEntries.length)) {
      askedPersist = true;
      void requestPersistentStorage();
    }
  }
}

/** Saves unsaved changes now. Does nothing when there are none, so an old tab that was only looked at never saves. */
function flush(): Promise<void> {
  window.clearTimeout(persistTimer);
  persistTimer = undefined;
  if (useStore.getState().unreadable) return saving;
  saving = saving.then(save, save);
  return saving;
}
function schedulePersist() {
  window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => void flush(), 250);
}

/** Picks up anything another open copy of the app saved since this one last looked. */
export async function catchUp(): Promise<void> {
  if (!useStore.getState().hydrated || useStore.getState().unreadable) return;
  if ((await storedRev()) <= rev) return;
  saving = saving.then(adopt, adopt);
  await saving;
}

// ---------- edits ----------
export interface UpdateOpts {
  /** Shows a toast with Undo, e.g. "Bill deleted". */
  undo?: string;
  /** Apply to the real data even while What-if mode is on. */
  real?: boolean;
  /**
   * What the change does to paydays that already happened: `keep` leaves their Bills moves as they were (an amount that
   * starts now, a pause); `correct` works them out again as if it was always so. Left out: nothing special.
   */
  past?: 'keep' | 'correct';
}

export function update(change: (d: AppData) => void, opts: UpdateOpts = {}) {
  const s = useStore.getState();
  const recipe: Recipe = opts.past ? (d) => withPast(d, change, opts.past!, s.today) : change;
  const target: 'data' | 'whatIf' = s.whatIf && !opts.real ? 'whatIf' : 'data';
  const next = structuredClone(s[target] as AppData);
  recipe(next);
  next.meta.updatedAt = new Date().toISOString();
  const patch: Partial<State> = { [target]: next } as Partial<State>;
  if (opts.undo) patch.undoSnap = { label: opts.undo, data: s.data, whatIf: s.whatIf };
  useStore.setState(patch);
  changed(target === 'data' ? recipe : () => undefined);
  schedulePersist();
  if (opts.undo) toast(opts.undo, { action: { label: 'Undo', run: undo } });
}

export function undo() {
  const s = useStore.getState();
  if (!s.undoSnap) return;
  useStore.setState({ data: s.undoSnap.data, whatIf: s.undoSnap.whatIf, undoSnap: null });
  changed();
  schedulePersist();
  toast('Undone.');
}

/** Replace everything (import, reset). Undo restores what was there before. */
export function replaceAll(next: AppData, label: string) {
  const s = useStore.getState();
  useStore.setState({ data: next, whatIf: null, undoSnap: { label, data: s.data, whatIf: s.whatIf } });
  changed();
  void flush();
  runDailyChores();
  toast(label, { action: { label: 'Undo', run: undo }, duration: 10000 });
}

// ---------- What-if ----------
export function startWhatIf() {
  const s = useStore.getState();
  if (s.whatIf) return;
  useStore.setState({ whatIf: structuredClone(s.data) });
  changed(() => undefined);
  schedulePersist();
}
export function keepWhatIf() {
  const s = useStore.getState();
  if (!s.whatIf) return;
  useStore.setState({ data: s.whatIf, whatIf: null, undoSnap: { label: 'What-if changes kept', data: s.data, whatIf: s.whatIf } });
  changed();
  schedulePersist();
  toast('Your What-if changes are saved.', { action: { label: 'Undo', run: undo } });
}
export function discardWhatIf() {
  const s = useStore.getState();
  if (!s.whatIf) return;
  useStore.setState({ whatIf: null });
  changed(() => undefined);
  schedulePersist();
  toast('What-if changes discarded.');
}

// ---------- today, midnight, automatic loan payments ----------
function applyAutoPay(d: AppData, today: IsoDate): { data: AppData; count: number } {
  let count = 0;
  const debts = d.debts.map((debt) => {
    const r = catchUpAutoPay(debt, today);
    count += r.applied.length;
    return r.debt;
  });
  const changed = debts.some((x, i) => x !== d.debts[i]);
  return { data: changed ? { ...d, debts } : d, count };
}

export function runDailyChores() {
  const s = useStore.getState();
  const tz = s.data.prefs.timeZone || 'America/New_York';
  const today = todayIso(tz);
  const real = applyAutoPay(s.data, today);
  const sandbox = s.whatIf ? applyAutoPay(s.whatIf, today) : null;
  const patch: Partial<State> = {};
  if (today !== s.today) patch.today = today;
  if (real.data !== s.data) patch.data = real.data;
  if (sandbox && sandbox.data !== s.whatIf) patch.whatIf = sandbox.data;
  if (Object.keys(patch).length) useStore.setState(patch);
  if (patch.data || patch.whatIf) {
    changed((d) => { d.debts = applyAutoPay(d, today).data.debts; });
    schedulePersist();
  }
  if (real.count) toast(`Applied ${real.count} scheduled loan payment${real.count === 1 ? '' : 's'}.`);
}

let midnightTimer: number | undefined;
function armMidnight() {
  window.clearTimeout(midnightTimer);
  const tz = useStore.getState().data.prefs.timeZone || 'America/New_York';
  midnightTimer = window.setTimeout(() => { runDailyChores(); armMidnight(); }, msUntilNextMidnight(tz));
}

let hydrating = false;
export async function hydrate() {
  if (hydrating) return;
  hydrating = true;
  const stored = await loadAll(todayIso(useStore.getState().data.prefs.timeZone));
  const { data, whatIf } = stored;
  rev = stored.rev;
  useStore.setState({ hydrated: true, unreadable: stored.unreadable, data: data ?? useStore.getState().data, whatIf, today: todayIso(data?.prefs.timeZone || 'America/New_York') });
  // The saved copies don't all match (or one is gone): save again, so every one is up to date.
  if (stored.heal) { changed(() => undefined); schedulePersist(); }
  if (stored.source === 'second' && data) toast('Your data was restored from a spare copy on this device.', { duration: 9000 });
  runDailyChores();
  armMidnight();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void flush();
    else void catchUp().finally(() => { if (pending) schedulePersist(); runDailyChores(); armMidnight(); });
  });
  window.addEventListener('pagehide', () => void flush());
  onOtherCopies((m) => { if (m.type === 'saved' && m.rev > rev) void catchUp(); });
}

/** After the saved data couldn't be read: carry on with an empty app (what's there gets replaced by the next change). */
export const startAnyway = () => useStore.setState({ unreadable: false });

/** Time-zone changes must re-check "today". */
export function setTimeZone(tz: string) {
  update((d) => { d.prefs.timeZone = tz; }, { real: true });
  runDailyChores();
  armMidnight();
}
