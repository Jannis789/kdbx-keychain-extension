/**
 * Dropbox-Connect aus der Extension heraus: OAuth 2.0 + PKCE (ADR-002).
 * Der App-Key kommt aus der Options-Pflege bzw. dem Host-Deploy (ADR-012) —
 * ein Secret gehört nie in den Auth-Flow.
 *
 * Redirect-URI: chrome.identity.getRedirectURL() liefert
 * https://<extension-id>.chromiumapp.org/ (Firefox: …extensions.allizom.org/) — die
 * Extension-ID ist über das öffentliche "key"-Feld im Manifest gepinnt, damit
 * die URI in der Dropbox-App-Konsole einmalig eingetragen werden kann.
 */
import { buildAuthUrl, exchangeCode, generatePkce } from '@kdbx-keychain/core';
import { chromeKV } from '../../platform/storage';
import { hasResolvedAppKey, resolvedAppKey } from './credentials';
import type { Vault } from '../vault/vault';

export function dropboxRedirectUri(): string {
  return chrome.identity.getRedirectURL();
}

/** PKCE-Verifier zwischen „Autorisieren" und „Code einfügen" (RAM). */
const PKCE_KEY = 'kdbx.pkce';
const session = chromeKV(chrome.storage.session);

/**
 * Ohne Redirect-URI (Firefox-freundlich): Dropbox zeigt den Code auf
 * dropbox.com an, der Nutzer fügt ihn ein. Keine Registrierung in der
 * App-Konsole nötig — der Verifier bleibt bis dahin in storage.session.
 */
export async function startDropboxCode(): Promise<{ url: string }> {
  if (!hasResolvedAppKey()) {
    throw new Error('Kein Dropbox App-Key — in den Einstellungen pflegen oder per Host-Deploy liefern.');
  }
  const pkce = await generatePkce();
  await session.set(PKCE_KEY, { verifier: pkce.verifier, state: pkce.state });
  const url = buildAuthUrl({ appKey: resolvedAppKey(), pkce });
  await chrome.tabs.create({ url });
  return { url };
}

export async function finishDropboxCode(vault: Vault, code: string): Promise<void> {
  const stored = (await session.get(PKCE_KEY)) as { verifier: string } | undefined;
  if (!stored) throw new Error('Kein offener Auth-Versuch — bitte erst „1. Code anfordern".');
  const tokens = await exchangeCode({
    appKey: resolvedAppKey(),
    code: code.trim(),
    codeVerifier: stored.verifier,
  });
  await session.remove(PKCE_KEY);
  if (!tokens.refreshToken) throw new Error('Dropbox lieferte keinen refresh_token.');
  await vault.setRefreshToken(tokens.refreshToken);
}

export async function connectDropboxPkce(vault: Vault): Promise<void> {
  if (!hasResolvedAppKey()) {
    throw new Error('Kein Dropbox App-Key — in den Einstellungen pflegen oder per Host-Deploy liefern.');
  }
  const pkce = await generatePkce();
  const redirectUri = dropboxRedirectUri();
  const appKey = resolvedAppKey();
  const url = buildAuthUrl({ appKey, redirectUri, pkce });
  const redirect = await new Promise<string | undefined>((resolve, reject) => {
    chrome.identity.launchWebAuthFlow({ url, interactive: true }, (res) => {
      const err = chrome.runtime.lastError;
      if (err) reject(err.message);
      else resolve(res);
    });
  }).catch((detail: string) => {
    throw new Error(`${detail} — Redirect-URI in der Dropbox-Konsole eingetragen? ${redirectUri}`);
  });
  if (!redirect) {
    throw new Error(
      `OAuth-Fenster ohne Ergebnis. Dropbox prüft die Redirect-URI exakt — dieser Wert muss in der App-Konsole unter „OAuth 2 → Redirect URIs" stehen: ${redirectUri}`,
    );
  }
  const parsed = new URL(redirect);
  const code = parsed.searchParams.get('code');
  if (!code) throw new Error('OAuth abgebrochen — kein Authorization-Code.');
  if (parsed.searchParams.get('state') !== pkce.state) {
    throw new Error('OAuth-State-Mismatch — Abbruch.');
  }
  const tokens = await exchangeCode({
    appKey,
    code,
    redirectUri,
    codeVerifier: pkce.verifier,
  });
  if (!tokens.refreshToken) throw new Error('Dropbox lieferte keinen refresh_token.');
  await vault.setRefreshToken(tokens.refreshToken);
}
