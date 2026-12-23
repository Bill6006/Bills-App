import { create } from 'zustand';
import { registerSW } from 'virtual:pwa-register';
import { toast } from '../state/toast';

/** Set once a new version has been downloaded; `refresh` switches to it. */
export const useUpdate = create<{ refresh: (() => void) | null }>(() => ({ refresh: null }));

/** Registers the service worker and offers a one-tap refresh when a new version has been deployed. */
export function initPwa() {
  if (!('serviceWorker' in navigator)) return;
  const updateSW = registerSW({
    immediate: true,
    onNeedRefresh() {
      const refresh = () => void updateSW(true);
      // The message can be closed; Home and Settings keep offering the update until it's done.
      useUpdate.setState({ refresh });
      toast('A new version of Bills Planner is ready.', { duration: 0, action: { label: 'Refresh', run: refresh } });
    },
    onOfflineReady() {
      toast('Saved for offline use.');
    },
  });
}

/** Ask the browser not to evict our storage when the device is low on space. */
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    if (navigator.storage?.persisted && (await navigator.storage.persisted())) return true;
    if (navigator.storage?.persist) return await navigator.storage.persist();
  } catch {
    /* not supported */
  }
  return false;
}
