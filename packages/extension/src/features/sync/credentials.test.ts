import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_DROPBOX_APP_KEY } from './dropbox-app';
import { hasResolvedAppKey, loadDropboxAppConfig, resolvedAppKey, resolvedRemotePath } from './credentials';

/** Minimal-attrappe für chrome.storage.managed (Callback-Stil, wie im Code). */
function stubManaged(managed: Record<string, unknown>): void {
  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: { lastError: undefined },
    storage: {
      managed: { get: (_keys: string[], cb: (r: Record<string, unknown>) => void) => cb(managed) },
    },
  };
}

describe('Dropbox-App-Key (ADR-007/ADR-012)', () => {
  beforeEach(() => stubManaged({}));

  it('ohne Host-Deploy gilt der Build-Default — der Nutzer trägt nichts ein', async () => {
    await loadDropboxAppConfig();
    expect(resolvedAppKey()).toBe(DEFAULT_DROPBOX_APP_KEY);
    expect(hasResolvedAppKey()).toBe(true);
  });

  it('Host-Deploy überschreibt den Default (ADR-012)', async () => {
    stubManaged({ appKey: 'host-key', remotePath: '/h.kdbx' });
    await loadDropboxAppConfig();
    expect(resolvedAppKey()).toBe('host-key');
    expect(resolvedRemotePath()).toBe('/h.kdbx');
  });

  it('remotePath kommt ausschließlich vom Host', async () => {
    await loadDropboxAppConfig();
    expect(resolvedRemotePath()).toBe('');
  });
});
