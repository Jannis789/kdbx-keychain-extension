/**
 * Port: Cloud-Speicher. Implementierung: `adapters/dropbox.ts` (ADR-002/ADR-005).
 * Bewusst nur zwei Operationen — mehr braucht der Sync nicht.
 */

export type CloudPutResult =
  | { ok: true; newRev: string }
  | { ok: false; reason: 'conflict'; currentRev: string }
  | { ok: false; reason: 'network'; detail?: string };

/** Eintrag aus `listFiles` — nur was die Datei-Auswahl braucht. */
export interface RemoteFile {
  path: string;
  name: string;
  bytes: number;
  /** ISO-Zeit von Dropbox (`server_modified`). */
  modified: string;
}

export interface CloudPort {
  fetchLatest(remotePath: string): Promise<{ bytes: Uint8Array; rev: string }>;
  /**
   * Dateien im App-Scope (rekursiv), gefiltert über Datei-Endungen —
   * Grundlage der Auswahl von KDBX (`['.kdbx']`) und Keyfile (`['.key', '.keyx']`).
   */
  listFiles(suffixes: readonly string[]): Promise<RemoteFile[]>;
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
