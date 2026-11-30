/**
 * Content-Script (ADR-006): füllt NUR auf explizite Anweisung des Backgrounds
 * (User-Intent via Popup/Kontextmenü/Shortcut) — kein Scanning beim Laden.
 *
 * Der Auftrag lebt nach der Antwort weiter: echte Anmelde-Flows sind
 * mehrstufig und asynchron. Google zeigt zuerst nur `name="identifier"` und
 * baut das Passwort-Feld erst nach „Weiter" (Twitch/YouTube mounten ihre
 * Formulare nach der Hydration). Deshalb beobachtet der Script den DOM bis
 * alles Gefüllte geliefert ist oder `FILL_TTL_MS` um sind.
 *
 * Sicherheitsregeln: nur leere Felder beschreiben (nie Getipptes überschreiben),
 * Fallen (`aria-hidden`, `tabindex="-1"`) gelten als unsichtbar, und nach einem
 * neuen Intent ersetzt dieser den alten.
 */
import { pickLoginFields, type FieldDescriptor } from './pick-fields';
import type { FillResult, FillValues } from '../../shared/messages';

const FILL_TTL_MS = 35_000;
/** Fallback neben dem Observer: CSS-Enthüllung ohne Attribut-Änderung. */
const POLL_MS = 500;

interface Job {
  values: FillValues;
  until: number;
  filled: Pick<FillResult, 'username' | 'password' | 'totp'>;
  observer: MutationObserver;
  timer: number;
}

let job: Job | null = null;

// Idempotenz-Guard: ensureContentScript() (Background) kann das Script bei
// erneutem Fill nochmal injizieren — doppelte Listener würden doppelt füllen.
const injectGuard = globalThis as { __kdbxContentInjected?: boolean };
if (!injectGuard.__kdbxContentInjected) {
  injectGuard.__kdbxContentInjected = true;
  chrome.runtime.onMessage.addListener(
    (raw: unknown, _sender, sendResponse): boolean => {
      const msg = raw as { type?: string } & FillValues | undefined;
      if (msg?.type !== 'FILL_INTO_DOM') return false;
      sendResponse(startFill(msg));
      return false;
    },
  );
}

function isVisible(el: HTMLInputElement): boolean {
  if (el.type === 'hidden' || el.disabled || el.readOnly) return false;
  // Fallen: Google legt auf Schritt 1 ein `name="hiddenPassword"` mit
  // `aria-hidden="true" tabindex="-1"` in den DOM — nie hineinschreiben.
  if (el.getAttribute('aria-hidden') === 'true' || el.tabIndex < 0) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
    return false;
  }
  return el.offsetParent !== null || el.getClientRects().length > 0;
}

const KIND: Record<string, FieldDescriptor['kind']> = {
  password: 'password',
  email: 'email',
  tel: 'tel',
  text: 'text',
  search: 'text',
  number: 'text',
};

function describe(el: HTMLInputElement): FieldDescriptor | null {
  if (!isVisible(el)) return null;
  const rawType = (el.getAttribute('type') ?? 'text').toLowerCase();
  return {
    kind: KIND[rawType] ?? 'other',
    visible: true,
    autocomplete: el.getAttribute('autocomplete') ?? undefined,
    id: el.id || undefined,
    name: el.name || undefined,
    placeholder: el.placeholder || undefined,
    ariaLabel: el.getAttribute('aria-label') ?? undefined,
  };
}

/** Native Value-Property (React-/Angular-Override umgehen) + Events feuern. */
function setNativeValue(el: HTMLInputElement, value: string): boolean {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (!setter) return false;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

function scan(): { fields: FieldDescriptor[]; elements: HTMLInputElement[] } {
  const fields: FieldDescriptor[] = [];
  const elements: HTMLInputElement[] = [];
  for (const input of Array.from(document.querySelectorAll('input')) as HTMLInputElement[]) {
    const d = describe(input);
    if (!d) continue;
    fields.push(d);
    elements.push(input);
  }
  return { fields, elements };
}

/** Ein Feld beschreiben; true = Wert ist jetzt (oder schon) im Feld. */
function deliver(
  current: Job,
  el: HTMLInputElement | undefined,
  value: string | undefined,
  key: keyof Job['filled'],
): boolean {
  if (!value || !el) return false;
  if (current.filled[key]) return true;
  if (el.value !== '') return false; // Mensch oder Seite war schneller — nicht überschreiben
  if (!setNativeValue(el, value)) return false;
  current.filled[key] = true;
  return true;
}

// ---------- Split-OTP (eine Ziffer pro Slot) ----------

const SLOT_PATTERN = /^\^?\\d(?:\{1\})?\$?$/;
const SLOT_INPUTMODE = /^numeric$/i;

function isOtpSlot(el: HTMLInputElement): boolean {
  return (
    el.maxLength === 1 ||
    SLOT_INPUTMODE.test(el.inputMode || '') ||
    SLOT_PATTERN.test(el.getAttribute('pattern') ?? '')
  );
}

/**
 * Slot-Gruppe um `el` — mind. zwei einstellige Ziffern-Inputs im selben
 * Formular/Container. Slot 1..n einer Komponente sind oft tabindex="-1"
 * (nur der aktive ist fokussierbar) und fallen damit unter die Fallen-Regel —
 * absichtlich: Authelias Slot 0 hat maxLength=digits, schluckt den ganzen Code
 * und verteilt ihn selbst; hier muss die Gruppe also gar nicht erst aufgehen.
 */
function otpSlotGroup(el: HTMLInputElement): HTMLInputElement[] | null {
  const root = el.closest('form') ?? el.closest('[role="group"]') ?? el.parentElement;
  if (!root || !isOtpSlot(el)) return null;
  const slots: HTMLInputElement[] = [];
  for (const inp of Array.from(root.querySelectorAll('input')) as HTMLInputElement[]) {
    if (inp === el) {
      slots.push(inp);
      continue;
    }
    if (inp.type === 'password' || inp.type === 'email' || inp.type === 'hidden') continue;
    if (!isVisible(inp) || !isOtpSlot(inp)) continue;
    slots.push(inp);
  }
  if (slots.length < 2) return null;
  slots.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  return slots;
}

/**
 * TOTP ausliefern. Split-OTP-Flows (react-otp-input & Co.) rendern eine Ziffer
 * pro Slot → Ziffer für Ziffer mit Events füllen. Sonst bekommt das eine Feld
 * den ganzen Code (Authelia/Base-UI spliced intern auf alle Slots).
 */
function deliverOtp(
  current: Job,
  el: HTMLInputElement | undefined,
  value: string | undefined,
): boolean {
  if (!value || !el) return false;
  if (current.filled.totp) return true;
  const slots = otpSlotGroup(el);
  if (slots) {
    const digits = Array.from(value);
    let delivered = false;
    for (let i = 0; i < Math.min(slots.length, digits.length); i++) {
      const slot = slots[i]!;
      if (slot.value !== '') {
        delivered = true; // Mensch war schneller — Rest weiterlesen
        continue;
      }
      if (!setNativeValue(slot, digits[i]!)) break;
      delivered = true;
    }
    current.filled.totp = delivered;
    return delivered;
  }
  if (el.value !== '') return false;
  if (!setNativeValue(el, value)) return false;
  current.filled.totp = true;
  return true;
}

function pump(): void {
  const current = job;
  if (!current) return;
  if (Date.now() > current.until) {
    stop();
    return;
  }
  const { fields, elements } = scan();
  const pick = pickLoginFields(fields);
  const at = (index: number | null): HTMLInputElement | undefined =>
    index === null ? undefined : elements[index];

  deliver(current, at(pick.usernameIndex), current.values.username, 'username');
  deliver(current, at(pick.passwordIndex), current.values.password, 'password');
  deliverOtp(current, at(pick.otpIndex), current.values.totp);
  if (result(current).pending === false) stop();
}

function result(current: Job): FillResult {
  const wanted = (value: string | undefined): boolean => value !== undefined && value !== '';
  const pending =
    (wanted(current.values.username) && !current.filled.username) ||
    (wanted(current.values.password) && !current.filled.password) ||
    (wanted(current.values.totp) && !current.filled.totp);
  return { ...current.filled, pending };
}

function stop(): void {
  if (!job) return;
  job.observer.disconnect();
  window.clearInterval(job.timer);
  job = null;
}

function startFill(values: FillValues): FillResult {
  stop(); // ein neuer Intent ersetzt den alten
  const current: Job = {
    values,
    until: Date.now() + FILL_TTL_MS,
    filled: { username: false, password: false, totp: false },
    observer: new MutationObserver(() => pump()),
    timer: window.setInterval(() => pump(), POLL_MS),
  };
  current.observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'type', 'disabled'],
  });
  job = current;
  pump();
  return result(current);
}
