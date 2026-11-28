/** Options-Seite (Phase 3): Dropbox-Verbindung + Auto-Lock/Pfad. */
import type { RemoteFile } from '@kdbx-keychain/core';
import { callBackground } from '../../platform/ipc';
import type { Snapshot } from '../../shared/messages';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const statusEl = $('dropbox-status');
const autolockIn = $<HTMLInputElement>('set-autolock');
const remotePathIn = $<HTMLInputElement>('set-remotepath');
const tokenIn = $<HTMLTextAreaElement>('refresh-token');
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

/** Zuletzt gespeicherter Pfad — daran erkennt „Speichern", dass die Datei wechselt. */
let currentPath = '';

function applySnapshot(snap: Snapshot): void {
  statusEl.textContent = snap.sync.connected ? 'verbunden' : 'nicht verbunden';
  statusEl.className = `chip ${snap.sync.connected ? 'unlocked' : 'dim-chip'}`;
  autolockIn.value = String(snap.settings.autoLockMinutes);
  remotePathIn.value = snap.settings.remotePath;
  currentPath = snap.settings.remotePath;
}

$('btn-connect').addEventListener('click', async () => {
  try {
    const res = await callBackground<{ snapshot: Snapshot }>({ type: 'CONNECT_DROPBOX' });
    applySnapshot(res.snapshot);
    toast('Mit Dropbox verbunden');
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e));
  }
});

const codeIn = $<HTMLInputElement>('auth-code');

$('btn-code-start').addEventListener('click', async () => {
  try {
    await callBackground<{ url: string }>({ type: 'DROPBOX_CODE_START' });
    toast('Tab geöffnet — nach der Freigabe den Code einfügen');
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e));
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
    await loadFiles().catch(() => {});
    toast('Mit Dropbox verbunden');
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e));
  }
});

$('btn-disconnect').addEventListener('click', async () => {
  try {
    const res = await callBackground<{ snapshot: Snapshot }>({ type: 'DISCONNECT_DROPBOX' });
    applySnapshot(res.snapshot);
    toast('Verbindung getrennt');
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e));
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
    toast('Refresh-Token übernommen');
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e));
  }
});

const appKeyIn = $<HTMLInputElement>('set-appkey');
const appSecretIn = $<HTMLInputElement>('set-appsecret');

$('btn-app').addEventListener('click', async () => {
  try {
    // Leere Felder = „nicht gesetzt" → Host-Deploy (managed) greift wieder.
    const res = await callBackground<{ snapshot: Snapshot }>({
      type: 'SET_DROPBOX_APP',
      appKey: appKeyIn.value.trim(),
      appSecret: appSecretIn.value.trim(),
    });
    applySnapshot(res.snapshot);
    toast('Dropbox-Credentials übernommen');
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e));
  }
});

const pickIn = $<HTMLSelectElement>('pick-remotepath');

/** Datei-Auswahl füllen: alle KDBX im App-Scope, aktuelle Datei vorselektiert. */
async function loadFiles(): Promise<void> {
  const { files } = await callBackground<{ files: RemoteFile[] }>({ type: 'LIST_REMOTE_FILES' });
  pickIn.innerHTML = '';
  const none = new Option(files.length === 0 ? '— keine .kdbx gefunden —' : '— Datei wählen —', '');
  pickIn.add(none);
  for (const f of files) {
    const size = f.bytes >= 1024 ? `${Math.round(f.bytes / 1024)} KB` : `${f.bytes} B`;
    pickIn.add(new Option(`${f.path} (${size})`, f.path));
  }
  pickIn.value = files.some((f) => f.path === remotePathIn.value) ? remotePathIn.value : '';
}

$('btn-list-files').addEventListener('click', async () => {
  try {
    await loadFiles();
    toast('Dateien geladen');
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e));
  }
});

pickIn.addEventListener('change', () => {
  if (pickIn.value) remotePathIn.value = pickIn.value;
});

$('btn-save').addEventListener('click', async () => {
  try {
    const changed = remotePathIn.value.trim() !== currentPath;
    const res = await callBackground<{ snapshot: Snapshot }>({
      type: 'SET_SETTINGS',
      patch: {
        autoLockMinutes: Number(autolockIn.value),
        remotePath: remotePathIn.value,
      },
    });
    applySnapshot(res.snapshot);
    if (!changed) {
      toast('Gespeichert');
      return;
    }
    // Andere Datei: Sync-Stand ist zurückgesetzt, die Datei kommt jetzt rein.
    const sync = await callBackground<{ result: string }>({ type: 'SYNC_NOW' });
    toast(
      sync.result === 'local-changes'
        ? 'Datei gewechselt — hier liegen noch eigene Änderungen (Konflikt)'
        : sync.result === 'synced'
          ? 'Datei übernommen — einmal entsperren'
          : 'Datei gewechselt',
    );
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e));
  }
});

$('btn-copy-uri').addEventListener('click', async () => {
  await navigator.clipboard.writeText($('redirect-uri').textContent ?? '');
  toast('Redirect-URI kopiert');
});

(async function boot(): Promise<void> {
  try {
    const snap = await callBackground<Snapshot>({ type: 'LOCK_STATE' });
    applySnapshot(snap);
    const app = await callBackground<{ appKey: string; appSecret: string }>({ type: 'GET_DROPBOX_APP' });
    appKeyIn.value = app.appKey;
    appSecretIn.value = app.appSecret;
    $('redirect-uri').textContent = chrome.identity.getRedirectURL();
    if (snap.sync.connected) await loadFiles().catch(() => {});
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e));
  }
})();
