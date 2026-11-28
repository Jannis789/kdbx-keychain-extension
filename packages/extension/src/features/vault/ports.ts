/**
 * Ports des Vaults (Dependency Inversion): der Vault kennt nur diese
 * Schnittstellen — die Browser-Adapter liegen in `platform/`, Tests faken sie.
 */
import type { CloudPort } from '@kdbx-keychain/core';

export interface KVStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface AlarmScheduler {
  create(name: string, delaySeconds: number): Promise<void>;
  clear(name: string): Promise<void>;
}

/**
 * Baut den Cloud-Adapter. Der Vault liefert die Token-Quellen als Callbacks:
 * `getToken` gibt den gültigen Access-Token (verlängert bei Ablauf passiv),
 * `refreshToken` erzwingt eine passive Re-Autorisierung (401-Pfad).
 */
export type CloudFactory = (opts: {
  getToken(): Promise<string>;
  refreshToken(): Promise<string>;
}) => CloudPort | null;
