/**
 * On-device storage. Everything is saved in IndexedDB (via idb-keyval), with spares in localStorage and the browser's
 * file cache (see copies.ts for why three).
 * Nothing leaves the device from here; cloud sync (src/sync) uploads an encrypted copy only when it's turned on.
 */
import { createStore, get, promisifyRequest, set, type UseStore } from 'idb-keyval';
import type { AppData } from '../engine/types';
import { fingerprint, looksBlank, newestSpare, packCopy, pickCopy, readStamp, unpackCopy, type Stamp, type StoredCopy } from './copies';
import { upgradeData } from './upgrade';

const KEY_DATA = 'data.v1';
const KEY_STAMP = 'stamp.v1';
const KEY_WHATIF = 'whatif.v1';
const KEY_SYNC = 'sync.v1';
const LS_PREFIX = 'bills-planner:';
const LS_COPY = `${LS_PREFIX}copy.v1`;
const LS_SYNC_COPY = `${LS_PREFIX}sync-copy.v1`;
/**
 * Where versions up to December 2026 put the data and the sync connection when the database refused a save (a full
 * phone), without ever looking there again. This version never writes to these; it offers what it finds (leftovers).
 */
const LS_OLD_DATA = `${LS_PREFIX}data.v1`;
const LS_OLD_SYNC = `${LS_PREFIX}sync.v1`;
const LS_OLD_WHATIF = `${LS_PREFIX}whatif.v1`;
const LS_LEFTOVER_SEEN = `${LS_PREFIX}leftover-seen.v1`;

let idb: UseStore | null = null;
function store(): UseStore | null {
  if (idb) return idb;
  try {
    if (typeof indexedDB === 'undefined') return null;
    idb = createStore('bills-planner', 'kv');
    return idb;
  } catch {
    return null;
  }
}

const lsGet = (key: string): string | null => { try { return localStorage.getItem(key); } catch { return null; } };
const lsSet = (key: string, value: string): boolean => { try { localStorage.setItem(key, value); return true; } catch { return false; } };
const lsDel = (key: string) => { try { localStorage.removeItem(key); } catch { /* blocked */ } };

// The file cache. Each kind of copy has two slots used in turn, so a save that breaks halfway never costs the last good one.
const FILES = 'bills-planner-copies';
type FileKind = 'data' | 'sync';
const fileUrl = (kind: FileKind, slot: number) => new URL(`./saved-${kind}-${slot % 2}`, window.location.href).href;
const filesWork = () => typeof caches !== 'undefined' && typeof window !== 'undefined';
async function readFiles(kind: FileKind): Promise<string[]> {
  if (!filesWork()) return [];
  try {
    const c = await caches.open(FILES);
    const all = await Promise.all([0, 1].map(async (i) => { try { return (await (await c.match(fileUrl(kind, i)))?.text()) ?? null; } catch { return null; } }));
    return all.filter((t): t is string => t != null);
  } catch {
    return [];
  }
}
async function writeFile(kind: FileKind, slot: number, text: string): Promise<boolean> {
  if (!filesWork()) return false;
  try { await (await caches.open(FILES)).put(fileUrl(kind, slot), new Response(text)); return true; } catch { return false; }
}
async function deleteFiles(kind: FileKind, slots = [0, 1]): Promise<void> {
  if (!filesWork()) return;
  try { const c = await caches.open(FILES); await Promise.all(slots.map((i) => c.delete(fileUrl(kind, i)))); } catch { /* ignore */ }
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- the data ----------

export interface Loaded {
  data: AppData | null;
  whatIf: AppData | null;
  /** Revision of the copy that was opened (0 for data saved by older versions, or none). */
  rev: number;
  source: 'main' | 'second' | null;
  /** The copies don't all match (or one is missing), so save again. */
  heal: boolean;
  /** The database couldn't be read and there's no spare: there may be data in it, so don't save over it. */
  unreadable: boolean;
}

async function readMain(): Promise<{ copy: StoredCopy | null; whatIf: unknown; failed: boolean }> {
  const s = store();
  if (!s) return { copy: null, whatIf: undefined, failed: false };
  for (let attempt = 0; ; attempt++) {
    try {
      const [data, stamp, whatIf] = await s('readonly', (o) => Promise.all([
        promisifyRequest<unknown>(o.get(KEY_DATA)), promisifyRequest<Stamp | undefined>(o.get(KEY_STAMP)), promisifyRequest<unknown>(o.get(KEY_WHATIF)),
      ]));
      return { copy: data ? { data, stamp: stamp ?? null } : null, whatIf, failed: false };
    } catch {
      if (attempt >= 2) return { copy: null, whatIf: undefined, failed: true };
      await wait(250);
    }
  }
}

export async function loadAll(today: string): Promise<Loaded> {
  const [main, files] = await Promise.all([readMain(), readFiles('data')]);
  const local = unpackCopy(lsGet(LS_COPY)), file = newestSpare(files.map(unpackCopy));
  const spare = newestSpare([local, file]);
  const source = pickCopy(main.copy, spare);
  const copy = source === 'main' ? main.copy : source === 'second' ? spare : null;
  copyOpened = source === 'second';
  const print = copy ? fingerprint(JSON.stringify(copy.data)) : '';
  const rev = Math.max(main.copy?.stamp?.rev ?? 0, spare?.stamp?.rev ?? 0);
  const matches = (c: StoredCopy | null) => c?.stamp?.rev === rev && c.stamp.print === print;
  return {
    data: copy ? upgradeData(copy.data, today) : null,
    whatIf: main.whatIf ? upgradeData(main.whatIf, today) : null,
    rev,
    source,
    heal: !!copy && !(source === 'main' && matches(main.copy) && matches(local) && (matches(file) || !filesWork())),
    unreadable: main.failed && !copy,
  };
}
/** The data was opened from a spare, so the sync connection's bookkeeping may not match it. */
let copyOpened = false;

/** The newest revision saved by any open copy of the app. */
export async function storedRev(): Promise<number> {
  const second = readStamp(lsGet(LS_COPY))?.rev ?? 0;
  const s = store();
  if (!s) return second;
  try { return Math.max(second, (await get<Stamp>(KEY_STAMP, s))?.rev ?? 0); } catch { return second; }
}

export type SaveResult =
  | { kind: 'saved'; rev: number }
  /** Another open copy of the app saved since this one last looked. Nothing was written. */
  | { kind: 'newer' }
  /** The main copy couldn't be written (usually a full phone); `spare` tells whether a spare was. */
  | { kind: 'failed'; rev: number; spare: boolean };

/** Saves every copy as the revision after `base`, unless something newer than `base` is already there. */
export async function saveAll(data: AppData, whatIf: AppData | null, base: number): Promise<SaveResult> {
  if ((readStamp(lsGet(LS_COPY))?.rev ?? 0) > base) return { kind: 'newer' };
  const json = JSON.stringify(data);
  const stamp: Stamp = { rev: base + 1, at: new Date().toISOString(), print: fingerprint(json) };
  // First, because it's done at once: the page may be closing.
  const text = packCopy(stamp, json);
  const local = lsSet(LS_COPY, text);
  const spares = async () => {
    const file = await writeFile('data', stamp.rev, text);
    // Erased means erased: don't leave the data in the other slot.
    if (file && looksBlank(data)) await deleteFiles('data', [(stamp.rev + 1) % 2]);
    return local || file;
  };
  const s = store();
  if (!s) return (await spares()) ? { kind: 'saved', rev: stamp.rev } : { kind: 'failed', rev: base, spare: false };
  try {
    // The stored revision is checked in the same transaction as the save, so two open copies can't slip past each other.
    const newer = await s('readwrite', async (o) => {
      const stored = await promisifyRequest<Stamp | undefined>(o.get(KEY_STAMP));
      if ((stored?.rev ?? 0) > base) return true;
      o.put(JSON.parse(json) as unknown, KEY_DATA);
      o.put(stamp, KEY_STAMP);
      if (whatIf) o.put(whatIf, KEY_WHATIF); else o.delete(KEY_WHATIF);
      await promisifyRequest(o.transaction);
      return false;
    });
    if (newer) return { kind: 'newer' };
    await spares();
    return { kind: 'saved', rev: stamp.rev };
  } catch {
    const spare = await spares();
    return { kind: 'failed', rev: spare ? stamp.rev : base, spare };
  }
}

// ---------- the cloud sync connection ----------

/**
 * Cloud sync settings for this device (keys derived from the sync password, never the password itself).
 * `verify` means it came from a spare, so it can't be trusted to know what was last uploaded: compare first.
 */
export async function loadSyncConfig(): Promise<{ cfg: unknown; verify: boolean }> {
  const s = store();
  if (s) {
    try {
      const cfg = await get<unknown>(KEY_SYNC, s);
      if (cfg) return { cfg, verify: copyOpened };
    } catch { /* use a spare */ }
  }
  for (const raw of [lsGet(LS_SYNC_COPY), ...(await readFiles('sync'))]) {
    try { if (raw) return { cfg: JSON.parse(raw) as unknown, verify: true }; } catch { /* try the next */ }
  }
  return { cfg: undefined, verify: true };
}
let syncSlot = 0;

export async function saveSyncConfig(cfg: unknown): Promise<void> {
  const text = JSON.stringify(cfg);
  lsSet(LS_SYNC_COPY, text);
  const s = store();
  if (s) try { await set(KEY_SYNC, cfg, s); } catch { /* the spares have it */ }
  await writeFile('sync', syncSlot++, text);
}

export async function clearSyncConfig(): Promise<void> {
  lsDel(LS_SYNC_COPY);
  await deleteFiles('sync');
  const s = store();
  if (s) try { await s('readwrite', (o) => { o.delete(KEY_SYNC); return promisifyRequest(o.transaction); }); } catch { /* ignore */ }
}

// ---------- what older versions left behind ----------

export interface Leftovers { data: AppData | null; sync: unknown }

/** A copy of the data and the sync connection from when a save failed in an older version, if they're still here. */
export function readLeftovers(today: string): Leftovers {
  const parse = (raw: string | null): unknown => { try { return raw ? JSON.parse(raw) : null; } catch { return null; } };
  const data = parse(lsGet(LS_OLD_DATA));
  return { data: data ? upgradeData(data, today) : null, sync: parse(lsGet(LS_OLD_SYNC)) };
}
export const leftoversSeen = () => !!lsGet(LS_LEFTOVER_SEEN);
/** Stops pointing them out; they stay on the device until deleted. */
export const markLeftoversSeen = () => { lsSet(LS_LEFTOVER_SEEN, new Date().toISOString()); };
export const deleteLeftovers = () => { for (const k of [LS_OLD_DATA, LS_OLD_SYNC, LS_OLD_WHATIF, LS_LEFTOVER_SEEN]) lsDel(k); };
