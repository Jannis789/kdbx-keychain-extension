/**
 * Dropbox-App-Credentials (ADR-007/ADR-012).
 *
 * Der App-Key gehört **zum Projekt** — er steht als Build-Default im Code,
 * genau wie bei Tusk (`static_data.dropbox.client_id`). Er ist öffentlich:
 * der implizite Grant kennt kein Secret, das man verstecken müsste. Ein
 * Host-Deploy (`chrome.storage.managed`) kann ihn überschreiben; sonst gilt
 * der Default.
 *
 * Kein Token hier: der Access-Token entsteht beim „Verbinden" (OAuth) und
 * liegt in `storage.session` (Vault), nicht in der Konfiguration.
 */
import { DEFAULT_DROPBOX_APP_KEY } from './dropbox-app';

/** Host-Deploy (nix/Enterprise-Policy): chrome.storage.managed. */
export interface ManagedConfig {
  appKey: string;
  remotePath: string;
}

const MANAGED_KEYS: (keyof ManagedConfig)[] = ['appKey', 'remotePath'];

const EMPTY_MANAGED: ManagedConfig = { appKey: '', remotePath: '' };

let managed: ManagedConfig = EMPTY_MANAGED;

export async function loadDropboxAppConfig(): Promise<void> {
  // Kein Managed-Deploy ist ein legitimer Zustand (ExtensionError des
  // Browsers), kein Fehler.
  const hostValues = await new Promise<Partial<ManagedConfig> | undefined>((resolve) => {
    chrome.storage.managed.get(MANAGED_KEYS, (res) => {
      void chrome.runtime.lastError;
      resolve(res as Partial<ManagedConfig> | undefined);
    });
  });
  managed = { ...EMPTY_MANAGED, ...hostValues };
}

/** Host-Deploy > Build-Default (ADR-012). */
export function resolvedAppKey(): string {
  return managed.appKey || DEFAULT_DROPBOX_APP_KEY;
}

export function resolvedRemotePath(): string {
  return managed.remotePath;
}

export function hasResolvedAppKey(): boolean {
  return resolvedAppKey() !== '';
}
