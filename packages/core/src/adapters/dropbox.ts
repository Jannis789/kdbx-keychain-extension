/**
 * Dropbox-Implementierung von `CloudPort` (ADR-002, ADR-005, ADR-007).
 *
 * Läuft identisch im Browser (Extension) und in Node (Tests) — nur
 * fetch + WebCrypto.
 *
 * **OAuth 2.0 impliziter Grant, wie Tusk es macht:** `response_type=token`,
 * kein Authorization-Code, kein PKCE, kein refresh_token, kein
 * client_secret. Der App-Key gehört zum Projekt (Build-Default, optional per
 * Host-Deploy überschrieben) — der Nutzer klickt nur „Verbinden". Dropbox
 * schickt `access_token` + `expires_in` im URL-Fragment zurück. Der Token
 * lebt ~4 Stunden; danach erneuert die Extension ihn per **passiver**
 * Re-Autorisierung (`launchWebAuthFlow({ interactiv: false })`) — ohne UI
 * und ohne neues Konto.
 *
 * Konflikt-Strategie: `putIfUnchanged` nutzt Dropbox' `mode: update` mit
 * erwarteter rev — bei Fremd-Änderung (409) wird die aktuelle rev gelesen
 * und als Konflikt zurückgegeben, nie still überschrieben.
 */
import type { CloudPort, CloudPutResult, RemoteFile } from '../ports/cloud';

interface ListFolderEntry {
  '.tag': string;
  name: string;
  path_lower?: string;
  size?: number;
  server_modified?: string;
}

interface ListFolderResponse {
  entries: ListFolderEntry[];
  cursor?: string;
  has_more?: boolean;
}

const AUTH_URL = 'https://www.dropbox.com/oauth2/authorize';
const API = 'https://api.dropboxapi.com/2/';
const CONTENT = 'https://content.dropboxapi.com/2/';

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function base64UrlEncode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    out += BASE64[b0 >> 2]! + BASE64[((b0 & 3) << 4) | (b1 >> 4)]!;
    if (i + 1 < bytes.length) out += BASE64[((b1 & 15) << 2) | (b2 >> 6)]!;
    if (i + 2 < bytes.length) out += BASE64[b2 & 63]!;
  }
  return out.replace(/\+/g, '-').replace(/\//g, '_');
}

interface CryptoLike {
  getRandomValues(array: Uint8Array): Uint8Array;
}

/** CSRF-State der Autorisierung (verhindert fremde Redirects). */
export function randomState(): string {
  const c = (globalThis as { crypto?: CryptoLike }).crypto;
  if (!c?.getRandomValues) throw new Error('crypto.getRandomValues nicht verfügbar');
  const rnd = new Uint8Array(16);
  c.getRandomValues(rnd);
  return base64UrlEncode(rnd);
}

// ---------- Impliziter Grant (Tusk-Modell) ----------

/**
 * Auth-URL des impliziten Grants. `redirect_uri` ist hier PFLICHT (anders als
 * beim Code-Flow) und muss in der Dropbox-App-Konsole exakt eingetragen sein —
 * Dropbox antwortet sonst „Invalid redirect_uri".
 */
export function buildAuthUrl(opts: {
  appKey: string;
  redirectUri: string;
  state: string;
}): string {
  const q = new URLSearchParams({
    client_id: opts.appKey,
    response_type: 'token',
    // Tusk setzt das genauso: keine erneute Freigabe-Seite bei jedem Connect.
    force_reapprove: 'false',
    redirect_uri: opts.redirectUri,
    state: opts.state,
    // Empirisch zwingend (2026-11): Ohne `scope` fordert Dropbox das volle
    // App-Scope-Set an — enthält die App Team-Scopes, endet der Consent mit
    // „Please sign in with a work account“ für private Konten. Die App-Scopes
    // hier explizit auf die genutzten, persönlichen Scopes eingrenzen
    // (Dropbox-Quelle: authorize?scope=…, Leerzeichen-getrennt).
    scope: 'files.content.read files.content.write files.metadata.read',
  });
  return `${AUTH_URL}?${q}`;
}

export interface AccessToken {
  accessToken: string;
  /** Lebensdauer ab Ausstellung (Dropbox: ~14400 s). */
  expiresInSeconds: number;
}

/**
 * Liest `access_token` aus der Redirect-URL. Dropbox legt ihn (impliziter
 * Grant) ins **Fragment** (`#access_token=…`); ein Query-Parameter wird
 * trotzdem akzeptiert, damit ein Host ihn auch mal anders liefern kann.
 */
export function parseAuthRedirect(url: string, expectedState: string): AccessToken {
  const parsed = new URL(url);
  const raw = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.search.slice(1);
  const params = new URLSearchParams(raw);
  const failure = params.get('error_description') ?? params.get('error');
  if (failure) throw new Error(`Dropbox-Autorisierung: ${failure}`);
  const token = params.get('access_token');
  if (!token) throw new Error('Dropbox lieferte kein access_token.');
  if (params.get('state') !== expectedState) throw new Error('OAuth-State-Mismatch — Abbruch.');
  const expires = Number(params.get('expires_in'));
  return {
    accessToken: token,
    expiresInSeconds: Number.isFinite(expires) && expires > 0 ? expires : 14_400,
  };
}

// ---------- CloudPort ----------

export interface DropboxOptions {
  /** Aktueller Access-Token (der Vault prüft den Ablauf, sonst re-auth). */
  getToken(): Promise<string>;
  /** Erneuert den Token passiv und liefert den neuen. */
  refreshToken(): Promise<string>;
  /** Nur für Tests. */
  fetchImpl?: typeof fetch;
}

export class DropboxCloud implements CloudPort {
  private current = '';

  constructor(private readonly opts: DropboxOptions) {}

  private f(): typeof fetch {
    return this.opts.fetchImpl ?? fetch;
  }

  private async token(): Promise<string> {
    if (!this.current) this.current = await this.opts.getToken();
    return this.current;
  }

  /**
   * Ein Dropbox-Call mit Bearer-Token. Antwortet Dropbox mit 401 (Token
   * abgelaufen/widerrufen), wird EINMAL passiv re-autorisiert und der Call
   * wiederholt — der Nutzer sieht davon nichts.
   */
  private async call(url: string, init: RequestInit): Promise<Response> {
    const headers = (): Record<string, string> => ({
      ...((init.headers as Record<string, string> | undefined) ?? {}),
      Authorization: `Bearer ${this.current}`,
    });
    this.current = await this.token();
    let res = await this.f()(url, { ...init, headers: headers() });
    if (res.status !== 401) return res;
    this.current = await this.opts.refreshToken();
    res = await this.f()(url, { ...init, headers: headers() });
    return res;
  }

  /** Poll-Basis: nur die rev, kein Inhalt (Port: `CloudPort.fetchRev`). */
  async fetchRev(path: string): Promise<string> {
    const res = await this.call(`${API}files/get_metadata`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, include_deleted: false }),
    });
    if (!res.ok) return '';
    const j = (await res.json()) as { rev?: string };
    return j.rev ?? '';
  }

  async fetchLatest(remotePath: string): Promise<{ bytes: Uint8Array; rev: string }> {
    const res = await this.call(`${CONTENT}files/download`, {
      method: 'POST',
      headers: { 'Dropbox-API-Arg': JSON.stringify({ path: remotePath }) },
    });
    if (!res.ok) {
      throw new Error(`dropbox download fehlgeschlagen (${res.status}): ${(await res.text()).slice(0, 200)}`);
    }
    const meta = JSON.parse(res.headers.get('dropbox-api-result') ?? '{}') as { rev?: string };
    return { bytes: new Uint8Array(await res.arrayBuffer()), rev: meta.rev ?? '' };
  }

  /**
   * Alle Dateien mit einer der Endungen im App-Scope. Rekursiv, weil niemand
   * seinen Vault-Pfad kennt; paginiert mit Deckel (`has_more` → continue),
   * damit ein volles Dropbox-Konto die Options-Seite nicht blockiert.
   */
  async listFiles(suffixes: readonly string[]): Promise<RemoteFile[]> {
    const needles = suffixes.map((s) => s.toLowerCase());
    const found: RemoteFile[] = [];
    const post = async (endpoint: string, body: unknown): Promise<ListFolderResponse> => {
      const res = await this.call(`${API}files/${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        throw new Error(`dropbox list_folder fehlgeschlagen (${res.status}): ${(await res.text()).slice(0, 200)}`);
      }
      return (await res.json()) as ListFolderResponse;
    };
    const take = (entries: ListFolderResponse['entries']): void => {
      for (const e of entries) {
        if (e['.tag'] !== 'file') continue;
        const name = e.name.toLowerCase();
        if (!needles.some((n) => name.endsWith(n))) continue;
        if (!e.path_lower) continue; // Dropbox liefert ihn immer; ohne ihn kein Eintrag
        found.push({
          path: e.path_lower,
          name: e.name,
          bytes: e.size ?? 0,
          modified: e.server_modified ?? '',
        });
      }
    };

    let page = await post('list_folder', { path: '', recursive: true, limit: 2000 });
    take(page.entries);
    for (let i = 0; i < 4 && page.has_more && page.cursor; i++) {
      page = await post('list_folder/continue', { cursor: page.cursor });
      take(page.entries);
    }
    return found.sort((a, b) => a.path.localeCompare(b.path));
  }

  async putIfUnchanged(
    remotePath: string,
    bytes: Uint8Array,
    expectedRev: string,
  ): Promise<CloudPutResult> {
    const arg = {
      path: remotePath,
      mode: { '.tag': 'update', update: expectedRev },
      autorename: false,
      mute: false,
    };
    const res = await this.call(`${CONTENT}files/upload`, {
      method: 'POST',
      headers: {
        'Dropbox-API-Arg': JSON.stringify(arg),
        'Content-Type': 'application/octet-stream',
      },
      // Kopie, damit .buffer exakt die Nutzdaten enthält (Views könnten größer sein)
      body: bytes.slice().buffer as ArrayBuffer,
    });
    if (res.ok) {
      const meta = (await res.json()) as { rev?: string };
      return { ok: true, newRev: meta.rev ?? '' };
    }
    if (res.status === 409) {
      return { ok: false, reason: 'conflict', currentRev: await this.fetchRev(remotePath) };
    }
    return { ok: false, reason: 'network', detail: (await res.text()).slice(0, 200) };
  }
}
