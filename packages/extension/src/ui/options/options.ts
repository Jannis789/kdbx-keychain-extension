/**
 * Options-Seite: Dropbox-Verbindung, Dateien, „Restart in“ (Tresor-Sperrung).
 *
 * Aufbau = Reihenfolge der Einrichtung: erst die Verbindung, dann die Dateien,
 * dann der Rest. Alles Seltene (Redirect-URI, freie Pfade) steckt in
 * `<details>` — die Seite zeigt im Alltag nur, was man wirklich anfasst.
 *
 * Dropbox verbindet sich in EINEM Klick (impliziter Grant, ADR-007): der
 * App-Key steckt im Build, es gibt keinen Code zum Einfügen und keinen
 * Refresh-Token zu importieren — genau wie bei Tusk.
 *
 * KDBX und Keyfile sind bewusst unterschiedlich: die KDBX ist abgeglichen
 * (rev-basiert, ADR-005), das Keyfile wird einmal importiert und bleibt lokal.
 */
import type { RemoteFile } from '@kdbx-keychain/core';
import { RESTART_MINUTES, type Settings } from '@kdbx-keychain/core';
import { encodeBase64 } from '../../shared/base64';
import { callBackground } from '../../platform/ipc';
import type { Snapshot } from '../../shared/messages';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const KDBX_SUFFIXES = ['.kdbx'];

const statusEl = $('dropbox-status');
const restartSel = $<HTMLSelectElement>('set-restart');
const remotePathIn = $<HTMLInputElement>('set-remotepath');
const pickIn = $<HTMLSelectElement>('pick-remotepath');
const keyFileIn = $<HTMLInputElement>('pick-keyfile');
const keyfileStateEl = $('keyfile-state');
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

/** Zuletzt gespeicherter Pfad — daran erkennt eine Änderung, dass sie etwas tut. */
let currentPath = '';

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

  selectValue(restartSel, String(snap.settings.restartIn));
  remotePathIn.value = snap.settings.remotePath;
  currentPath = snap.settings.remotePath;
  selectValue(pickIn, currentPath);

  keyfileStateEl.textContent = snap.keyfile
    ? `Keyfile: ${snap.keyfile.name} (importiert, liegt nur lokal)`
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
  await fillPicker(pickIn, KDBX_SUFFIXES, '— Datei wählen —', '— keine .kdbx gefunden —');
  selectValue(pickIn, currentPath);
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

pickIn.addEventListener('change', () => {
  if (pickIn.value) void applyRemotePath(pickIn.value);
});

remotePathIn.addEventListener('change', () => void applyRemotePath(remotePathIn.value));

// ---------- Diagnose ----------
$('btn-show-log').addEventListener('click', async () => {
  try {
    const res = await callBackground<{ entries: { t: number; msg: string }[] }>({
      type: 'GET_DEBUG_LOG',
    });
    const pre = $<HTMLPreElement>('debug-log');
    pre.hidden = false;
    pre.textContent =
      res.entries
        .map((e) => `${new Date(e.t).toLocaleTimeString('de-DE')}  ${e.msg}`)
        .join('\n') || '— noch keine Einträge —';
  } catch (e) {
    toast(errorText(e));
  }
});

/** Tusk-Modell: Keyfile importieren — die Kopie bleibt lokal, wird nie übertragen. */
keyFileIn.addEventListener('change', () => {
  const picked = keyFileIn.files?.[0];
  if (!picked) return;
  void picked
    .arrayBuffer()
    .then(async (buf) => {
      const res = await callBackground<{ snapshot: Snapshot }>({
        type: 'IMPORT_KEYFILE',
        name: picked.name,
        b64: encodeBase64(new Uint8Array(buf)),
      });
      applySnapshot(res.snapshot);
      keyFileIn.value = '';
      toast(`${picked.name} importiert (bleibt lokal)`);
    })
    .catch((e: unknown) => toast(errorText(e)));
});

$('btn-import-keyfile').addEventListener('click', () => keyFileIn.click());

$('btn-clear-keyfile').addEventListener('click', async () => {
  try {
    const res = await callBackground<{ snapshot: Snapshot }>({ type: 'CLEAR_KEYFILE' });
    applySnapshot(res.snapshot);
    toast('Keyfile entfernt');
  } catch (e) {
    toast(errorText(e));
  }
});

// ---------- Sicherheit ----------

/** Select-Wert → RestartIn; alles, was nicht reinpasst, bleibt unverändert. */
function parseRestartIn(raw: string): Settings['restartIn'] | undefined {
  if (raw === 'every-launch' || raw === 'never') return raw;
  const minutes = Number(raw);
  return (RESTART_MINUTES as readonly number[]).includes(minutes)
    ? (minutes as Settings['restartIn'])
    : undefined;
}

restartSel.addEventListener('change', async () => {
  const restartIn = parseRestartIn(restartSel.value);
  if (!restartIn) return;
  try {
    const res = await callBackground<{ snapshot: Snapshot }>({
      type: 'SET_SETTINGS',
      patch: { restartIn },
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
    $('redirect-uri').textContent = chrome.identity.getRedirectURL('dropbox');
    if (snap.sync.connected) await refreshFileLists().catch(() => {});
  } catch (e) {
    toast(errorText(e));
  }
})();
