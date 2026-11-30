import { describe, expect, it } from 'vitest';
import { pickLoginFields, type FieldDescriptor } from './pick-fields';

function field(partial: Partial<FieldDescriptor>): FieldDescriptor {
  return {
    kind: 'text',
    visible: true,
    ...partial,
  };
}

describe('pickLoginFields', () => {
  it('klassisches Formular: Username vor Passwort', () => {
    const fields = [
      field({ kind: 'text', id: 'login-user' }),
      field({ kind: 'password', id: 'login-pw' }),
    ];
    const pick = pickLoginFields(fields);
    expect(pick).toEqual({ usernameIndex: 0, passwordIndex: 1, otpIndex: null });
  });

  it('ohne Passwort-Feld und ohne starkes Signal wird nichts gewählt (Anker-Regel)', () => {
    const fields = [field({ id: 'user' }), field({ id: 'email' })];
    expect(pickLoginFields(fields)).toEqual({
      usernameIndex: null,
      passwordIndex: null,
      otpIndex: null,
    });
  });

  it('Schritt 1 von Google (identifier, kein Passwortfeld) füllt den Benutzernamen', () => {
    // Echte Attribute von accounts.google.com/v3/signin/identifier:
    const fields = [
      field({ kind: 'text', autocomplete: 'username webauthn', name: 'identifier', id: 'identifierId', ariaLabel: 'Email or phone' }),
      field({ kind: 'text', name: 'ca', id: 'ca', ariaLabel: 'Type the text you hear or see' }),
    ];
    const pick = pickLoginFields(fields);
    expect(pick.usernameIndex).toBe(0);
    expect(pick.passwordIndex).toBeNull();
  });

  it('Suchfeld allein bleibt unangetastet (Startseite)', () => {
    const fields = [
      field({ name: 'q', id: 'APjFqb', ariaLabel: 'Suche' }),
      field({ kind: 'email', name: 'q2', id: 'search-mail', placeholder: 'Suche' }),
    ];
    expect(pickLoginFields(fields).usernameIndex).toBeNull();
  });

  it('reines E-Mail-Feld mit autocomplete=email zählt als starkes Signal', () => {
    const fields = [field({ kind: 'email', autocomplete: 'email', id: 'mail' })];
    expect(pickLoginFields(fields).usernameIndex).toBe(0);
  });

  it('Schritt 2 (nur Passwortfeld) füllt das Passwort ohne Benutzernamen', () => {
    const fields = [
      field({ kind: 'password', autocomplete: 'current-password', name: 'Passwd', id: 'password' }),
    ];
    expect(pickLoginFields(fields)).toEqual({
      usernameIndex: null,
      passwordIndex: 0,
      otpIndex: null,
    });
  });

  it('unsichtbare Felder werden ignoriert (display:none-Traps)', () => {
    const fields = [
      field({ id: 'user', visible: false }),
      field({ kind: 'password', id: 'pw' }),
    ];
    const pick = pickLoginFields(fields);
    expect(pick.usernameIndex).toBeNull();
    expect(pick.passwordIndex).toBe(1);
  });

  it('autocomplete-Attribute schlagen Namens-Heuristik', () => {
    const fields = [
      field({ id: 'search', name: 'q' }),
      field({ kind: 'email', autocomplete: 'email', id: 'mail' }),
      field({ kind: 'password', autocomplete: 'current-password', id: 'pw' }),
    ];
    const pick = pickLoginFields(fields);
    expect(pick.usernameIndex).toBe(1);
    expect(pick.passwordIndex).toBe(2);
  });

  it('bei mehreren Passwortfeldern gewinnt current-password (Registrierungs-Seiten)', () => {
    const fields = [
      field({ id: 'user' }),
      field({ kind: 'password', id: 'pw-new', autocomplete: 'new-password' }),
      field({ kind: 'password', id: 'pw-confirm' }),
      field({ kind: 'password', id: 'pw-login', autocomplete: 'current-password' }),
    ];
    expect(pickLoginFields(fields).passwordIndex).toBe(3);
  });

  it('E-Mail-Kandidat per type=email', () => {
    const fields = [
      field({ kind: 'email', id: 'mail', name: 'email' }),
      field({ kind: 'password', id: 'pw' }),
    ];
    const pick = pickLoginFields(fields);
    expect(pick.usernameIndex).toBe(0);
  });

  it('OTP-Zweitfeld wird erkannt (autocomplete=one-time-code)', () => {
    const fields = [
      field({ id: 'user' }),
      field({ kind: 'password', id: 'pw' }),
      field({ id: 'code', autocomplete: 'one-time-code' }),
    ];
    expect(pickLoginFields(fields).otpIndex).toBe(2);
  });

  it('OTP-Feld über Namens-Heuristik (totp/2fa/code)', () => {
    const fields = [
      field({ id: 'user' }),
      field({ kind: 'password', id: 'pw' }),
      field({ id: 'totp_code', name: 'totp' }),
    ];
    expect(pickLoginFields(fields).otpIndex).toBe(2);
  });

  it('Passwort-Anchor ohne sinnvollen Username-Kandidaten → username null', () => {
    const fields = [field({ id: 'captcha' }), field({ kind: 'password', id: 'pw' })];
    const pick = pickLoginFields(fields);
    expect(pick.passwordIndex).toBe(1);
    expect(pick.usernameIndex).toBeNull();
  });

  // ---------- Reine 2FA-Seiten (kein Passwortfeld) ----------

  it('Authelia-2FA-Seite: OTP-Slot ohne Passwortfeld wird gewählt', () => {
    // Echte Attribute der Authelia 2FA-Seite (Base-UI-OTPField, 2026-11-30):
    // Slot 0 trägt autocomplete="one-time-code" und maxLength=digits; die
    // Slots 1..5 haben tabindex="-1" und kommen im Scan gar nicht erst an.
    const fields = [field({ id: ':r0:', autocomplete: 'one-time-code' })];
    expect(pickLoginFields(fields)).toEqual({
      usernameIndex: null,
      passwordIndex: null,
      otpIndex: 0,
    });
  });

  it('reine 2FA-Seite: eindeutiger Feldname (otp/totp) genügt', () => {
    const fields = [
      field({ kind: 'tel', id: 'totp', name: 'totp', placeholder: '6-stelliger Code' }),
    ];
    const pick = pickLoginFields(fields);
    expect(pick.otpIndex).toBe(0);
    expect(pick.usernameIndex).toBeNull();
  });

  it('ohne Passwortfeld bleibt bloßes „code“ unberührt (Gutschein-Falle)', () => {
    const fields = [field({ id: 'voucher-code', name: 'code' })];
    const pick = pickLoginFields(fields);
    expect(pick.otpIndex).toBeNull();
    expect(pick.usernameIndex).toBeNull();
  });

  it('Authelia-2FA + Suchfeld: nur der OTP-Slot wird gewählt', () => {
    const fields = [
      field({ name: 'q', id: 'search', ariaLabel: 'Suche' }),
      field({ id: ':r0:', autocomplete: 'one-time-code' }),
    ];
    const pick = pickLoginFields(fields);
    expect(pick.otpIndex).toBe(1);
    expect(pick.usernameIndex).toBeNull();
  });

  it('Google-2FA-Challenge: totpPin trotz autocomplete=off', () => {
    // Echte Attribute der Google-TOTP-Challenge (2026-11-30): kein Passwortfeld,
    // autocomplete="off" — der strenge Anker matcht „totp" im name/id. Das Feld
    // darf gleichzeitig nicht als Benutzername durchgehen (Code-Falle-Regel).
    const fields = [
      field({
        kind: 'tel',
        id: 'totpPin',
        name: 'totpPin',
        autocomplete: 'off',
        ariaLabel: 'Code eingeben',
      }),
    ];
    const pick = pickLoginFields(fields);
    expect(pick).toEqual({ usernameIndex: null, passwordIndex: null, otpIndex: 0 });
  });
});
