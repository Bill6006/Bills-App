/** Messages between open copies of the app on this device (the installed app and any browser tabs). */
export type CopyMessage =
  | { type: 'saved'; rev: number }
  /** Cloud sync was turned on or off, or its connection changed. */
  | { type: 'sync' };

const channel = typeof BroadcastChannel === 'undefined' || typeof window === 'undefined' ? null : new BroadcastChannel('bills-planner');

export function tellOtherCopies(m: CopyMessage): void {
  try { channel?.postMessage(m); } catch { /* closed */ }
}
export function onOtherCopies(fn: (m: CopyMessage) => void): void {
  channel?.addEventListener('message', (e: MessageEvent<CopyMessage>) => fn(e.data));
}
