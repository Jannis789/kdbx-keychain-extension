/**
 * Persistenter Debug-Ring-Puffer: schreibt die letzten 80 Diagnose-Zeilen
 * nach storage.local — damit ist der Log (a) über GET_DEBUG_LOG im Options-
 * UI sichtbar und (b) direkt aus dem Browser-Profil auf der Platte lesbar
 * (Leveldb), ohne dass der Nutzer irgendetwas anklicken muss.
 *
 * Bewusst OHNE Secrets: Passwörter tauchen nie auf, KDBX-Bytes nur als
 * Länge + 8-Zeichen-SHA-256-Kurzhash (reicht, um Dateien zu unterscheiden:
 * 735cf226… = test.kdbx, e32a3ad6… = export.kdbx).
 */
import type { KVStore } from '../features/vault/ports';

export interface DebugLogEntry {
  t: number;
  msg: string;
}

/** Empfänger für Diagnose-Zeilen (der Vault loggt darüber, ADR: Debug-Log). */
export type DebugSink = (msg: string) => void;

const KEY = 'kdbx.debugLog';
const MAX = 80;

let sink: DebugSink | null = null;

/** Einmal beim SW-Start binden; danach dlog() aus beliebigem Kontext. */
export function initDebugLog(kv: KVStore): void {
  let queue: Promise<void> = Promise.resolve();
  sink = (msg) => {
    // Schreibzugriffe serialisieren; Logging darf selbst nie knallen.
    queue = queue
      .then(async () => {
        const prev = ((await kv.get(KEY)) as DebugLogEntry[] | undefined) ?? [];
        prev.push({ t: Date.now(), msg });
        await kv.set(KEY, prev.slice(-MAX));
      })
      .catch(() => undefined);
  };
}

/** Fire-and-forget Diagnose-Zeile. */
export function dlog(msg: string): void {
  sink?.(msg);
}

/** Ganzen Puffer lesen (GET_DEBUG_LOG / Diagnose). */
export async function readDebugLog(kv: KVStore): Promise<DebugLogEntry[]> {
  return ((await kv.get(KEY)) as DebugLogEntry[] | undefined) ?? [];
}

/** 8-Hex-Zeichen-Kurzhash von Bytes — Identifikation, nicht Integrität. */
export async function sha8(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes.slice().buffer);
  return Array.from(new Uint8Array(digest).slice(0, 4))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
