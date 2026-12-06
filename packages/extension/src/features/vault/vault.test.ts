/**
 * Vault-Tests — die Kerninvarianten ohne Browser:
 *  - ADR-004: Zugangsdaten NUR in storage.session; SW-Neustart (neue Vault-
 *    Instanz, gleiche Stores) rekonstruiert den Tresor; Lock räumt auf.
 *  - ADR-005: Mutation → sofortiger rev-optimistischer Push; 409 → Konflikt-
 *    Zustand; Auflösung nur explizit (push/pull), nie stilles Overwrite.
 *  - Auto-Lock-Fenster inkl. Rescheduling.
 */
import { describe, expect, it } from 'vitest';
import type {
  CloudPort,
  CloudPutResult,
  DatabasePort,
  EntryFields,
  KeychainEntry,
  RemoteFile,
  UnlockOptions,
  UnlockedDatabase,
} from '@kdbx-keychain/core';
import { decodeBase64, encodeBase64 } from '../../shared/base64';
import type { AlarmScheduler, CloudFactory, KVStore } from './ports';
import { AUTO_LOCK_ALARM, Vault } from './vault';

const MASTER = 'master-pw';
const K = {
  creds: 'kdbx.creds',
  bytes: 'kdbx.bytes',
  cache: 'kdbx.cache',
  rev: 'kdbx.rev',
  token: 'kdbx.accessToken',
  tokenExp: 'kdbx.accessTokenExpiresAt',
  dirty: 'kdbx.dirty',
} as const;

// ---------- Fakes ----------

function memKV(): KVStore & { dump(): Map<string, unknown> } {
  const map = new Map<string, unknown>();
  return {
    get: async (k) => map.get(k),
    set: async (k, v) => {
      map.set(k, v);
    },
    remove: async (k) => {
      map.delete(k);
    },
    dump: () => map,
  };
}

class FakeAlarms implements AlarmScheduler {
  readonly created: Array<{ name: string; delaySeconds: number }> = [];
  readonly cleared: string[] = [];
  async create(name: string, delaySeconds: number): Promise<void> {
    this.created.push({ name, delaySeconds });
  }
  async clear(name: string): Promise<void> {
    this.cleared.push(name);
  }
}

interface FakeDbState {
  seed: string;
  entries: Record<string, EntryFields>;
}

/** In-Memory-UnlockedDatabase mit JSON-Serialisierung (Format wie echtes KDBX behandelbar). */
class FakeDb implements UnlockedDatabase {
  private readonly entries: Map<string, EntryFields>;
  private seq = 0;

  constructor(state: FakeDbState) {
    this.entries = new Map(Object.entries(state.entries));
  }

  static serialize(seed: string, entries: Record<string, EntryFields>): Uint8Array {
    const state: FakeDbState = { seed, entries };
    return new TextEncoder().encode(JSON.stringify(state));
  }

  private static entry(id: string, fields: EntryFields): KeychainEntry {
    return { id, groupId: 'root', fields, createdAt: 0, modifiedAt: 0 };
  }

  list(): KeychainEntry[] {
    return [...this.entries].map(([id, fields]) => FakeDb.entry(id, fields));
  }
  search(q: string): KeychainEntry[] {
    const needle = q.toLowerCase();
    return this.list().filter((e) => (e.fields.title ?? '').toLowerCase().includes(needle));
  }
  matchUrl(url: string): KeychainEntry[] {
    return this.list().filter((e) => !!e.fields.url && url.includes(e.fields.url));
  }
  totp(id: string) {
    return this.list().find((e) => e.id === id)?.fields.totp ?? null;
  }
  async totpNow(id: string) {
    return this.totp(id) ? { code: '654321', remainingSeconds: 17 } : null;
  }
  create(fields: EntryFields, _groupId?: string): KeychainEntry {
    const id = `new${++this.seq}`;
    this.entries.set(id, fields);
    return FakeDb.entry(id, fields);
  }
  update(id: string, patch: Partial<EntryFields>): KeychainEntry {
    const current = this.entries.get(id);
    if (!current) throw new Error(`Eintrag nicht gefunden: ${id}`);
    const next: EntryFields = { ...current, ...patch };
    if (patch.totp === undefined && 'totp' in patch) delete next.totp;
    this.entries.set(id, next);
    return FakeDb.entry(id, next);
  }
  remove(id: string): void {
    if (!this.entries.delete(id)) throw new Error(`Eintrag nicht gefunden: ${id}`);
  }
  async serialize(): Promise<Uint8Array> {
    const state: FakeDbState = { seed: 'state', entries: Object.fromEntries(this.entries) };
    return new TextEncoder().encode(JSON.stringify(state));
  }
}

class FakePort implements DatabasePort {
  constructor(
    private readonly master: string,
    private readonly keyfile?: Uint8Array,
  ) {}
  async open(bytes: Uint8Array, credentials: UnlockOptions): Promise<UnlockedDatabase> {
    if (credentials.password !== this.master) throw new Error('InvalidKey');
    // Keyfile-DBs: nur mit genau diesen Bytes (ADR-003)
    const got = credentials.keyFileBytes;
    if (this.keyfile) {
      if (!got || got.length !== this.keyfile.length) throw new Error('InvalidKey');
      if (got.some((b, i) => b !== this.keyfile![i])) throw new Error('InvalidKey');
    } else if (got) {
      throw new Error('InvalidKey');
    }
    const state = JSON.parse(new TextDecoder().decode(bytes)) as FakeDbState;
    return new FakeDb(state);
  }
}

class FakeCloud implements CloudPort {
  seq = 10;
  failNext: 'network' | null = null;
  /** Pfad → Keyfile-Bytes (One-Shot-Downloads zählen mit). */
  keyfiles: Record<string, Uint8Array> = {};
  downloads: string[] = [];
  constructor(
    public remoteRev: string,
    public remoteBytes: Uint8Array,
  ) {}
  async fetchLatest(path: string) {
    const keyfile = this.keyfiles[path];
    if (keyfile) {
      this.downloads.push(path);
      return { bytes: keyfile, rev: 'key-rev' };
    }
    return { bytes: this.remoteBytes, rev: this.remoteRev };
  }
  async fetchRev(_path: string) {
    return this.remoteRev;
  }
  files: RemoteFile[] = [];
  async listFiles(_suffixes: readonly string[]): Promise<RemoteFile[]> {
    return this.files;
  }
  async putIfUnchanged(
    _path: string,
    bytes: Uint8Array,
    expectedRev: string,
  ): Promise<CloudPutResult> {
    if (this.failNext === 'network') {
      this.failNext = null;
      return { ok: false, reason: 'network', detail: 'Netzwerk weg' };
    }
    if (expectedRev !== this.remoteRev) {
      return { ok: false, reason: 'conflict', currentRev: this.remoteRev };
    }
    this.remoteBytes = bytes;
    this.remoteRev = `r${++this.seq}`;
    return { ok: true, newRev: this.remoteRev };
  }
}

// ---------- Fixture ----------

function makeFixture(opts: { cloud?: FakeCloud; keyfile?: Uint8Array } = {}) {
  const session = memKV();
  const local = memKV();
  const alarms = new FakeAlarms();
  const cloud = opts.cloud ?? new FakeCloud('r1', FakeDb.serialize('unused', {}));
  const factory: CloudFactory = () => cloud;
  let t = 1_000;
  const deps = {
    session,
    local,
    alarms,
    port: new FakePort(MASTER, opts.keyfile),
    cloudFactory: factory,
  };
  // Access-Token vorab in die Session legen, damit der Sync-Pfad mitläuft
  // (Tests ohne Dropbox-Fokus können ihn via disconnect() entfernen).
  void session.set(K.token, 'at-test');
  void session.set(K.tokenExp, Number.MAX_SAFE_INTEGER);
  const vault = new Vault({ ...deps, now: () => t });
  return {
    vault,
    session,
    local,
    alarms,
    cloud,
    deps,
    setTime: (ms: number) => {
      t = ms;
    },
  };
}

async function seedCache(
  local: KVStore,
  seed: string,
  entries: Record<string, EntryFields>,
  rev = 'r1',
): Promise<void> {
  await local.set(K.cache, encodeBase64(FakeDb.serialize(seed, entries)));
  await local.set(K.rev, rev);
}

function decodeState(bytes: Uint8Array): FakeDbState {
  return JSON.parse(new TextDecoder().decode(bytes)) as FakeDbState;
}

// ---------- Tests ----------

describe('Vault — Unlock/Lock (ADR-004)', () => {
  it('„every-launch“: Zugangsdaten nur in der Session, nie auf Disk', async () => {
    const f = makeFixture();
    await seedCache(f.local, 's1', { e1: { title: 'Demo' } });
    await f.vault.setSettings({ restartIn: 'every-launch' });
    await f.vault.unlock(MASTER);

    expect(f.vault.unlocked).toBe(true);
    const creds = (await f.session.get(K.creds)) as { password?: string } | undefined;
    expect(creds?.password).toBe(MASTER);
    // NIE auf Disk:
    expect(f.local.dump().has(K.creds)).toBe(false);
    expect((await f.local.get('kdbx.password')) ?? null).toBeNull();
  });

  it('„never“ (Default): Passwort-Spiegel zusätzlich in storage.local', async () => {
    const f = makeFixture();
    await seedCache(f.local, 's1', { e1: { title: 'Demo' } });
    await f.vault.unlock(MASTER);

    const creds = (await f.session.get(K.creds)) as { password?: string } | undefined;
    const mirror = (await f.local.get(K.creds)) as { password?: string } | undefined;
    expect(creds?.password).toBe(MASTER);
    expect(mirror?.password).toBe(MASTER); // ADR-004-Amendment „restart in“
  });

  it('Service-Worker-Neustart: neue Vault-Instanz rekonstruiert aus storage.session', async () => {
    const f = makeFixture();
    await seedCache(f.local, 's1', { e1: { title: 'Demo' } });
    await f.vault.unlock(MASTER);
    await f.vault.createEntry({ title: 'Bleibt über SW-Neustart' });

    // "Neustart": gleiche Stores, frische Vault-Instanz (In-Memory-DB weg)
    const revived = new Vault({ ...f.deps });
    const snap = await revived.snapshot();
    expect(snap.unlocked).toBe(true);
    const entries = await revived.list();
    expect(entries.map((e) => e.fields.title)).toContain('Bleibt über SW-Neustart');
  });

  it('Lock löscht Session-Zustand komplett', async () => {
    const f = makeFixture();
    await seedCache(f.local, 's1', { e1: { title: 'Demo' } });
    await f.vault.unlock(MASTER);
    await f.vault.lock();

    expect(f.vault.unlocked).toBe(false);
    expect(await f.session.get(K.creds)).toBeUndefined();
    expect(await f.session.get(K.bytes)).toBeUndefined();
    expect(f.alarms.cleared).toContain(AUTO_LOCK_ALARM);
  });

  it('falsches Passwort wirft und lässt den Tresor gesperrt', async () => {
    const f = makeFixture();
    await seedCache(f.local, 's1', { e1: { title: 'Demo' } });
    await expect(f.vault.unlock('falsch')).rejects.toThrow(/Entsperren fehlgeschlagen/);
    expect(f.vault.unlocked).toBe(false);
    expect(await f.session.get(K.creds)).toBeUndefined();
  });

  it('ohne Cache lädt Unlock die DB aus der Cloud und speichert rev + Cache', async () => {
    const cloud = new FakeCloud('rX', FakeDb.serialize('remote-seed', { re: { title: 'Remote Entry' } }));
    const f = makeFixture({ cloud });
    await f.vault.setAccessToken({ accessToken: 'at-test', expiresInSeconds: 14_400 });
    await f.vault.unlock(MASTER);

    const entries = await f.vault.list();
    expect(entries.map((e) => e.fields.title)).toContain('Remote Entry');
    expect(await f.local.get(K.rev)).toBe('rX');
    expect(typeof (await f.local.get(K.cache))).toBe('string');
  });
});

describe('Vault — Sync (ADR-005)', () => {
  it('Mutation pusht sofort, aktualisiert rev/cache, dirty=false', async () => {
    const f = makeFixture();
    await seedCache(f.local, 's1', { e1: { title: 'Demo' } });
    await f.vault.unlock(MASTER);

    await f.vault.createEntry({ title: 'Neu von der Extension' });

    expect(f.cloud.remoteRev).not.toBe('r1'); // gepusht
    const remoteState = decodeState(f.cloud.remoteBytes);
    expect(Object.values(remoteState.entries).some((e) => e.title === 'Neu von der Extension')).toBe(true);
    const snap = await f.vault.snapshot();
    expect(snap.sync.dirty).toBe(false);
    expect(snap.sync.conflict).toBeNull();
    expect(snap.sync.lastSyncAt).not.toBeNull();
  });

  it('409 → Konflikt-Zustand; resolve(pull) übernimmt Remote-Version', async () => {
    const cloud = new FakeCloud('r9', FakeDb.serialize('remote', { re: { title: 'Remote Entry' } }));
    const f = makeFixture({ cloud });
    await seedCache(f.local, 's1', { e1: { title: 'Lokal' } }, 'r1');
    await f.vault.unlock(MASTER);

    await f.vault.createEntry({ title: 'Lokale Änderung' });
    let snap = await f.vault.snapshot();
    expect(snap.sync.conflict?.remoteRev).toBe('r9');

    await f.vault.resolveConflict('pull');
    snap = await f.vault.snapshot();
    expect(snap.sync.conflict).toBeNull();
    expect(snap.sync.rev).toBe('r9');
    const titles = (await f.vault.list()).map((e) => e.fields.title);
    expect(titles).toContain('Remote Entry');
    expect(titles).not.toContain('Lokale Änderung'); // bewusst verworfen
  });

  it('409 → resolve(push) setzt lokale Version durch', async () => {
    const cloud = new FakeCloud('r9', FakeDb.serialize('remote', { re: { title: 'Remote Entry' } }));
    const f = makeFixture({ cloud });
    await seedCache(f.local, 's1', { e1: { title: 'Lokal' } }, 'r1');
    await f.vault.unlock(MASTER);
    await f.vault.createEntry({ title: 'Lokale Änderung' });
    expect((await f.vault.snapshot()).sync.conflict).not.toBeNull();

    await f.vault.resolveConflict('push');
    const snap = await f.vault.snapshot();
    expect(snap.sync.conflict).toBeNull();
    expect(snap.sync.rev).toBe('r11');
    expect(Object.values(decodeState(f.cloud.remoteBytes).entries).some((e) => e.title === 'Lokale Änderung')).toBe(true);
  });

  it('Netzwerkfehler beim Push bleibt lokal (dirty) und landet nicht remote', async () => {
    const f = makeFixture();
    f.cloud.failNext = 'network';
    await seedCache(f.local, 's1', { e1: { title: 'Demo' } });
    await f.vault.unlock(MASTER);

    await f.vault.createEntry({ title: 'Nur lokal' });
    const snap = await f.vault.snapshot();
    expect(snap.sync.dirty).toBe(true);
    expect(snap.sync.lastError).toContain('Netzwerk weg');
    expect(f.cloud.remoteRev).toBe('r1');
    expect(Object.values(decodeState(f.cloud.remoteBytes).entries)).toHaveLength(0);
  });

  it('pull bewahrt ungepushte eigene Änderungen (Konflikt), force übernimmt', async () => {
    const cloud = new FakeCloud('r9', FakeDb.serialize('remote', { re: { title: 'Remote Entry' } }));
    const f = makeFixture({ cloud });
    await seedCache(f.local, 's1', { e1: { title: 'Lokal' } }, 'r1');
    await f.vault.unlock(MASTER);
    f.cloud.failNext = 'network';
    await f.vault.createEntry({ title: 'Nur lokal' }); // Push scheitert → dirty

    const result = await f.vault.pull();
    expect(result).toBe('local-changes');
    expect((await f.vault.snapshot()).sync.conflict).not.toBeNull();

    const forced = await f.vault.pull(true);
    expect(forced).toBe('synced');
    const titles = (await f.vault.list()).map((e) => e.fields.title);
    expect(titles).toContain('Remote Entry');
    expect(titles).not.toContain('Nur lokal');
  });

  it('fremder Stand ohne eigene Änderungen ist kein Konflikt, sondern der neue Stand', async () => {
    const cloud = new FakeCloud('r9', FakeDb.serialize('remote', { re: { title: 'Remote Entry' } }));
    const f = makeFixture({ cloud });
    await seedCache(f.local, 's1', { e1: { title: 'Lokal' } }, 'r1');
    await f.vault.unlock(MASTER);

    expect(await f.vault.pull()).toBe('synced');
    let snap = await f.vault.snapshot();
    expect(snap.sync.conflict).toBeNull();
    expect(snap.sync.dirty).toBe(false);
    expect((await f.vault.list()).map((e) => e.fields.title)).toEqual(['Remote Entry']);

    // Inhalt identisch, nur die rev hat sich bewegt → bleibt „synced“.
    f.cloud.remoteRev = 'r10';
    expect(await f.vault.pull()).toBe('synced');
    snap = await f.vault.snapshot();
    expect(snap.sync.rev).toBe('r10');
  });

  it('pollRemote lädt nur bei geänderter Remote-rev', async () => {
    const cloud = new FakeCloud('r9', FakeDb.serialize('remote', { re: { title: 'Remote Entry' } }));
    const f = makeFixture({ cloud });
    await seedCache(f.local, 's1', { e1: { title: 'Lokal' } }, 'r9');
    await f.vault.unlock(MASTER);

    expect(await f.vault.pollRemote()).toBe('unchanged');
    expect((await f.vault.list()).map((e) => e.fields.title)).toEqual(['Lokal']);
    // Ein Poll mit unveränderter rev bestätigt den Stand → Zeitstempel wandert.
    f.setTime(5_000);
    expect(await f.vault.pollRemote()).toBe('unchanged');
    expect((await f.vault.snapshot()).sync.lastSyncAt).toBe(5_000);

    cloud.remoteRev = 'r11';
    cloud.remoteBytes = FakeDb.serialize('remote2', { re2: { title: 'Frisch' } });
    expect(await f.vault.pollRemote()).toBe('synced');
    expect((await f.vault.list()).map((e) => e.fields.title)).toEqual(['Frisch']);
    expect(await f.vault.pollRemote()).toBe('unchanged');
  });

  it('syncNow reicht liegengebliebene Änderungen nach und gleicht dann ab', async () => {
    const f = makeFixture();
    await seedCache(f.local, 's1', { e1: { title: 'Demo' } });
    await f.vault.unlock(MASTER);
    f.cloud.failNext = 'network';
    await f.vault.createEntry({ title: 'Nur lokal' });
    expect((await f.vault.snapshot()).sync.dirty).toBe(true);

    expect(await f.vault.syncNow()).toBe('synced');
    const snap = await f.vault.snapshot();
    expect(snap.sync.dirty).toBe(false);
    expect(Object.values(decodeState(f.cloud.remoteBytes).entries).some((e) => e.title === 'Nur lokal')).toBe(true);
  });

  it('unlesbarer Remote-Stand verdrängt den lokalen nicht (Inhalt zuerst, rev zuletzt)', async () => {
    const cloud = new FakeCloud('r9', new TextEncoder().encode('kein-json'));
    const f = makeFixture({ cloud });
    await seedCache(f.local, 's1', { e1: { title: 'Lokal' } }, 'r1');
    await f.vault.unlock(MASTER);

    expect(await f.vault.pull()).toBe('cached');
    expect(f.vault.unlocked).toBe(false);
    expect((await f.vault.snapshot()).sync.lastError).toMatch(/Zugangsdaten/);

    // Cache + rev bleiben der letzte gültige Stand: kein halb übernommener
    // Remote-Stand, der beim nächsten Push still den Remote überschreiben würde.
    expect(await f.local.get(K.rev)).toBe('r1');
    const cached = decodeState(decodeBase64((await f.local.get(K.cache)) as string));
    expect(Object.values(cached.entries).map((e) => e.title)).toEqual(['Lokal']);
  });

  it('Dateiwechsel setzt rev/dirty zurück und der nächste Abgleich übernimmt die neue Datei', async () => {
    const cloud = new FakeCloud('r9', FakeDb.serialize('remote', { re: { title: 'Andere Datei' } }));
    const f = makeFixture({ cloud });
    await seedCache(f.local, 's1', { e1: { title: 'Alt' } }, 'r1');
    await f.vault.unlock(MASTER);
    f.cloud.failNext = 'network';
    await f.vault.createEntry({ title: 'Nur lokal' }); // dirty=true, Push scheitert
    expect((await f.vault.snapshot()).sync.dirty).toBe(true);

    await f.vault.setSettings({ remotePath: '/kdbx/andere.kdbx' });
    let snap = await f.vault.snapshot();
    expect(snap.sync.rev).toBe('');
    expect(snap.sync.dirty).toBe(false);
    expect(await f.local.get(K.rev)).toBeUndefined();
    expect(await f.local.get(K.dirty)).toBe(false);
    // Der Ciphertext-Cache gehört zur alten Datei — sonst würde unlock()
    // still weiter die alte Datei verwenden (InvalidKey mit richtigem Passwort).
    expect(await f.local.get(K.cache)).toBeUndefined();

    // Der nächste Abgleich holt die gewählte Datei — nichts wird gepusht.
    expect(await f.vault.syncNow()).toBe('synced');
    snap = await f.vault.snapshot();
    expect(snap.sync.rev).toBe('r9');
    expect((await f.vault.list()).map((e) => e.fields.title)).toEqual(['Andere Datei']);
  });

  it('ohne Token ist der Sync getrennt und push wirft', async () => {
    const f = makeFixture();
    await f.vault.disconnect();
    await seedCache(f.local, 's1', { e1: { title: 'Demo' } });
    await f.vault.unlock(MASTER);
    expect((await f.vault.snapshot()).sync.connected).toBe(false);
    await expect(f.vault.push()).rejects.toThrow(/verbunden/i);
  });

  it('abgelaufener Access-Token wird passiv erneuert — ohne Nutzerklick (ADR-007)', async () => {
    const cloud = new FakeCloud('r1', FakeDb.serialize('s1', { e1: { title: 'Demo' } }));
    const f = makeFixture({ cloud });
    await f.session.set(K.tokenExp, 0); // Token gilt als abgelaufen
    let renewals = 0;
    let getToken: (() => Promise<string>) | undefined;
    const vault = new Vault({
      ...f.deps,
      cloudFactory: (opts) => {
        getToken = opts.getToken;
        return cloud;
      },
      now: () => 5_000,
      reauthorize: async () => {
        renewals += 1;
        return { accessToken: 'at-new', expiresInSeconds: 14_400 };
      },
    });
    await seedCache(f.local, 's1', { e1: { title: 'Demo' } });
    await vault.unlock(MASTER);
    await vault.syncInfo(); // baut die Cloud-Instanz → Callbacks stehen

    // Abgelaufen → EINE passive Re-Autorisierung, danach ist der neue Token gültig.
    expect(await getToken!()).toBe('at-new');
    expect(await getToken!()).toBe('at-new');
    expect(renewals).toBe(1);
    expect(await f.session.get(K.token)).toBe('at-new');
    // Kein refresh_token, kein Token auf der Platte: nur die Session kennt ihn.
    expect(await f.local.get(K.token)).toBeUndefined();
  });
});

describe('Vault — Auto-Lock (ADR-004)', () => {
  it('sperrt nach Ablauf des Fensters, davor nicht (mit Rescheduling)', async () => {
    const f = makeFixture();
    await seedCache(f.local, 's1', { e1: { title: 'Demo' } });
    f.setTime(1_000);
    await f.vault.unlock(MASTER);
    await f.vault.setSettings({ restartIn: 15 }); // Minuten-Option aktiviert den Alarm
    expect(f.alarms.created.at(-1)).toEqual({ name: AUTO_LOCK_ALARM, delaySeconds: 15 * 60 });
    expect(f.local.dump().has(K.creds)).toBe(false); // Wechsel weg von „never“ räumt den Spiegel

    f.setTime(1_000 + 14 * 60_000);
    expect(await f.vault.checkAutoLock()).toBe(false);
    expect(f.vault.unlocked).toBe(true);

    f.setTime(1_000 + 15 * 60_000);
    expect(await f.vault.checkAutoLock()).toBe(true);
    expect(f.vault.unlocked).toBe(false);
    expect(await f.session.get(K.creds)).toBeUndefined();
  });

  it('„every-launch“/„never“ = kein Inaktivitäts-Lock; touch schiebt das Fenster hinaus', async () => {
    const f = makeFixture();
    await seedCache(f.local, 's1', { e1: { title: 'Demo' } });
    await f.vault.unlock(MASTER);
    await f.vault.setSettings({ restartIn: 'every-launch' });
    expect(f.alarms.cleared).toContain(AUTO_LOCK_ALARM);

    f.setTime(1_000 + 60 * 60_000); // 1 Stunde später
    expect(await f.vault.checkAutoLock()).toBe(false);
    expect(f.vault.unlocked).toBe(true);
  });
});

describe('Vault — „restart in: never“ (ADR-004-Amendment)', () => {
  it('Browser-Neustart: Tresor öffnet sich aus dem Platten-Spiegel selbst', async () => {
    const f = makeFixture();
    await seedCache(f.local, 's1', { e1: { title: 'Demo' } });
    await f.vault.unlock(MASTER);
    await f.vault.createEntry({ title: 'Neu nach Restart' }); // Cache = aktueller Stand

    // „Browser-Neustart“: storage.session ist leer, storage.local bleibt (Cache + Spiegel).
    const revived = new Vault({ ...f.deps, session: memKV() });
    expect((await revived.snapshot()).unlocked).toBe(true);
    expect((await revived.list()).map((e) => e.fields.title)).toContain('Neu nach Restart');
  });

  it('manuelles Sperren entfernt auch den Spiegel — danach wirklich zu', async () => {
    const f = makeFixture();
    await seedCache(f.local, 's1', { e1: { title: 'Demo' } });
    await f.vault.unlock(MASTER);
    expect(f.local.dump().has(K.creds)).toBe(true);

    await f.vault.lock();
    expect(f.session.dump().has(K.creds)).toBe(false);
    expect(f.local.dump().has(K.creds)).toBe(false);
    expect((await new Vault({ ...f.deps, session: memKV() }).snapshot()).unlocked).toBe(false);
  });

  it('toter Spiegel (Passwort gewechselt) → gesperrt, Spiegel entsorgt', async () => {
    const f = makeFixture();
    await seedCache(f.local, 's1', { e1: { title: 'Demo' } });
    await f.vault.unlock(MASTER);
    // Simuliert: Passwort wurde woanders geändert, der Spiegel ist alt.
    await f.local.set(K.creds, { password: 'falsch' });

    const revived = new Vault({ ...f.deps, session: memKV() });
    expect((await revived.snapshot()).unlocked).toBe(false);
    expect(f.local.dump().has(K.creds)).toBe(false);
  });

  it('Wechsel zu „never“ schreibt den Spiegel nach (offener Tresor)', async () => {
    const f = makeFixture();
    await seedCache(f.local, 's1', { e1: { title: 'Demo' } });
    await f.vault.setSettings({ restartIn: 'every-launch' });
    await f.vault.unlock(MASTER);
    expect(f.local.dump().has(K.creds)).toBe(false);

    await f.vault.setSettings({ restartIn: 'never' });
    expect(((await f.local.get(K.creds)) as { password?: string }).password).toBe(MASTER);
    expect(f.vault.unlocked).toBe(true); // am offenen Tresor ändert sich nichts
  });
});

describe('Vault — Felder & CRUD', () => {
  it('readField: username/password/totp/custom', async () => {
    const f = makeFixture();
    await seedCache(f.local, 's1', {
      e1: {
        title: 'Demo',
        username: 'jannis',
        password: 'hunter2',
        customFields: { 'API Key': { value: 'sk-123', secret: true } },
        totp: { secret: 'GEZDGNBVGY3TQOJQ', digits: 6, period: 30, algorithm: 'SHA1' },
      },
    });
    await f.vault.unlock(MASTER);

    expect(await f.vault.readField('e1', 'username')).toBe('jannis');
    expect(await f.vault.readField('e1', 'password')).toBe('hunter2');
    expect(await f.vault.readField('e1', 'totp')).toBe('654321');
    expect(await f.vault.readField('e1', 'custom:API Key')).toBe('sk-123');
    await expect(f.vault.readField('e1', 'custom:fehlend')).rejects.toThrow(/Custom-Feld/);
    await expect(f.vault.readField('nope', 'password')).rejects.toThrow(/nicht gefunden/);
  });

  it('remove entfernt den Eintrag (und pusht)', async () => {
    const f = makeFixture();
    await seedCache(f.local, 's1', { e1: { title: 'Demo' }, e2: { title: 'Zwei' } });
    await f.vault.unlock(MASTER);
    await f.vault.removeEntry('e1');
    const titles = (await f.vault.list()).map((e) => e.fields.title);
    expect(titles).toEqual(['Zwei']);
    expect(Object.values(decodeState(f.cloud.remoteBytes).entries).map((e) => e.title)).toEqual(['Zwei']);
  });

  it('updateEntry mit clearTotp löscht das TOTP-Feld', async () => {
    const f = makeFixture();
    await seedCache(f.local, 's1', {
      e1: { title: 'Demo', totp: { secret: 'GEZDGNBVGY3TQOJQ', digits: 6, period: 30, algorithm: 'SHA1' } },
    });
    await f.vault.unlock(MASTER);
    expect(await f.vault.totpNow('e1')).not.toBeNull();
    await f.vault.updateEntry('e1', { title: 'Demo' }, true);
    expect(await f.vault.totpNow('e1')).toBeNull();
  });
});

describe('Vault — Keyfile (Tusk-Modell: lokal importiert, nie übertragen)', () => {
  const KEY_BYTES = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 1) % 256);

  it('importiertes Keyfile liegt in storage.local (nicht in der Session) und öffnet den Tresor', async () => {
    const f = makeFixture({ keyfile: KEY_BYTES });
    await seedCache(f.local, 's1', {});
    await f.vault.importKeyfile('export.key', encodeBase64(KEY_BYTES));

    expect((await f.vault.snapshot()).keyfile).toEqual({ name: 'export.key' });
    expect(f.session.dump().has('kdbx.keyfile')).toBe(false);

    await f.vault.unlock(MASTER);
    expect(f.vault.unlocked).toBe(true);
    // Keyfile kommt nie aus der Cloud — auch nicht „einmal".
    expect(f.cloud.downloads).toEqual([]);
  });

  it('übersteht Lock und Neustart: neue Vault-Instanz entsperrt mit der lokalen Kopie', async () => {
    const f = makeFixture({ keyfile: KEY_BYTES });
    await seedCache(f.local, 's1', {});
    await f.vault.importKeyfile('export.key', encodeBase64(KEY_BYTES));
    await f.vault.unlock(MASTER);
    await f.vault.lock();

    const revived = new Vault({ ...f.deps });
    await revived.unlock(MASTER);
    expect(revived.unlocked).toBe(true);
    expect((await revived.snapshot()).keyfile).toEqual({ name: 'export.key' });
  });

  it('ohne importiertes Keyfile bleibt eine Keyfile-DB zu', async () => {
    const f = makeFixture({ keyfile: KEY_BYTES });
    await seedCache(f.local, 's1', {});
    await expect(f.vault.unlock(MASTER)).rejects.toThrow(/Entsperren fehlgeschlagen/);
    expect(f.vault.unlocked).toBe(false);
  });

  it('clearKeyfile entfernt die lokale Kopie', async () => {
    const f = makeFixture();
    await f.vault.importKeyfile('export.key', encodeBase64(KEY_BYTES));
    await f.vault.clearKeyfile();
    expect((await f.vault.snapshot()).keyfile).toBeNull();
    expect(f.local.dump().has('kdbx.keyfile')).toBe(false);
  });

  it('angehängtes Keyfile (NMH-Prefill) wird bei passwort-only-Tresor ignoriert (Retry ohne Keyfile)', async () => {
    const f = makeFixture(); // passwort-only-Tresor
    await seedCache(f.local, 's1', {});
    // Popup hängt das NMH-Prefill-Keyfile an (ADR-010) — mit korrektem
    // Passwort darf das den Unlock NICHT blockieren.
    await f.vault.unlock(MASTER, encodeBase64(KEY_BYTES));
    expect(f.vault.unlocked).toBe(true);
  });

  it('Pull übernimmt den Remote-Stand mit dem Prefill-Keyfile der Session (keine InvalidKey-Sperre)', async () => {
    const f = makeFixture({ keyfile: KEY_BYTES });
    await seedCache(f.local, 's1', { e1: { title: 'Lokal' } });
    // NMH-Prefill (ADR-010): Keyfile nur beim Unlock übergeben, nichts importiert.
    await f.vault.unlock(MASTER, encodeBase64(KEY_BYTES));
    f.cloud.remoteRev = 'r2';
    f.cloud.remoteBytes = FakeDb.serialize('remote', { re: { title: 'Remote Entry' } });

    // adoptRemote öffnet ohne neuen unlock() — ohne das Keyfile der Session
    // wäre das InvalidKey gewesen und hätte den Tresor gesperrt.
    expect(await f.vault.pull()).toBe('synced');
    expect((await f.vault.snapshot()).unlocked).toBe(true);
    expect((await f.vault.list()).map((e) => e.fields.title)).toEqual(['Remote Entry']);
  });

  it('Service-Worker-Neustart: Prefill-Keyfile der Session öffnet den Tresor wieder', async () => {
    const f = makeFixture({ keyfile: KEY_BYTES });
    await seedCache(f.local, 's1', { e1: { title: 'Demo' } });
    await f.vault.unlock(MASTER, encodeBase64(KEY_BYTES));

    // „Neustart“: gleiche Stores, frische Vault-Instanz. Ohne importiertes
    // Keyfile darf der Restore nicht an InvalidKey scheitern und sperren.
    const revived = new Vault({ ...f.deps });
    expect((await revived.snapshot()).unlocked).toBe(true);
    expect((await revived.list()).map((e) => e.fields.title)).toEqual(['Demo']);
  });

  it('„never“: Prefill-Keyfile bleibt in der Session — der Platten-Spiegel trägt nur das Passwort', async () => {
    const f = makeFixture({ keyfile: KEY_BYTES });
    await seedCache(f.local, 's1', {});
    await f.vault.unlock(MASTER, encodeBase64(KEY_BYTES));

    const creds = (await f.session.get(K.creds)) as { keyfile?: { b64: string } };
    expect(creds.keyfile?.b64).toBe(encodeBase64(KEY_BYTES));
    // ADR-004: das Keyfile kommt pro Unlock aus dem NMH-Prefill — keine Kopie
    // im Browser-Profil, der Spiegel trägt weiterhin nur das Passwort.
    expect(await f.local.get(K.creds)).toEqual({ password: MASTER });
  });

  it('Wechsel zu „never“ schreibt den Spiegel ohne das Prefill-Keyfile', async () => {
    const f = makeFixture({ keyfile: KEY_BYTES });
    await seedCache(f.local, 's1', {});
    await f.vault.setSettings({ restartIn: 'every-launch' });
    await f.vault.unlock(MASTER, encodeBase64(KEY_BYTES));

    await f.vault.setSettings({ restartIn: 'never' });

    expect(await f.local.get(K.creds)).toEqual({ password: MASTER });
  });
});
