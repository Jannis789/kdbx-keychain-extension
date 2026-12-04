/**
 * Nutzereinstellungen: „Restart in“, Dropbox-Pfad. Pure — ohne Browser testbar.
 */

/** Zulässige Minuten-Optionen von „Restart in“ (Inaktivität bis zum Auto-Lock). */
export const RESTART_MINUTES = [1, 3, 5, 10, 15, 30] as const;

/** Minuten-Wert aus RESTART_MINUTES. */
export type RestartMinutes = (typeof RESTART_MINUTES)[number];

/**
 * „Restart in“ — wann der Tresor nach dem Entsperren wieder sperrt:
 *  - Minuten: Auto-Lock nach X Minuten **Inaktivität** (chrome.alarms, ADR-004)
 *  - `every-launch`: offen bis zum Browser-Ende — nach jedem Browserstart
 *    einmal entsperren (Zugangsdaten nur im RAM, `storage.session`)
 *  - `never`: dauerhaft offen — das Master-Passwort liegt dann zusätzlich auf
 *    der Platte (`storage.local`, ADR-004-Amendment „Restart in“) und der
 *    Tresor öffnet sich nach dem Browser-Neustart selbst wieder.
 */
export type RestartIn = RestartMinutes | 'every-launch' | 'never';

export interface Settings {
  /** „Restart in“ — s. {@link RestartIn}. Default `never`. */
  restartIn: RestartIn;
  /** KDBX-Pfad im Cloud-Speicher (Dropbox-Root relativ). */
  remotePath: string;
}

export const DEFAULT_SETTINGS: Settings = {
  restartIn: 'never',
  // Repo-Fallback; Host-Deploy (ADR-012, managed.remotePath) übersteuert via
  // Seed vor mergeSettings — siehe vault.doInit.
  remotePath: '/Apps/KeeWeb/export.kdbx',
};

function isRestartIn(value: unknown): value is RestartIn {
  return (
    (typeof value === 'number' && (RESTART_MINUTES as readonly number[]).includes(value)) ||
    value === 'every-launch' ||
    value === 'never'
  );
}

/** Legacy-Mapping (autoLockMinutes, bis 2026-12): 0 = „nie sperren in dieser Session“. */
function restartInFromLegacy(minutes: number): RestartIn {
  if (minutes === 0) return 'every-launch';
  if ((RESTART_MINUTES as readonly number[]).includes(minutes)) return minutes as RestartMinutes;
  return 15; // alter Default — Werte außerhalb der Liste laufen auf ihn zusammen
}

/**
 * Patch anwenden, sonst nichts: ungültige Werte werden abgelehnt, nicht
 * zurechtgebogen (die Options-Seite zeigt die Meldung als Toast).
 *
 * Migration: bis 2026-12 hieß das Feld `autoLockMinutes` (0–1440, 0 = nie).
 * Gespeicherte Alt-Werte werden hier auf `restartIn` abgebildet — ein
 * explizites `restartIn` im Patch gewinnt. `autoLockMinutes` wird nach der
 * Migration aus dem Ergebnis entfernt, damit nichts Totes persistiert.
 */
export function mergeSettings(
  current: Settings,
  patch: Partial<Settings> & { autoLockMinutes?: number },
): Settings {
  const next: Settings & { autoLockMinutes?: number } = { ...current, ...patch };
  if (patch.restartIn === undefined && patch.autoLockMinutes !== undefined) {
    next.restartIn = restartInFromLegacy(patch.autoLockMinutes);
  }
  delete next.autoLockMinutes;
  if (!isRestartIn(next.restartIn)) {
    throw new Error(
      `Restart in: 1, 3, 5, 10, 15 oder 30 Minuten, "every-launch" oder "never" erwartet, kam: ${String(next.restartIn)}`,
    );
  }
  if (typeof next.remotePath !== 'string' || !next.remotePath.startsWith('/')) {
    throw new Error(`Dropbox-Pfad muss im Root beginnen ("/…"), kam: "${String(next.remotePath)}"`);
  }
  return next;
}
