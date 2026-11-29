import { describe, expect, it } from 'vitest';
import {
  buildAuthUrl,
  DropboxCloud,
  parseAuthRedirect,
  randomState,
} from './dropbox';

/** Fake-fetch: erste passende Route gewinnt. */
function router(routes: Array<{ match: string; handle: (url: string, init?: RequestInit) => Response }>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, ...(init ? { init } : {}) });
    const route = routes.find((r) => u.includes(r.match));
    if (!route) throw new Error(`keine Route für ${u}`);
    return route.handle(u, init);
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const jsonRes = (body: unknown, status = 200, headers?: Record<string, string>): Response =>
  new Response(JSON.stringify(body), { status, ...(headers ? { headers } : {}) });

const downloadRes = (bytes: number[], rev: string): Response =>
  new Response(new Uint8Array(bytes), { status: 200, headers: { 'dropbox-api-result': JSON.stringify({ rev }) } });

describe('OAuth (implizit, wie Tusk)', () => {
  it('Auth-URL: response_type=token, redirect_uri Pflicht, kein PKCE/kein Secret', () => {
    const url = new URL(
      buildAuthUrl({ appKey: 'app-1', redirectUri: 'https://cb/dropbox', state: 'st-1' }),
    );
    expect(url.searchParams.get('client_id')).toBe('app-1');
    expect(url.searchParams.get('response_type')).toBe('token');
    expect(url.searchParams.get('force_reapprove')).toBe('false');
    expect(url.searchParams.get('redirect_uri')).toBe('https://cb/dropbox');
    expect(url.searchParams.get('state')).toBe('st-1');
    // Scope-Set explizit eingrenzen: ohne `scope` fordert Dropbox das volle
    // App-Set (inkl. Team-Scopes) an → Consent verlangt „work account".
    expect(url.searchParams.get('scope')).toBe(
      'files.content.read files.content.write files.metadata.read',
    );
    // Der Code-Flow (PKCE, offline-Token) ist bewusst NICHT mehr drin.
    expect(url.search).not.toContain('code_challenge');
    expect(url.search).not.toContain('token_access_type');
    expect(url.search).not.toContain('client_secret');
  });

  it('randomState ist URL-sicher und je Aufruf verschieden', () => {
    const a = randomState();
    const b = randomState();
    expect(a).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(a).not.toBe(b);
  });

  it('parseAuthRedirect liest das Token aus dem Fragment', () => {
    const t = parseAuthRedirect(
      'https://cb/dropbox#access_token=at-9&token_type=bearer&expires_in=14400&uid=42&state=st',
      'st',
    );
    expect(t).toEqual({ accessToken: 'at-9', expiresInSeconds: 14_400 });
  });

  it('parseAuthRedirect: fehlendes expires_in fällt auf 4 Stunden zurück', () => {
    const t = parseAuthRedirect('https://cb/dropbox#access_token=at-1&state=st', 'st');
    expect(t.expiresInSeconds).toBe(14_400);
  });

  it('parseAuthRedirect: State-Mismatch und Fehlermeldungen fliegen', () => {
    expect(() => parseAuthRedirect('https://cb/dropbox#access_token=a&state=fremd', 'st')).toThrow(
      /State/,
    );
    expect(() =>
      parseAuthRedirect('https://cb/dropbox#error=access_denied&error_description=Nope&state=st', 'st'),
    ).toThrow(/Nope/);
    expect(() => parseAuthRedirect('https://cb/dropbox#state=st', 'st')).toThrow(/access_token/);
  });
});

describe('DropboxCloud', () => {
  const makeCloud = (
    routes: Array<{ match: string; handle: (u: string, i?: RequestInit) => Response }>,
    tokens: { get?: string; renewed?: string } = {},
  ) => {
    const { impl, calls } = router(routes);
    const stats = { getCalls: 0, renewCalls: 0 };
    const cloud = new DropboxCloud({
      getToken: async () => {
        stats.getCalls += 1;
        return tokens.get ?? 'at-1';
      },
      refreshToken: async () => {
        stats.renewCalls += 1;
        return tokens.renewed ?? 'at-2';
      },
      fetchImpl: impl,
    });
    return { cloud, calls, stats };
  };

  const bearer = (c: { init?: RequestInit }): string =>
    ((c.init?.headers ?? {}) as Record<string, string>)['Authorization'] ?? '';

  it('holt den Token einmal und schickt ihn als Bearer', async () => {
    const { cloud, calls, stats } = makeCloud([
      { match: 'files/download', handle: () => downloadRes([1], 'r1') },
      { match: 'files/get_metadata', handle: () => jsonRes({ rev: 'r1' }) },
    ]);
    await cloud.fetchLatest('/x');
    await cloud.fetchRev('/x');
    expect(stats.getCalls).toBe(1);
    expect(stats.renewCalls).toBe(0);
    expect(bearer(calls[0]!)).toBe('Bearer at-1');
  });

  it('401 → Token einmal passiv erneuern und Call wiederholen', async () => {
    let round = 0;
    const { cloud, calls, stats } = makeCloud(
      [
        {
          match: 'files/download',
          handle: () => {
            round += 1;
            return round === 1
              ? jsonRes({ error_summary: 'expired_access_token/' }, 401)
              : downloadRes([7], 'r7');
          },
        },
      ],
      { get: 'at-1', renewed: 'at-2' },
    );
    const r = await cloud.fetchLatest('/x');
    expect(Array.from(r.bytes)).toEqual([7]);
    expect(stats.renewCalls).toBe(1);
    expect(calls).toHaveLength(2);
    expect(bearer(calls[1]!)).toBe('Bearer at-2');
  });

  it('fetchLatest liefert bytes + rev aus dropbox-api-result', async () => {
    const { cloud } = makeCloud([
      { match: 'files/download', handle: () => downloadRes([1, 2, 3], 'abc') },
    ]);
    const r = await cloud.fetchLatest('kdbx/test.kdbx');
    expect(Array.from(r.bytes)).toEqual([1, 2, 3]);
    expect(r.rev).toBe('abc');
  });

  it('putIfUnchanged: Erfolg mit neuer rev', async () => {
    const { cloud, calls } = makeCloud([{ match: 'files/upload', handle: () => jsonRes({ rev: 'def' }) }]);
    const r = await cloud.putIfUnchanged('p', new Uint8Array([9]), 'abc');
    expect(r).toEqual({ ok: true, newRev: 'def' });
    const arg =
      ((calls.find((c) => c.url.includes('files/upload'))!.init?.headers ?? {}) as Record<string, string>)['Dropbox-API-Arg'] ?? '{}';
    expect(JSON.parse(arg).mode).toEqual({ '.tag': 'update', update: 'abc' });
  });

  it('putIfUnchanged: 409 → Konflikt mit currentRev (kein Overwrite)', async () => {
    const { cloud } = makeCloud([
      { match: 'files/upload', handle: () => jsonRes({ error_summary: 'conflict/' }, 409) },
      { match: 'files/get_metadata', handle: () => jsonRes({ rev: 'xyz' }) },
    ]);
    const r = await cloud.putIfUnchanged('p', new Uint8Array([9]), 'abc');
    expect(r).toEqual({ ok: false, reason: 'conflict', currentRev: 'xyz' });
  });

  it('listFiles filtert nach Endung und folgt has_more', async () => {
    let page = 0;
    const { cloud, calls } = makeCloud([
      {
        match: 'files/list_folder/continue',
        handle: () => {
          page += 1;
          return jsonRes({
            entries: [
              { '.tag': 'file', name: 'alt.KDBX', path_lower: '/apps/kdbx/archiv/alt.kdbx', size: 4096 },
            ],
            has_more: false,
          });
        },
      },
      {
        match: 'files/list_folder',
        handle: () =>
          jsonRes({
            entries: [
              { '.tag': 'file', name: 'export.kdbx', path_lower: '/apps/kdbx/export.kdbx', size: 2048, server_modified: '2026-11-28T10:00:00Z' },
              { '.tag': 'file', name: 'notizen.txt', path_lower: '/apps/kdbx/notizen.txt', size: 10 },
              { '.tag': 'folder', name: 'Archiv', path_lower: '/apps/kdbx/archiv' },
            ],
            cursor: 'c1',
            has_more: true,
          }),
      },
    ]);
    const files = await cloud.listFiles(['.kdbx']);
    expect(files.map((f) => f.path)).toEqual(['/apps/kdbx/archiv/alt.kdbx', '/apps/kdbx/export.kdbx']);
    expect(files.find((f) => f.name === 'export.kdbx')?.bytes).toBe(2048);
    expect(page).toBe(1);
    expect(calls.some((c) => c.url.includes('list_folder/continue'))).toBe(true);
  });

  it('fetchRev holt nur die rev (kein Download) und ist bei Fehlern leer', async () => {
    const { cloud, calls } = makeCloud([{ match: 'files/get_metadata', handle: () => jsonRes({ rev: 'rev-9' }) }]);
    expect(await cloud.fetchRev('/kdbx/test.kdbx')).toBe('rev-9');
    expect(calls.some((c) => c.url.includes('files/download'))).toBe(false);

    const broken = makeCloud([
      { match: 'files/get_metadata', handle: () => jsonRes({ error_summary: 'path/not_found/' }, 409) },
    ]);
    expect(await broken.cloud.fetchRev('/weg')).toBe('');
  });
});
