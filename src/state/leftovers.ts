/**
 * Data and a cloud sync connection that an older version left on this device when a save failed (see storage.ts).
 * They're only ever offered: nothing here changes the data or the cloud by itself.
 */
import { useMemo } from 'react';
import { create } from 'zustand';
import { looksBlank } from '../data/copies';
import { deleteLeftovers, leftoversSeen, markLeftoversSeen, readLeftovers, type Leftovers } from '../data/storage';
import { unusedConnection, useSync } from '../sync/sync';
import type { SyncConfig } from '../sync/engine';
import type { AppData } from '../engine/types';
import { useStore } from './store';

const useFound = create<Leftovers & { seen: boolean }>(() => ({ data: null, sync: null, seen: true }));

/** Call once the app has loaded its data. */
export function checkLeftovers(): void {
  const found = readLeftovers(useStore.getState().today);
  useFound.setState({ ...found, data: found.data && !looksBlank(found.data) ? found.data : null, seen: leftoversSeen() });
}

export function useFoundConnection(): SyncConfig | null {
  const raw = useFound((s) => s.sync);
  const phase = useSync((s) => s.phase);
  const name = useSync((s) => s.name);
  // Which one is on can change with the phase or the name.
  return useMemo(() => unusedConnection(raw), [raw, phase, name]);
}

export interface FoundCopies { data: AppData | null; connection: SyncConfig | null; seen: boolean }

/** What was found and isn't already in use; null when there's nothing to offer. */
export function useFoundCopies(): FoundCopies | null {
  const found = useFound();
  const connection = useFoundConnection();
  const current = useStore((s) => s.data);
  const same = useMemo(() => !!found.data && JSON.stringify(found.data) === JSON.stringify(current), [found.data, current]);
  const data = same ? null : found.data;
  return data || connection ? { data, connection, seen: found.seen } : null;
}

export function leftoversDecided(): void { markLeftoversSeen(); useFound.setState({ seen: true }); }
export function forgetLeftovers(): void { deleteLeftovers(); useFound.setState({ data: null, sync: null, seen: true }); }
