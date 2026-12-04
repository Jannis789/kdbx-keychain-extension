import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SETTINGS,
  RESTART_MINUTES,
  mergeSettings,
  type RestartIn,
} from './settings';

describe('mergeSettings — restartIn', () => {
  it('Default ist "never" (Tresor bleibt dauerhaft offen)', () => {
    expect(DEFAULT_SETTINGS.restartIn).toBe('never');
  });

  it('patched nur übergebene Felder', () => {
    const merged = mergeSettings(DEFAULT_SETTINGS, { restartIn: 5 });
    expect(merged.restartIn).toBe(5);
    expect(merged.remotePath).toBe(DEFAULT_SETTINGS.remotePath);
  });

  it('akzeptiert alle Restart-in-Optionen', () => {
    const options: RestartIn[] = [...RESTART_MINUTES, 'every-launch', 'never'];
    for (const option of options) {
      expect(mergeSettings(DEFAULT_SETTINGS, { restartIn: option }).restartIn).toBe(option);
    }
  });

  it('lehnt ungültige Werte ab, statt sie umzubiegen', () => {
    const invalid: unknown[] = [0, 7, 60, 15.5, Number.NaN, 'Infinity', 'unendlich', null];
    for (const value of invalid) {
      expect(() => mergeSettings(DEFAULT_SETTINGS, { restartIn: value as RestartIn })).toThrow(
        /Restart in/,
      );
    }
  });

  it('migriert das Legacy-Feld autoLockMinutes: 0 → every-launch, Passung → Minuten, Rest → alter Default 15', () => {
    expect(mergeSettings(DEFAULT_SETTINGS, { autoLockMinutes: 0 }).restartIn).toBe('every-launch');
    expect(mergeSettings(DEFAULT_SETTINGS, { autoLockMinutes: 15 }).restartIn).toBe(15);
    expect(mergeSettings(DEFAULT_SETTINGS, { autoLockMinutes: 60 }).restartIn).toBe(15);
    expect(mergeSettings(DEFAULT_SETTINGS, { autoLockMinutes: 1440 }).restartIn).toBe(15);
  });

  it('explizites restartIn gewinnt über das Legacy-Feld', () => {
    expect(
      mergeSettings(DEFAULT_SETTINGS, { autoLockMinutes: 15, restartIn: 'never' }).restartIn,
    ).toBe('never');
  });

  it('wirft das Legacy-Feld nach der Migration weg (kein totes Feld im Speicher)', () => {
    const merged = mergeSettings(DEFAULT_SETTINGS, {
      autoLockMinutes: 15,
    }) as unknown as Record<string, unknown>;
    expect('autoLockMinutes' in merged).toBe(false);
  });

  it('lehnt Pfade ohne führenden Slash ab, statt sie umzuschreiben', () => {
    expect(() => mergeSettings(DEFAULT_SETTINGS, { remotePath: 'kdbx/test.kdbx' })).toThrow(
      /Dropbox-Pfad/,
    );
    expect(() => mergeSettings(DEFAULT_SETTINGS, { remotePath: '   ' })).toThrow(/Dropbox-Pfad/);
  });
});
