/**
 * Nutzereinstellungen: Auto-Lock, Dropbox-Pfade. Pure — ohne Browser testbar.
 */

export interface Settings {
  /** Minuten Inaktivität bis Auto-Lock; 0 = nie (ADR-004: Default 15). */
  autoLockMinutes: number;
  /** KDBX-Pfad im Cloud-Speicher (Dropbox-Root relativ). */
  remotePath: string;
  /**
   * Optionaler Pfad zum Keyfile (`.key`/`.keyx`) im Cloud-Speicher.
   *
   * Bewusst **kein** Teil des Syncs (ADR-005 gilt nur für die KDBX): ein
   * One-Shot-Download beim Entsperren, danach nur im RAM (storage.session) —
   * keine rev, kein Push, keine Konflikte. `''` = kein Remote-Keyfile.
   */
  keyfilePath: string;
}

export const DEFAULT_SETTINGS: Settings = {
  autoLockMinutes: 15,
  // Repo-Fallback; Host-Deploy (ADR-012, managed.remotePath) übersteuert via
  // Seed vor mergeSettings — siehe vault.doInit.
  remotePath: '/kdbx-keychain/test.kdbx',
  keyfilePath: '',
};

/**
 * Patch anwenden, sonst nichts: ungültige Werte werden abgelehnt, nicht
 * zurechtgebogen (die Options-Seite zeigt die Meldung als Toast).
 */
export function mergeSettings(current: Settings, patch: Partial<Settings>): Settings {
  const next: Settings = { ...current, ...patch };
  if (
    !Number.isInteger(next.autoLockMinutes) ||
    next.autoLockMinutes < 0 ||
    next.autoLockMinutes > 1440
  ) {
    throw new Error(
      `Auto-Lock: ganze Minuten 0–1440 erwartet, kam: ${String(next.autoLockMinutes)}`,
    );
  }
  if (typeof next.remotePath !== 'string' || !next.remotePath.startsWith('/')) {
    throw new Error(`Dropbox-Pfad muss im Root beginnen ("/…"), kam: "${String(next.remotePath)}"`);
  }
  if (
    typeof next.keyfilePath !== 'string' ||
    (next.keyfilePath !== '' && !next.keyfilePath.startsWith('/'))
  ) {
    throw new Error(
      `Keyfile-Pfad muss leer oder im Root beginnen ("/…"), kam: "${String(next.keyfilePath)}"`,
    );
  }
  return next;
}
