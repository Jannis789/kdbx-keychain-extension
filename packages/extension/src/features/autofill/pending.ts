/**
 * Offener Fill-Auftrag pro Tab (ADR-006, Amendment mehrstufiger Login).
 *
 * Wenn nach dem Fill noch Werte offen sind, merkt sich der Background sie für
 * diesen Tab — kurzlebig in `storage.session` (RAM, stirbt mit dem Browser) und
 * mit TTL. Nach einer Navigation (`tabs.onUpdated`) setzt der Background den
 * Auftrag im neuen Dokument fort. Das ist weiterhin User-Intent: der Auftrag
 * entsteht nur durch Popup/Kontextmenü/Shortcut und verfällt nach `TTL_MS`.
 */
import type { FillValues } from '../../shared/messages';
import { chromeKV } from '../../platform/storage';

const TTL_MS = 60_000;

interface Stored {
  until: number;
  values: FillValues;
}

const store = chromeKV(chrome.storage.session);
const key = (tabId: number): string => `kdbx.fill.${tabId}`;

export async function rememberPendingFill(tabId: number, values: FillValues): Promise<void> {
  await store.set(key(tabId), { until: Date.now() + TTL_MS, values } satisfies Stored);
}

export async function takePendingFill(tabId: number): Promise<FillValues | null> {
  const stored = (await store.get(key(tabId))) as Stored | undefined;
  if (!stored) return null;
  if (stored.until < Date.now()) {
    await clearPendingFill(tabId);
    return null;
  }
  return stored.values;
}

export async function clearPendingFill(tabId: number): Promise<void> {
  await store.remove(key(tabId));
}
