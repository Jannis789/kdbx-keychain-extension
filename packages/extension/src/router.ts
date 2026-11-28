/**
 * Message-Router: verbindet UI-Nachrichten (Popup/Options) mit dem Vault.
 * Jede Aktion mit Tresorzugriff verlängert das Auto-Lock-Fenster (touch).
 */
import type {
  FillResult,
  FillValues,
  RuntimeMessage,
  RuntimeResponse,
  Snapshot,
  TotpInfo,
} from './shared/messages';
import { clearPendingFill, rememberPendingFill, takePendingFill } from './features/autofill/pending';
import {
  connectDropboxPkce,
  dropboxRedirectUri,
  finishDropboxCode,
  startDropboxCode,
} from './features/sync/oauth';
import { dropboxAppConfig, saveDropboxAppConfig } from './features/sync/credentials';
import { fetchKeyfileViaNative } from './features/unlock/native-keyfile';
import {
  ensureContentScript,
  getActiveTab,
  sendTabMessage,
} from './platform/tabs';
import type { Vault } from './features/vault/vault';

function ok<T>(data: T): RuntimeResponse<T> {
  return { ok: true, data };
}

async function fillEntry(vault: Vault, entryId: string): Promise<{ filled: FillResult; title: string }> {
  const entry = await vault.getEntry(entryId);
  const tab = await getActiveTab();
  const tabId = tab?.id;
  if (!tabId) throw new Error('Kein aktiver Tab gefunden');
  const fields = entry.fields;
  const totp = fields.totp ? (await vault.totpNow(entryId))?.code : undefined;
  const values: FillValues = {
    ...(fields.username ? { username: fields.username } : {}),
    ...(fields.password ? { password: fields.password } : {}),
    ...(totp ? { totp } : {}),
  };
  const filled = await fillIntoDom(tabId, values);
  return { filled, title: fields.title };
}

/**
 * Fill ins Dokument + Auftrag für danach. Bleibt etwas offen (Google & Co.
 * zeigen das Passwort-Feld erst auf der nächsten Seite), wird der Rest für
 * diesen Tab gemerkt und nach der Navigation dort fortgesetzt.
 */
async function fillIntoDom(tabId: number, values: FillValues): Promise<FillResult> {
  await ensureContentScript(tabId);
  const filled = await sendTabMessage<FillResult>(tabId, { type: 'FILL_INTO_DOM', ...values });
  const rest: FillValues = {
    ...(!filled.username && values.username ? { username: values.username } : {}),
    ...(!filled.password && values.password ? { password: values.password } : {}),
    ...(!filled.totp && values.totp ? { totp: values.totp } : {}),
  };
  if (Object.keys(rest).length === 0) await clearPendingFill(tabId);
  else await rememberPendingFill(tabId, rest);
  return filled;
}

/** Nach einer Navigation: offenen Fill-Auftrag des Tabs im neuen Dokument fortsetzen. */
export async function resumePendingFill(tabId: number): Promise<void> {
  const pending = await takePendingFill(tabId);
  if (!pending) return;
  try {
    await fillIntoDom(tabId, pending); // merkt sich selbst, was noch offen ist
  } catch {
    // Seite nicht erreichbar (geschützt, kein activeTab) → Auftrag verfällt.
    await clearPendingFill(tabId);
  }
}

/** Für Kontextmenü + Shortcut: besten Treffer für den aktiven Tab füllen. */
export async function matchAndFillActiveTab(
  vault: Vault,
): Promise<{ filled: FillResult; title: string } | 'no-match'> {
  const tab = await getActiveTab();
  if (!tab?.url) throw new Error('Aktueller Tab hat keine URL');
  await vault.touch();
  const entries = await vault.matchUrl(tab.url);
  if (entries.length === 0) return 'no-match';
  return fillEntry(vault, entries[0]!.id);
}

export type Route = (
  message: RuntimeMessage,
  sender: chrome.runtime.MessageSender,
) => Promise<RuntimeResponse>;

export function createRouter(vault: Vault): Route {
  return async (message) => {
    try {
      switch (message.type) {
        case 'UNLOCK':
          await vault.unlock(message.password, message.keyFileBase64);
          return ok(await vault.snapshot());
        case 'LOCK':
          await vault.lock();
          return ok(await vault.snapshot());
        case 'LOCK_STATE':
          return ok(await vault.snapshot());
        case 'LIST':
          await vault.touch();
          return ok({ entries: await vault.list(message.query) });
        case 'GET_ENTRY':
          await vault.touch();
          return ok({ entry: await vault.getEntry(message.entryId) });
        case 'MATCH_URL':
          await vault.touch();
          return ok({ entries: await vault.matchUrl(message.url) });
        case 'TOTP_NOW': {
          await vault.touch();
          const info: TotpInfo | null = await vault.totpNow(message.entryId);
          return ok(info);
        }
        case 'READ_FIELD': {
          await vault.touch();
          const value = await vault.readField(message.entryId, message.field);
          if (!value) throw new Error('Feld ist leer');
          return ok({ value });
        }
        case 'FILL':
          await vault.touch();
          return ok(await fillEntry(vault, message.entryId));
        case 'PREFILL_KEYFILE': {
          // ADR-010: Keyfile-Bytes aus dem Native-Host (agenix) — weiches
          // Fallback: kein Host → Diagnose-Text → Popup bietet Dateiauswahl.
          const { b64, path, error } = await fetchKeyfileViaNative();
          const name = path ? path.split('/').pop() : undefined;
          return ok(
            b64
              ? { b64, ...(name ? { name } : {}), ...(path ? { path } : {}) }
              : { ...(error ? { error } : {}) },
          );
        }
        case 'CREATE_ENTRY': {
          const entry = await vault.createEntry(message.fields);
          return ok({ entry, snapshot: await vault.snapshot() });
        }
        case 'UPDATE_ENTRY': {
          const entry = await vault.updateEntry(
            message.entryId,
            message.patch,
            message.clearTotp === true,
          );
          return ok({ entry, snapshot: await vault.snapshot() });
        }
        case 'DELETE_ENTRY': {
          await vault.removeEntry(message.entryId);
          return ok({ snapshot: await vault.snapshot() });
        }
        case 'SYNC_NOW': {
          const result = await vault.syncNow();
          return ok({ result, snapshot: await vault.snapshot() });
        }
        case 'SYNC_POLL': {
          const result = await vault.pollRemote();
          return ok({ result, snapshot: await vault.snapshot() });
        }
        case 'CONFLICT_RESOLVE': {
          await vault.resolveConflict(message.mode);
          return ok({ snapshot: await vault.snapshot() });
        }
        case 'CONNECT_DROPBOX': {
          await connectDropboxPkce(vault);
          await vault.pushBestEffort();
          return ok({ snapshot: await vault.snapshot() });
        }
        case 'DROPBOX_CODE_START': {
          return ok(await startDropboxCode());
        }
        case 'DROPBOX_CODE_FINISH': {
          await finishDropboxCode(vault, message.code);
          await vault.pushBestEffort();
          return ok({ snapshot: await vault.snapshot() });
        }
        case 'SET_REFRESH_TOKEN': {
          await vault.setRefreshToken(message.refreshToken);
          return ok({ snapshot: await vault.snapshot() });
        }
        case 'DISCONNECT_DROPBOX': {
          await vault.disconnect();
          return ok({ snapshot: await vault.snapshot() });
        }
        case 'SET_SETTINGS': {
          await vault.setSettings(message.patch);
          return ok({ snapshot: await vault.snapshot() });
        }
        case 'LIST_REMOTE_FILES': {
          return ok({ files: await vault.remoteFiles(message.suffixes ?? ['.kdbx']) });
        }
        case 'SET_KEYFILE_LOCAL': {
          await vault.setLocalKeyfile(message.name, message.b64);
          return ok({ snapshot: await vault.snapshot() });
        }
        case 'CLEAR_KEYFILE': {
          await vault.clearKeyfile();
          return ok({ snapshot: await vault.snapshot() });
        }
        case 'GET_DROPBOX_APP': {
          const cfg = dropboxAppConfig();
          return ok({
            appKey: cfg.appKey,
            appSecret: cfg.appSecret,
            redirectUri: dropboxRedirectUri(),
          });
        }
        case 'SET_DROPBOX_APP': {
          await saveDropboxAppConfig({
            appKey: message.appKey,
            appSecret: message.appSecret,
          });
          vault.invalidateCloud();
          return ok({ snapshot: await vault.snapshot() });
        }
        case 'FILL_INTO_DOM':
          return { ok: false, error: 'FILL_INTO_DOM ist nur für Content-Scripts (chrome.tabs)' };
        default: {
          const exhaustive: never = message;
          return { ok: false, error: `Unbekannter Nachrichtentyp: ${JSON.stringify(exhaustive)}` };
        }
      }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  };
}
