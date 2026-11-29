/**
 * Dropbox-Connect aus der Extension heraus: OAuth 2.0 mit **implizitem
 * Grant** — genau wie Tusk (ADR-007).
 *
 * Kein Code-Austausch, kein PKCE, kein refresh_token, kein client_secret:
 * `launchWebAuthFlow` liefert die Redirect-URL, der Access-Token steht im
 * Fragment. Dropbox verlangt dabei eine exakt registrierte `redirect_uri` —
 * die App-Konsole muss `chrome.identity.getRedirectURL('dropbox')` enthalten
 * (Firefox: `https://<sha1 der Extension-ID>.extensions.allizom.org/dropbox` —
 * Firefox 127+ bildet die Subdomain als SHA-1 der **gepinnten** gecko.id
 * (`ext-identity.js`: CryptoHash("sha1") über `extension.id`); sie ist damit
 * stabil über Profile, Reinstallationen und Rebuilds hinweg).
 *
 * Abgelaufene Tokens (~4 h) erneuert `reauthorizeDropbox()` **passiv**
 * (`interactive: false`): kein Fenster, kein neuer Klick, solange die
 * Freigabe in Dropbox noch besteht.
 */
import { buildAuthUrl, parseAuthRedirect, randomState, type AccessToken } from '@kdbx-keychain/core';
import { hasResolvedAppKey, resolvedAppKey } from './credentials';
import { dlog } from '../../shared/debug-log';

const REDIRECT_PATH = 'dropbox';

export function dropboxRedirectUri(): string {
  return chrome.identity.getRedirectURL(REDIRECT_PATH);
}

async function authorize(interactive: boolean): Promise<AccessToken> {
  if (!hasResolvedAppKey()) {
    throw new Error('Kein Dropbox App-Key — Build-Default fehlt und kein Host-Deploy vorhanden.');
  }
  const state = randomState();
  const redirectUri = dropboxRedirectUri();
  dlog(`oauth: start (interactive=${interactive}, redirectUri=${redirectUri})`);
  const url = buildAuthUrl({ appKey: resolvedAppKey(), redirectUri, state });
  const redirect = await new Promise<string>((resolve, reject) => {
    chrome.identity.launchWebAuthFlow({ url, interactive }, (result) => {
      const err = chrome.runtime.lastError;
      if (err) {
        dlog(`oauth: launchWebAuthFlow-Fehler: ${err.message}`);
        reject(
          new Error(
            `${err.message} — Redirect-URI „${redirectUri}" in der Dropbox-App-Konsole eingetragen („Allow public clients" aktiv)?`,
          ),
        );
      } else if (!result) {
        reject(new Error(`OAuth-Fenster ohne Ergebnis. Erwartete Redirect-URI: ${redirectUri}`));
      } else {
        resolve(result);
      }
    });
  });
  dlog('oauth: Redirect erhalten (Grant OK)');
  return parseAuthRedirect(redirect, state);
}

/** Interaktiv: der eine Klick des Nutzers (Options „Verbinden"). */
export function connectDropbox(): Promise<AccessToken> {
  return authorize(true);
}

/** Passiv: stiller Token-Erneuerungslauf (401 oder Ablauf), ohne UI. */
export function reauthorizeDropbox(): Promise<AccessToken> {
  return authorize(false);
}
