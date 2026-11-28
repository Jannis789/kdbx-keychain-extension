/**
 * Message-Vertrag zwischen Popup/Options (UI-Kontexte) und dem Background
 * (Vault). Content-Scripts erhalten einen separaten Typ (FILL_INTO_DOM),
 * der vom Router bewusst NICHT beantwortet wird.
 */
import type { EntryFields, KeychainEntry } from '@kdbx-keychain/core';
import type { Settings } from '@kdbx-keychain/core';

export type CopyableField = 'username' | 'password' | 'totp' | `custom:${string}`;

export interface SyncInfo {
  connected: boolean;
  rev: string;
  /** Lokale Mutationen, die noch nicht auf Dropbox sind. */
  dirty: boolean;
  /** Zeitpunkt der letzten Bestätigung „Stand ist der Remote-Stand" (Poll zählt mit). */
  lastSyncAt: number | null;
  lastError: string | null;
  /** ADR-005: Konflikt nie still lösen — Dialog im Popup. */
  conflict: { remoteRev: string } | null;
}

/**
 * Ergebnis eines Abgleichs. `unchanged` gibt es nur beim Poll (rev gleich,
 * nichts geladen); `cached` = nur der Disk-Cache wurde aktualisiert (gesperrt);
 * `local-changes` = beide Seiten geändert, Konflikt-Entscheidung nötig.
 */
export type SyncResult = 'synced' | 'cached' | 'local-changes' | 'unchanged';

export interface Snapshot {
  unlocked: boolean;
  settings: Settings;
  sync: SyncInfo;
  /** Keyfile-Herkunft (nie der Inhalt): `local` = hier gewählt, `dropbox` = Pfad konfiguriert. */
  keyfile: KeyfileInfo | null;
}

export interface KeyfileInfo {
  name: string;
  source: 'local' | 'dropbox';
}

export interface FillResult {
  username: boolean;
  password: boolean;
  totp: boolean;
  /** Noch nicht alles gefüllt — der Auftrag bleibt im Tab offen (mehrstufiger Login). */
  pending: boolean;
}

/** Feldwerte fürs Content-Script (auch: offener Auftrag über eine Navigation). */
export interface FillValues {
  username?: string;
  password?: string;
  totp?: string;
}

export type TotpInfo = { code: string; remainingSeconds: number };

export type RuntimeMessage =
  | { type: 'UNLOCK'; password: string; keyFileBase64?: string }
  | { type: 'PREFILL_KEYFILE' }
  | { type: 'LOCK' }
  | { type: 'LOCK_STATE' }
  | { type: 'LIST'; query?: string }
  | { type: 'GET_ENTRY'; entryId: string }
  | { type: 'MATCH_URL'; url: string }
  /** Liefert den Feldwert — geschrieben wird im Popup (dort: Fokus + Geste). */
  | { type: 'READ_FIELD'; entryId: string; field: CopyableField }
  | { type: 'TOTP_NOW'; entryId: string }
  | { type: 'FILL'; entryId: string }
  | { type: 'CREATE_ENTRY'; fields: EntryFields }
  | { type: 'UPDATE_ENTRY'; entryId: string; patch: Partial<EntryFields>; clearTotp?: boolean }
  | { type: 'DELETE_ENTRY'; entryId: string }
  /** Manueller Reload: offene lokale Änderungen nachreichen, dann Remote holen. */
  | { type: 'SYNC_NOW' }
  /** Poll: prüft nur die Remote-rev und lädt bei Abweichung. */
  | { type: 'SYNC_POLL' }
  | { type: 'CONFLICT_RESOLVE'; mode: 'push' | 'pull' }
  | { type: 'CONNECT_DROPBOX' }
  /** Ohne Redirect-URI: Tab öffnen, Dropbox zeigt den Code an. */
  | { type: 'DROPBOX_CODE_START' }
  | { type: 'DROPBOX_CODE_FINISH'; code: string }
  | { type: 'SET_REFRESH_TOKEN'; refreshToken: string }
  | { type: 'DISCONNECT_DROPBOX' }
  | { type: 'SET_SETTINGS'; patch: Partial<Settings> }
  /** Datei-Auswahl (Options): Dateien im Dropbox-App-Scope nach Endung. */
  | { type: 'LIST_REMOTE_FILES'; suffixes?: string[] }
  /** Options: lokale `.key`-Datei (One-Shot, nur in der Session). */
  | { type: 'SET_KEYFILE_LOCAL'; name: string; b64: string }
  | { type: 'CLEAR_KEYFILE' }
  | { type: 'GET_DROPBOX_APP' }
  | { type: 'SET_DROPBOX_APP'; appKey: string; appSecret: string }
  | { type: 'FILL_INTO_DOM'; username?: string; password?: string; totp?: string };

export interface RuntimeResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}
