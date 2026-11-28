/**
 * Port: Cloud-Speicher. Implementierung: `adapters/dropbox.ts` (ADR-002/ADR-005).
 * Bewusst nur zwei Operationen — mehr braucht der Sync nicht.
 */

export type CloudPutResult =
  | { ok: true; newRev: string }
  | { ok: false; reason: 'conflict'; currentRev: string }
  | { ok: false; reason: 'network'; detail?: string };

/** Eintrag aus `listKdbxFiles` — nur was die Datei-Auswahl braucht. */
export interface RemoteFile {
  path: string;
  name: string;
  bytes: number;
  /** ISO-Zeit von Dropbox (`server_modified`). */
  modified: string;
}

export interface CloudPort {
  fetchLatest(remotePath: string): Promise<{ bytes: Uint8Array; rev: string }>;
  /** Alle KDBX-Dateien im App-Scope (rekursiv) — Grundlage der Datei-Auswahl. */
  listKdbxFiles(): Promise<RemoteFile[]>;
  /**
   * Nur die rev, ohne Download (Dropbox: `files/get_metadata`) — Grundlage
   * fürs Polling. `''` = nicht lesbar; ein Poll ist best-effort und macht aus
   * einem Netzwerk-Hänger keine Fehlermeldung.
   */
  fetchRev(remotePath: string): Promise<string>;
  /** Optimistische Nebenläufigkeit: nur schreiben, wenn `rev` unverändert (ADR-005). */
  putIfUnchanged(
    remotePath: string,
    bytes: Uint8Array,
    expectedRev: string,
  ): Promise<CloudPutResult>;
}
