/**
 * MV3-Service-Worker-Einstiegspunkt: Chrome-Wiring für
 * Vault + Router + Kontextmenü + Shortcut.
 */
import { createKdbxDatabasePort, DropboxCloud } from '@kdbx-keychain/core';
import type { CloudFactory } from './features/vault/ports';
import { AUTO_LOCK_ALARM, Vault } from './features/vault/vault';
import { chromeAlarms } from './platform/alarms';
import { chromeKV } from './platform/storage';
import { createRouter, matchAndFillActiveTab, resumePendingFill } from './router';
import { clearPendingFill } from './features/autofill/pending';
import {
  hasResolvedAppKey,
  loadDropboxAppConfig,
  resolvedAppKey,
  resolvedRemotePath,
} from './features/sync/credentials';
import { reauthorizeDropbox } from './features/sync/oauth';
import { dlog, initDebugLog } from './shared/debug-log';
import type { RuntimeMessage } from './shared/messages';

const cloudFactory: CloudFactory = ({ getToken, refreshToken }) => {
  // Der App-Key ist der Build-Default (ADR-007), Managed kann ihn überschreiben.
  if (!hasResolvedAppKey()) return null;
  return new DropboxCloud({ getToken, refreshToken });
};

const localKV = chromeKV(chrome.storage.local);
initDebugLog(localKV);
dlog(`sw: Service-Worker gestartet (v${chrome.runtime.getManifest().version})`);

const vault = new Vault({
  session: chromeKV(chrome.storage.session),
  local: localKV,
  alarms: chromeAlarms(),
  port: createKdbxDatabasePort(),
  cloudFactory,
  // Credentials laden, BEVOR init()/cloudFactory greift (Reihenfolge-Garantie).
  ready: loadDropboxAppConfig(),
  // Host-Seed (ADR-012): erst NACH `ready` auslesen — der Cache ist dann voll.
  seed: () => ({ remotePath: resolvedRemotePath() }),
  // Abgelaufener Access-Token (~4 h) wird still erneuert — nur die Extension
  // kennt chrome.identity (ADR-007, Tusk-Modell).
  reauthorize: reauthorizeDropbox,
  log: dlog,
});

const route = createRouter(vault);

// ---------- Install ----------

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus?.create({
    id: 'kdbx-fill',
    title: 'Mit KDBX Keychain ausfüllen',
    contexts: ['editable'],
  });
});

// ---------- Messages ----------

chrome.runtime.onMessage.addListener(
  (message: RuntimeMessage, sender, sendResponse): boolean => {
    dlog(`msg: ${message.type}`);
    route(message, sender).then(sendResponse);
    return true; // async
  },
);

// ---------- Mehrstufiger Login (ADR-006) ----------

// Google/YouTube: erst E-Mail-Seite, dann Passwort-Seite — nach der Navigation
// wird der offene Auftrag im neuen Dokument fortgesetzt (TTL in pending.ts).
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'complete') void resumePendingFill(tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => void clearPendingFill(tabId));

// ---------- Stille Wiederverbindung nach Browser-Neustart ----------

// storage.session stirbt mit dem Browser, der Dropbox-Grant bleibt (ADR-007).
// Beim SW-Start passiv neu autorisieren (interactive:false, kein UI), damit
// das Popup direkt „verbunden“ zeigt. Fehler bleiben absichtlich still.
chrome.runtime.onStartup.addListener(() => void vault.ensureConnected());
void vault.ensureConnected();

// ---------- Alarms ----------

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === AUTO_LOCK_ALARM) void vault.checkAutoLock();
});

// ---------- Badge-Feedback ----------

function badge(text: string, color = '#26a269'): void {
  void chrome.action.setBadgeBackgroundColor({ color });
  void chrome.action.setBadgeText({ text });
  setTimeout(() => void chrome.action.setBadgeText({ text: '' }), 2000);
}

async function quickFill(): Promise<void> {
  try {
    const result = await matchAndFillActiveTab(vault);
    if (result === 'no-match') badge('?', '#c01c28');
    else badge('✓');
  } catch {
    badge('!', '#c01c28');
  }
}

// ---------- Shortcut + Kontextmenü (ADR-006) ----------

chrome.commands?.onCommand.addListener((command) => {
  if (command === 'fill-current-tab') void quickFill();
});

chrome.contextMenus?.onClicked.addListener((info) => {
  if (info.menuItemId === 'kdbx-fill') void quickFill();
});
