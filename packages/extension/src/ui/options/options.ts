/**
 * Options-Seite: Dropbox-Verbindung, Dateien, Auto-Lock.
 *
 * Aufbau = Reihenfolge der Einrichtung: erst die Verbindung, dann die Dateien,
 * dann der Rest. Alles Seltene (Redirect-URI, Code-Flow, Token-Import,
 * App-Zugang, freie Pfade) steckt in `<details>` — die Seite zeigt im Alltag
 * nur, was man wirklich anfasst.
 *
 * KDBX und Keyfile sind bewusst unterschiedlich: die KDBX ist abgeglichen
 * (rev-basiert, ADR-005), das Keyfile ist ein One-Shot-Download beim
 * Entsperren und liegt ausschließlich in storage.session.
 */
import type { RemoteFile } from '@kdbx-keychain/core';
import { encodeBase64 } from '../../shared/base64';
import { callBackground } from '../../platform/ipc';
import type { Snapshot } from '../../shared/messages';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const KDBX_SUFFIXES = ['.kdbx'];
const KEY_SUFFIXES = ['.key', '.keyx'];

const statusEl = $('dropbox-status');
const autolockIn = $<HTMLInputElement>('set-autolock');
const remotePathIn = $<HTMLInputElement>('set-remotepath');
const keyfilePathIn = $<HTMLInputElement>('set-keyfilepath');
const pickIn = $<HTMLSelectElement>('pick-remotepath');
const keyPickIn = $<HTMLSelectElement>('pick-keyfile');
const keyfileStateEl = $('keyfile-state');
const localKeyIn = $<HTMLInputElement>('pick-localkey');
const tokenIn = $<HTMLTextAreaElement>('refresh-token');
const codeIn = $<HTMLInputElement>('auth-code');
const appKeyIn = $<HTMLInputElement>('set-appkey');
const appSecretIn = $<HTMLInputElement>('set-appsecret');
const toastEl = $('toast');

let toastTimer: number | undefined;
function toast(message: string): void {
  toastEl.textContent = message;
  toastEl.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.hidden = true;
  }, 2200);
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Zuletzt gespeicherte Pfade — daran erkennt eine Änderung, dass sie etwas tut. */
let currentPath = '';
let currentKeyPath = '';

/** Option nur setzen, wenn sie existiert — sonst zeigt das Select wieder den Platzhalter. */
function selectValue(select: HTMLSelectElement, value: string): void {
  select.value = [...select.options].some((o) => o.value === value) ? value : '';
}

function applySnapshot(snap: Snapshot): void {
  const connected = snap.sync.connected;
  statusEl.textContent = connected ? 'verbunden' : 'nicht verbunden';
  statusEl.className = `chip ${connected ? 'unlocked' : 'dim-chip'}`;
  $('btn-connect').hidden = connected;
  $('btn-disconnect').hidden = !connected;

  autolockIn.value = String(snap.settings.autoLockMinutes);
  remotePathIn.value = snap.settings.remotePath;
  keyfilePathIn.value = snap.settings.keyfilePath;
  currentPath = snap.settings.remotePath;
  currentKeyPath = snap.settings.keyfilePath;
  selectValue(pickIn, currentPath);
  selectValue(keyPickIn, currentKeyPath);

  keyfileStateEl.textContent = snap.keyfile
    ? `Keyfile: ${snap.keyfile.name} (${
        snap.keyfile.source === 'dropbox'
          ? 'wird beim Entsperren einmal geholt'
          : 'in dieser Sitzung gewählt'
      })`
    : 'Keyfile: keins — Entsperren nur mit Passwort';
  keyfileStateEl.className = `note ${snap.keyfile ? 'ok' : ''}`;
}

// ---------- Verbindung ----------

$('btn-connect').addEventListener('click', async () => {
  try {
    const res = await callBackground<{ snapshot: Snapshot }>({ type: 'CONNECT_DROPBOX' });
    applySnapshot(res.snapshot);
    await refreshFileLists();
    toast('Mit Dropbox verbunden');
  } catch (e) {
    toast(errorText(e));
  }
});

$('btn-disconnect').addEventListener('click', async () => {
  try {
    const res = await callBackground<{ snapshot: Snapshot }>({ type: 'DISCONNECT_DROPBOX' });
    applySnapshot(res.snapshot);
    toast('Verbindung getrennt');
  } catch (e) {
    toast(errorText(e));
  }
});

$('btn-code-start').addEventListener('click', async () => {
  try {
    await callBackground<{ url: string }>({ type: 'DROPBOX_CODE_START' });
    toast('Tab geöffnet — nach der Freigabe den Code einfügen');
  } catch (e) {
    toast(errorText(e));
  }
});

$('btn-code-finish').addEventListener('click', async () => {
  try {
    const res = await callBackground<{ snapshot: Snapshot }>({
      type: 'DROPBOX_CODE_FINISH',
      code: codeIn.value.trim(),
    });
    applySnapshot(res.snapshot);
    codeIn.value = '';
    await refreshFileLists();
    toast('Mit Dropbox verbunden');
  } catch (e) {
    toast(errorText(e));
  }
});

$('btn-token').addEventListener('click', async () => {
  try {
    // rclone.conf speichert {"access_token":…,"refresh_token":…} als token=JSON
    let raw = tokenIn.value.trim();
    if (raw.startsWith('{')) {
      try {
        const parsed = JSON.parse(raw) as { refresh_token?: string };
        raw = parsed.refresh_token ?? raw;
      } catch {
        // nicht-JSON → Rohwert verwenden
      }
    }
    const res = await callBackground<{ snapshot: Snapshot }>({
      type: 'SET_REFRESH_TOKEN',
      refreshToken: raw,
    });
    applySnapshot(res.snapshot);
    tokenIn.value = '';
    await refreshFileLists();
    toast('Refresh-Token übernommen');
  } catch (e) {
    toast(errorText(e));
  }
});

$('btn-app').addEventListener('click', async () => {
  try {
    // Leere Felder = „nicht gesetzt" → Host-Deploy (managed) greift wieder.
    const res = await callBackground<{ snapshot: Snapshot }>({
      type: 'SET_DROPBOX_APP',
      appKey: appKeyIn.value.trim(),
      appSecret: appSecretIn.value.trim(),
    });
    applySnapshot(res.snapshot);
    toast('Dropbox-Zugang übernommen');
  } catch (e) {
    toast(errorText(e));
  }
});

$('btn-copy-uri').addEventListener('click', async () => {
  await navigator.clipboard.writeText($('redirect-uri').textContent ?? '');
  toast('Redirect-URI kopiert');
});

// ---------- Dateien ----------

/** Liste holen und als Optionen anbieten; Auswahl bleibt die gespeicherte. */
async function fillPicker(
  select: HTMLSelectElement,
  suffixes: string[],
  placeholder: string,
  empty: string,
): Promise<void> {
  const { files } = await callBackground<{ files: RemoteFile[] }>({
    type: 'LIST_REMOTE_FILES',
    suffixes,
  });
  const keep = select.value;
  select.innerHTML = '';
  select.add(new Option(files.length === 0 ? empty : placeholder, ''));
  for (const f of files) {
    const size = f.bytes >= 1024 ? `${Math.round(f.bytes / 1024)} KB` : `${f.bytes} B`;
    select.add(new Option(`${f.path} (${size})`, f.path));
  }
  selectValue(select, keep);
}

async function refreshFileLists(): Promise<void> {
  await Promise.all([
    fillPicker(pickIn, KDBX_SUFFIXES, '— Datei wählen —', '— keine .kdbx gefunden —'),
    fillPicker(keyPickIn, KEY_SUFFIXES, '— Keyfile wählen —', '— keine .key gefunden —'),
  ]).then(() => {
    selectValue(pickIn, currentPath);
    selectValue(keyPickIn, currentKeyPath);
  });
}

$('btn-list-files').addEventListener('click', async () => {
  try {
    await fillPicker(pickIn, KDBX_SUFFIXES, '— Datei wählen —', '— keine .kdbx gefunden —');
    selectValue(pickIn, currentPath);
    toast('Dateien geladen');
  } catch (e) {
    toast(errorText(e));
  }
});

$('btn-list-keys').addEventListener('click', async () => {
  try {
    await fillPicker(keyPickIn, KEY_SUFFIXES, '— Keyfile wählen —', '— keine .key gefunden —');
    selectValue(keyPickIn, currentKeyPath);
    toast('Keyfiles geladen');
  } catch (e) {
    toast(errorText(e));
  }
});

/**
 * Andere KDBX = anderer Sync-Stand. Der Vault setzt rev/dirty/Zähler zurück und
 * übernimmt die Datei erst im folgenden Abgleich — nie andersherum.
 */
async function applyRemotePath(path: string): Promise<void> {
  const next = path.trim();
  if (next === currentPath) return;
  try {
    const res = await callBackground<{ snapshot: Snapshot }>({
      type: 'SET_SETTINGS',
      patch: { remotePath: next },
    });
    applySnapshot(res.snapshot);
    const sync = await callBackground<{ result: string }>({ type: 'SYNC_NOW' });
    toast(
      sync.result === 'local-changes'
        ? 'Datei gewechselt — hier liegen noch eigene Änderungen (Konflikt)'
        : sync.result === 'synced'
          ? 'Datei übernommen — einmal entsperren'
          : 'Datei gewechselt',
    );
  } catch (e) {
    toast(errorText(e));
  }
}

/** Keyfile-Pfad setzen: der Vault verwirft das gecachte Keyfile (one shot neu). */
async function applyKeyfilePath(path: string): Promise<void> {
  const next = path.trim();
  if (next === currentKeyPath) return;
  try {
    const res = await callBackground<{ snapshot: Snapshot }>({
      type: 'SET_SETTINGS',
      patch: { keyfilePath: next },
    });
    applySnapshot(res.snapshot);
    toast(next ? 'Keyfile gesetzt — wird beim Entsperren einmal geholt' : 'Ohne Keyfile');
  } catch (e) {
    toast(errorText(e));
  }
}

pickIn.addEventListener('change', () => {
  if (pickIn.value) void applyRemotePath(pickIn.value);
});

keyPickIn.addEventListener('change', () => void applyKeyfilePath(keyPickIn.value));

remotePathIn.addEventListener('change', () => void applyRemotePath(remotePathIn.value));

keyfilePathIn.addEventListener('change', () => void applyKeyfilePath(keyfilePathIn.value));

$('btn-localkey').addEventListener('click', () => localKeyIn.click());

localKeyIn.addEventListener('change', () => {
  const picked = localKeyIn.files?.[0];
  if (!picked) return;
  void picked
    .arrayBuffer()
    .then(async (buf) => {
      const res = await callBackground<{ snapshot: Snapshot }>({
        type: 'SET_KEYFILE_LOCAL',
        name: picked.name,
        b64: encodeBase64(new Uint8Array(buf)),
      });
      applySnapshot(res.snapshot);
      toast(`${picked.name} übernommen (nur diese Sitzung)`);
    })
    .catch((e: unknown) => toast(errorText(e)));
});

$('btn-clear-keyfile').addEventListener('click', async () => {
  try {
    const res = await callBackground<{ snapshot: Snapshot }>({
      type: 'CLEAR_KEYFILE',
    });
    applySnapshot(res.snapshot);
    toast('Keyfile entfernt — Konfiguration gelöscht');
  } catch (e) {
    toast(errorText(e));
  }
});

// ---------- Sicherheit ----------

autolockIn.addEventListener('change', async () => {
  try {
    const res = await callBackground<{ snapshot: Snapshot }>({
      type: 'SET_SETTINGS',
      patch: { autoLockMinutes: Number(autolockIn.value) },
    });
    applySnapshot(res.snapshot);
    toast('Gespeichert');
  } catch (e) {
    toast(errorText(e));
  }
});

// ---------- Boot ----------

(async function boot(): Promise<void> {
  try {
    const snap = await callBackground<Snapshot>({ type: 'LOCK_STATE' });
    applySnapshot(snap);
    const app = await callBackground<{ appKey: string; appSecret: string }>({
      type: 'GET_DROPBOX_APP',
    });
    appKeyIn.value = app.appKey;
    appSecretIn.value = app.appSecret;
    $('redirect-uri').textContent = chrome.identity.getRedirectURL();
    if (snap.sync.connected) await refreshFileLists().catch(() => {});
  } catch (e) {
    toast(errorText(e));
  }
})();
