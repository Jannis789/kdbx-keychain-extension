/**
 * Auto-Fill-Heuristik v1 (ADR-006) — bewusst pure.
 * Das Content-Script beschreibt DOM-Inputs als `FieldDescriptor`; die
 * Feldauswahl läuft hier und ist damit ohne Browser testbar.
 *
 * Regel (ADR-006): niemals still füllen — nur bei User-Intent. Anker ist das
 * Passwort-Feld; fehlt es (erster Schritt eines zweistufigen Logins), wird nur
 * bei starkem Signal allein der Benutzername gefüllt. Fehlt auch ein OTP-Feld
 * mit starkem Signal (reine 2FA-Seite wie Authelia …/2fa/one-time-password),
 * wird nichts gefüllt.
 */

export interface FieldDescriptor {
  kind: 'text' | 'email' | 'tel' | 'password' | 'other';
  visible: boolean;
  autocomplete?: string | undefined;
  id?: string | undefined;
  name?: string | undefined;
  placeholder?: string | undefined;
  ariaLabel?: string | undefined;
}

export interface PickResult {
  usernameIndex: number | null;
  passwordIndex: number | null;
  otpIndex: number | null;
}

const USERNAME_HINT =
  /user(name)?|login|log[-_]?in|email|e[-_]?mail|mail|account|acct|identifier|identity|benutzer/i;
const USERNAME_NEGATIVE =
  /captcha|suche|search|otp|totp|one[-_ ]?time|\bcode\b|amount|quantity|qty|voucher|coupon|promo/i;
const OTP_HINT =
  /otp|totp|2fa|two[-_ ]?factor|authenticator|verification.{0,6}code|one[-_ ]?time|\bcode\b/i;
/**
 * Ohne Passwort-Anker (reine 2FA-Seite) ist `\bcode\b` allein zu schwach —
 * Gutscheinpages & Co. heißen ihre Felder auch „code". Dort zählt nur das
 * eindeutige Signal; `\bcode\b` bleibt dem Fall mit Passwortfeld vorbehalten.
 */
const OTP_ANCHOR =
  /otp|totp|2fa|two[-_ ]?factor|authenticator|verification.{0,6}code|one[-_ ]?time/i;

/** Bester sichtbarer OTP-Kandidat. `strict` = ohne Passwort-Anker: nur
 *  autocomplete=one-time-code oder ein eindeutiger Feldname zählen. */
function pickOtp(
  visible: readonly { f: FieldDescriptor; i: number }[],
  skip: readonly number[],
  strict: boolean,
): number | null {
  for (const { f, i } of visible) {
    if (skip.includes(i)) continue;
    if (f.kind !== 'text' && f.kind !== 'tel') continue;
    const ac = (f.autocomplete ?? '').toLowerCase();
    const hay = [f.id, f.name, f.placeholder, f.ariaLabel].filter(Boolean).join(' ');
    // Autocomplete one-time-code ist für sich das starke Signal (Authelia-2FA).
    if (ac.includes('one-time-code')) return i;
    if (OTP_HINT.test(hay) && (!strict || OTP_ANCHOR.test(hay))) return i;
  }
  return null;
}

/** Wie plausibel ist `f` ein Benutzername/E-Mail-Feld? (0 = unbrauchbar) */
function usernameScore(f: FieldDescriptor, index: number, passwordIndex: number | null): number {
  if (f.kind !== 'text' && f.kind !== 'email' && f.kind !== 'tel') return 0;
  const hay = [f.id, f.name, f.placeholder, f.ariaLabel].filter(Boolean).join(' ');
  let score = 0;
  const ac = (f.autocomplete ?? '').toLowerCase();
  if (ac.includes('username')) score += 6;
  else if (ac.includes('email')) score += 5;
  if (USERNAME_HINT.test(hay)) score += 3;
  if (USERNAME_NEGATIVE.test(hay)) score -= 5;
  if (f.kind === 'email') score += 2;
  if (passwordIndex !== null && index < passwordIndex) score += 2; // steht davor
  return score;
}

export function pickLoginFields(fields: readonly FieldDescriptor[]): PickResult {
  const visible = fields.map((f, i) => ({ f, i })).filter(({ f }) => f.visible);

  // Anker: Passwortfeld; `autocomplete=current-password` gewinnt.
  let passwordIndex: number | null = null;
  for (const { f, i } of visible) {
    if (f.kind !== 'password') continue;
    const current = passwordIndex !== null ? fields[passwordIndex] : undefined;
    const currentIsMarked = (current?.autocomplete ?? '').toLowerCase().includes('current-password');
    if (passwordIndex === null || (!(currentIsMarked) && (f.autocomplete ?? '').toLowerCase().includes('current-password'))) {
      passwordIndex = i;
    }
  }
  // Username: bester sichtbarer Text-Kandidat. Ohne Passwort-Feld (erster
  // Schritt eines zweistufigen Logins, z. B. Google „identifier") braucht es
  // ein *starkes* Signal (≥ 5: autocomplete=username/email oder Typ email) —
  // damit ein Suchfeld auf einer Startseite nichts abbekommt.
  let bestIndex: number | null = null;
  let bestScore = passwordIndex === null ? 4 : 0;
  for (const { f, i } of visible) {
    if (i === passwordIndex) continue;
    const score = usernameScore(f, i, passwordIndex);
    if (score > bestScore) {
      bestScore = score;
      bestIndex = i;
    }
  }
  if (passwordIndex === null) {
    // Reine 2FA-Seite (z. B. Authelia …/2fa/one-time-password): kein Passwort-
    // Feld, nur der OTP-Slot. Ohne Anker nur mit starkem Signal wählen —
    // sonst würde der TOTP-Code in beliebige „Code"-Felder gestreut.
    const skip = bestIndex === null ? [] : [bestIndex];
    return { usernameIndex: bestIndex, passwordIndex: null, otpIndex: pickOtp(visible, skip, true) };
  }

  // OTP-Zweitfeld (optional, z. B. bei Login mit 2FA-Step auf derselben Seite).
  const skip = bestIndex === null ? [passwordIndex] : [passwordIndex, bestIndex];
  return { usernameIndex: bestIndex, passwordIndex, otpIndex: pickOtp(visible, skip, false) };
}
