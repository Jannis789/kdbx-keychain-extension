/**
 * VaultService — das Herz der Extension.
 *
 * Stay-open (ADR-004): Master-Passwort/Keyfile + KDBX-Ciphertext liegen
 * ausschließlich in storage.session (RAM, stirbt mit dem Browser). Der
 * Service-Worker kann jederzeit sterben — beim nächsten Zugriff wird aus
 * der Session rekonstruiert (deshalb „stay open“ über SW-Neustarts).
 * Auf Disk (storage.local) liegt NUR der verschlüsselte KDBX-Cache, nie
 * ein Schlüssel.
 *
 * Sync (ADR-005): nach jeder Mutation sofortiger rev-basierter Push; ein
 * fremder Stand ohne eigene Änderungen ist die neuere Version (kein Konflikt).
 * Konflikt-Zustand (lokal + remote bytes) nur bei ungepushten Änderungen, nie
 * stilles Überschreiben; Auflösung per explizitem Dialog (Popup).
 *
 * Diese Klasse ist bewusst browser-frei: Browser-APIs kommen als Ports
 * (KVStore, AlarmScheduler, CloudFactory) herein und sind in Tests fakebar.
 */
import type {
  CloudPort,
  DatabasePort,
  EntryFields,
  EntryPatch,
  KeychainEntry,
  RemoteFile,
  UnlockOptions,
  UnlockedDatabase,
} from '@kdbx-keychain/core';
import { decodeBase64, encodeBase64 } from '../../shared/base64';
import type {
  CopyableField,
  KeyfileInfo,
  Snapshot,
  SyncInfo,
  SyncResult,
  TotpInfo,
} from '../../shared/messages';
import type { AlarmScheduler, CloudFactory, KVStore } from './ports';
import { DEFAULT_SETTINGS, mergeSettings, type Settings } from '@kdbx-keychain/core';

export interface VaultDeps {
  session: KVStore;
  local: KVStore;
  alarms: AlarmScheduler;
  port: DatabasePort;
  cloudFactory: CloudFactory;
  /** ADR-012: Dropbox-Credentials-Cache muss vor erster Factory-Nutzung geladen sein. */
  ready?: Promise<void>;
  /** ADR-012: Host-Defaults aus Managed — erst NACH `ready` auswerten! */
  seed?: () => { refreshToken: string; remotePath: string };
  now?(): number;
}

interface StoredCreds {
  password?: string;
  keyFileBase64?: string;
}

/**
 * Keyfile-Ablage — **nur** storage.session (ADR-004). `source` ist die Herkunft:
 * `local` = in den Options gewählte Datei, `dropbox` = einmalig geholter
 * Remote-Pfad (One-Shot, kein Sync).
 */
interface StoredKeyfile {
  b64: string;
  name: string;
  source: 'local' | 'dropbox';
}

interface ConflictState {
  localBytes: Uint8Array;
  remoteBytes: Uint8Array;
  remoteRev: string;
}

export const AUTO_LOCK_ALARM = 'kdbx-auto-lock';

const KEY = {
  creds: 'kdbx.creds',
  bytes: 'kdbx.bytes',
  activity: 'kdbx.activity',
  cache: 'kdbx.cache',
  rev: 'kdbx.rev',
  lastSync: 'kdbx.lastSyncAt',
  settings: 'kdbx.settings',
  token: 'kdbx.refreshToken',
  dirty: 'kdbx.dirty',
  keyfile: 'kdbx.keyfile',
} as const;

/** Dateiname aus einem Dropbox-Pfad (Anzeige im Popup/Options). */
function fileNameOf(path: string): string {
  return path.split('/').pop() || path;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Nur gesetzte Felder weitergeben (exactOptionalPropertyTypes): Passwort, Keyfile oder beides. */
function toUnlockOptions(password?: string, keyfile?: StoredKeyfile): UnlockOptions {
  return {
    ...(password ? { password } : {}),
    ...(keyfile ? { keyFileBytes: decodeBase64(keyfile.b64) } : {}),
  };
}

export class Vault {
  private db: UnlockedDatabase | null = null;
  private settings: Settings = DEFAULT_SETTINGS;
  private rev = '';
  private refreshToken = '';
  /**
   * Letzte Bestätigung, dass der lokale Stand der Remote-Stand ist. Ein Poll
   * mit unveränderter rev zählt mit — aber nur im RAM, damit das 5s-Polling
   * nicht alle 5 Sekunden auf die Platte schreibt.
   */
  private lastSyncAt: number | null = null;
  private lastError: string | null = null;
  /** Lokaler Stand ≠ letzter von Dropbox bestätigter Stand (persistiert). */
  private dirty = false;
  private conflict: ConflictState | null = null;
  private cloudInstance: CloudPort | null = null;
  private initPromise: Promise<void> | null = null;

  constructor(private readonly deps: VaultDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  // ---------- Lifecycle ----------

  async init(): Promise<void> {
    if (!this.initPromise) this.initPromise = this.doInit();
    await this.initPromise;
  }

  private async doInit(): Promise<void> {
    await this.deps.ready;
    // Host-Seed (ADR-012): Managed-Defaults ersetzen die alte Build-Injection —
    // remotePath als Settings-Default, Token nur beim Erst-Import.
    const seed = this.deps.seed?.() ?? { refreshToken: '', remotePath: '' };
    const defaults: Settings = seed.remotePath
      ? { ...DEFAULT_SETTINGS, remotePath: seed.remotePath }
      : DEFAULT_SETTINGS;
    this.settings = mergeSettings(
      defaults,
      (await this.deps.local.get(KEY.settings)) as Partial<Settings> | undefined ?? {},
    );
    this.rev = ((await this.deps.local.get(KEY.rev)) as string | undefined) ?? '';
    this.refreshToken = ((await this.deps.local.get(KEY.token)) as string | undefined) ?? '';
    // Host-Seed (ADR-012): Refresh-Token aus Managed — nur Erst-Import.
    if (!this.refreshToken && seed.refreshToken) {
      this.refreshToken = seed.refreshToken;
      await this.deps.local.set(KEY.token, this.refreshToken);
    }
    this.lastSyncAt =
      ((await this.deps.local.get(KEY.lastSync)) as number | null | undefined) ?? null;
    this.dirty = (await this.deps.local.get(KEY.dirty)) === true;
    // Stay-open (ADR-004): SW-Neustart → aus storage.session rekonstruieren.
    const creds = (await this.deps.session.get(KEY.creds)) as StoredCreds | undefined;
    const keyfile = (await this.deps.session.get(KEY.keyfile)) as StoredKeyfile | undefined;
    const bytes = (await this.deps.session.get(KEY.bytes)) as string | undefined;
    if (creds && bytes) {
      try {
        this.db = await this.deps.port.open(
          decodeBase64(bytes),
          toUnlockOptions(creds.password, keyfile),
        );
      } catch {
        await this.clearSession(); // Session passt nicht mehr → sauber sperren
      }
    }
  }

  get unlocked(): boolean {
    return this.db !== null;
  }

  private async ensure(): Promise<UnlockedDatabase> {
    await this.init();
    if (!this.db) throw new Error('Tresor ist gesperrt');
    return this.db;
  }

  private async clearSession(): Promise<void> {
    await this.deps.session.remove(KEY.creds);
    await this.deps.session.remove(KEY.bytes);
    await this.deps.session.remove(KEY.activity);
    await this.deps.session.remove(KEY.keyfile);
  }

  // ---------- Snapshot ----------

  async snapshot(): Promise<Snapshot> {
    await this.init();
    return {
      unlocked: this.db !== null,
      settings: this.settings,
      sync: await this.syncInfo(),
      keyfile: await this.keyfileInfo(),
    };
  }

  /**
   * Was Popup/Options anzeigen: `dropbox` heißt „Pfad ist konfiguriert, die
   * Bytes kommen erst beim Entsperren", `local` heißt „in dieser Sitzung
   * gewählt". Auf der Platte liegt in beiden Fällen nichts.
   */
  async keyfileInfo(): Promise<KeyfileInfo | null> {
    await this.init();
    const stored = (await this.deps.session.get(KEY.keyfile)) as StoredKeyfile | undefined;
    if (stored) return { name: stored.name, source: stored.source };
    return this.settings.keyfilePath
      ? { name: fileNameOf(this.settings.keyfilePath), source: 'dropbox' }
      : null;
  }

  async syncInfo(): Promise<SyncInfo> {
    return {
      connected: this.refreshToken !== '' && this.cloud() !== null,
      rev: this.rev,
      dirty: this.db !== null && this.dirty,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
      conflict: this.conflict ? { remoteRev: this.conflict.remoteRev } : null,
    };
  }

  // ---------- Unlock / Lock / Auto-Lock ----------

  async unlock(password: string, keyFileBase64?: string): Promise<void> {
    await this.init();
    let b64 =
      ((await this.deps.session.get(KEY.bytes)) as string | undefined) ??
      ((await this.deps.local.get(KEY.cache)) as string | undefined);
    if (typeof b64 !== 'string') {
      const cloud = this.cloud();
      if (!cloud) {
        throw new Error('Keine Datenbank hinterlegt — bitte zuerst in den Einstellungen mit Dropbox verbinden.');
      }
      const latest = await cloud.fetchLatest(this.settings.remotePath);
      b64 = encodeBase64(latest.bytes);
      // Inhalt zuerst, rev zuletzt (Abbruch dazwischen = kein Halbzustand).
      await this.deps.local.set(KEY.cache, b64);
      await this.deps.local.set(KEY.rev, latest.rev);
      this.rev = latest.rev;
    }
    const stored: StoredCreds = {};
    if (password) stored.password = password;
    const keyfile = keyFileBase64
      ? ({ b64: keyFileBase64, name: 'manuell gewählt', source: 'local' } satisfies StoredKeyfile)
      : await this.resolveKeyfile();
    try {
      this.db = await this.deps.port.open(decodeBase64(b64), toUnlockOptions(password, keyfile ?? undefined));
    } catch (e) {
      throw new Error(`Entsperren fehlgeschlagen — Passwort/Keyfile falsch? (${errText(e)})`);
    }
    await this.deps.session.set(KEY.creds, stored);
    if (keyfile) await this.deps.session.set(KEY.keyfile, keyfile);
    await this.deps.session.set(KEY.bytes, b64);
    await this.deps.session.set(KEY.activity, this.now());
    await this.scheduleAutoLock();
  }

  /**
   * Keyfile für den Unlock besorgen: erst die Session (in den Options gewählt
   * oder früher geholt), dann genau **einmal** von Dropbox. Kein rev, kein
   * Push, keine Konflikte — das ist der Unterschied zum KDBX-Sync (ADR-005).
   */
  private async resolveKeyfile(): Promise<StoredKeyfile | null> {
    const cached = (await this.deps.session.get(KEY.keyfile)) as StoredKeyfile | undefined;
    if (cached) return cached;
    const path = this.settings.keyfilePath;
    if (!path) return null;
    const cloud = this.cloud();
    if (!cloud) {
      throw new Error(
        'Keyfile liegt auf Dropbox, aber keine Verbindung — bitte in den Einstellungen verbinden.',
      );
    }
    const latest = await cloud.fetchLatest(path);
    const keyfile: StoredKeyfile = {
      b64: encodeBase64(latest.bytes),
      name: fileNameOf(path),
      source: 'dropbox',
    };
    await this.deps.session.set(KEY.keyfile, keyfile);
    return keyfile;
  }

  /** Options: lokale `.key`-Datei — One-Shot, liegt ausschließlich in der Session. */
  async setLocalKeyfile(name: string, b64: string): Promise<void> {
    await this.init();
    await this.deps.session.set(KEY.keyfile, { b64, name, source: 'local' } satisfies StoredKeyfile);
    if (this.settings.keyfilePath) await this.setSettings({ keyfilePath: '' });
  }

  async clearKeyfile(): Promise<void> {
    await this.init();
    await this.deps.session.remove(KEY.keyfile);
  }

  async lock(): Promise<void> {
    this.db = null;
    this.conflict = null;
    await this.clearSession();
    await this.deps.alarms.clear(AUTO_LOCK_ALARM);
  }

  async touch(): Promise<void> {
    if (!this.db) return;
    await this.deps.session.set(KEY.activity, this.now());
    await this.scheduleAutoLock();
  }

  private async scheduleAutoLock(): Promise<void> {
    if (this.settings.autoLockMinutes > 0) {
      await this.deps.alarms.create(AUTO_LOCK_ALARM, this.settings.autoLockMinutes * 60);
    } else {
      await this.deps.alarms.clear(AUTO_LOCK_ALARM);
    }
  }

  /** Alarm-Handler. true = wurde gesperrt. */
  async checkAutoLock(): Promise<boolean> {
    await this.init();
    if (!this.db) return false;
    const windowMs = this.settings.autoLockMinutes * 60_000;
    if (windowMs <= 0) return false;
    const activity = await this.deps.session.get(KEY.activity);
    const elapsed = this.now() - (typeof activity === 'number' ? activity : this.now());
    if (elapsed >= windowMs) {
      await this.lock();
      return true;
    }
    await this.deps.alarms.create(AUTO_LOCK_ALARM, Math.max(1, Math.ceil((windowMs - elapsed) / 1000)));
    return false;
  }

  // ---------- Lesen ----------

  async list(query?: string): Promise<KeychainEntry[]> {
    const db = await this.ensure();
    const q = query?.trim();
    return q ? db.search(q) : db.list();
  }

  async getEntry(id: string): Promise<KeychainEntry> {
    const db = await this.ensure();
    const hit = db.list().find((e) => e.id === id);
    if (!hit) throw new Error(`Eintrag nicht gefunden: ${id}`);
    return hit;
  }

  async matchUrl(url: string): Promise<KeychainEntry[]> {
    const db = await this.ensure();
    return db.matchUrl(url);
  }

  async totpNow(id: string): Promise<TotpInfo | null> {
    const db = await this.ensure();
    return db.totpNow(id);
  }

  async readField(id: string, field: CopyableField): Promise<string> {
    const db = await this.ensure();
    if (field === 'totp') {
      const t = await db.totpNow(id);
      if (!t) throw new Error('Eintrag hat kein gültiges TOTP');
      return t.code;
    }
    const entry = await this.getEntry(id);
    if (field === 'username') return entry.fields.username ?? '';
    if (field === 'password') return entry.fields.password ?? '';
    if (field.startsWith('custom:')) {
      const key = field.slice('custom:'.length);
      const cf = entry.fields.customFields?.[key];
      if (!cf) throw new Error(`Custom-Feld nicht gefunden: ${key}`);
      return cf.value;
    }
    throw new Error(`Unbekanntes Feld: ${field}`);
  }

  // ---------- Mutationen (mit Sofort-Sync) ----------

  async createEntry(fields: EntryFields): Promise<KeychainEntry> {
    const db = await this.ensure();
    const entry = db.create(fields);
    await this.afterMutation();
    return entry;
  }

  async updateEntry(
    id: string,
    patch: Partial<EntryFields>,
    clearTotp = false,
  ): Promise<KeychainEntry> {
    const db = await this.ensure();
    // `totp: undefined` ist das Kern-Signal fürs Löschen (EntryPatch, s. core).
    const effective: EntryPatch = clearTotp ? { ...patch, totp: undefined } : patch;
    const entry = db.update(id, effective);
    await this.afterMutation();
    return entry;
  }

  async removeEntry(id: string): Promise<void> {
    const db = await this.ensure();
    db.remove(id);
    await this.afterMutation();
  }

  /** Serialisieren → Session + lokalen (verschlüsselten!) Cache → Push best-effort. */
  private async afterMutation(): Promise<void> {
    const db = this.db;
    if (!db) throw new Error('Tresor ist gesperrt');
    const bytes = await db.serialize();
    const b64 = encodeBase64(bytes);
    await this.deps.session.set(KEY.bytes, b64);
    await this.deps.session.set(KEY.activity, this.now());
    await this.deps.local.set(KEY.cache, b64);
    this.dirty = true;
    await this.deps.local.set(KEY.dirty, true);
    try {
      await this.push(bytes);
    } catch (e) {
      this.lastError = errText(e); // Mutation bleibt lokal gültig (dirty)
    }
  }

  // ---------- Sync (ADR-005) ----------

  private async noteSync(): Promise<void> {
    this.lastSyncAt = this.now();
    this.lastError = null;
    this.dirty = false;
    await this.deps.local.set(KEY.lastSync, this.lastSyncAt);
    await this.deps.local.set(KEY.dirty, false);
  }

  private setConflict(localBytes: Uint8Array, remoteBytes: Uint8Array, remoteRev: string): void {
    this.conflict = { localBytes, remoteBytes, remoteRev };
  }

  /** Aktueller lokaler Stand: offene DB serialisiert, sonst der Disk-Cache. */
  private async currentBytes(): Promise<Uint8Array | null> {
    if (this.db) return this.db.serialize();
    const b64 = (await this.deps.local.get(KEY.cache)) as string | undefined;
    return typeof b64 === 'string' ? decodeBase64(b64) : null;
  }

  /**
   * Lokalen Spiegel des Remote-Stands schreiben. Reihenfolge ist Absicht:
   * **Inhalt zuerst, rev zuletzt.** Bricht die Verbindung dazwischen ab, steht
   * die rev noch auf dem alten Stand — der nächste Push läuft dann in einen
   * sichtbaren Konflikt, statt den Remote-Stand still mit veraltetem Inhalt zu
   * überschreiben. Umgekehrt (rev früh) wäre der Abbruch ein Datenverlust.
   */
  private async storeRemoteMirror(bytes: Uint8Array, rev: string): Promise<void> {
    await this.deps.local.set(KEY.cache, encodeBase64(bytes));
    await this.deps.local.set(KEY.rev, rev);
    this.rev = rev;
  }

  /**
   * Remote-Stand übernehmen: erst öffnen, dann ersetzen. Was sich nicht öffnen
   * lässt (Abbruch, fremdes Master-Passwort), verdrängt den lokalen Stand
   * nicht — der Aufrufer sperrt und meldet, gespeichert bleibt der letzte
   * gültige Stand. Ohne Session-Creds bleibt der Tresor gesperrt; dann wird
   * nur der Ciphertext aktualisiert.
   */
  private async adoptRemote(bytes: Uint8Array, rev: string): Promise<void> {
    const stored = (await this.deps.session.get(KEY.creds)) as StoredCreds | undefined;
    const keyfile = (await this.deps.session.get(KEY.keyfile)) as StoredKeyfile | undefined;
    const db = stored
      ? await this.deps.port.open(bytes, toUnlockOptions(stored.password, keyfile))
      : null;
    await this.storeRemoteMirror(bytes, rev);
    if (!db) return;
    this.db = db;
    await this.deps.session.set(KEY.bytes, encodeBase64(bytes));
    await this.deps.session.set(KEY.activity, this.now());
  }

  private cloud(): CloudPort | null {
    if (!this.refreshToken) return null;
    if (!this.cloudInstance) {
      this.cloudInstance = this.deps.cloudFactory({
        refreshToken: this.refreshToken,
        onTokenRefreshed: (t) => {
          this.refreshToken = t;
          void this.deps.local.set(KEY.token, t);
        },
      });
    }
    return this.cloudInstance;
  }

  /** ADR-012: nach Credential-Änderung Cloud-Instanz verwerfen (neu gebaut). */
  invalidateCloud(): void {
    this.cloudInstance = null;
    this.lastError = null;
  }

  async pushBestEffort(): Promise<void> {
    try {
      await this.push();
    } catch (e) {
      this.lastError = errText(e);
    }
  }

  /**
   * Optimistischer Push: nur bei unveränderter rev. Wirft bei
   * Netzwerk-/Verbindungsproblemen; Konflikt wird als Zustand gesetzt.
   */
  async push(bytes?: Uint8Array): Promise<'pushed' | 'conflict'> {
    await this.init();
    const db = await this.ensure();
    const cloud = this.cloud();
    if (!cloud) throw new Error('Nicht mit Dropbox verbunden');
    const data = bytes ?? (await db.serialize());
    if (!this.rev) {
      // Unbekannte rev (z. B. erster Push): erst Remote-Stand holen. Die rev
      // wird nur übernommen, wenn der Inhalt identisch ist — sonst hielte der
      // nächste Push den fremden Stand für den eigenen.
      const latest = await cloud.fetchLatest(this.settings.remotePath);
      if (!bytesEqual(data, latest.bytes)) {
        this.setConflict(data, latest.bytes, latest.rev);
        return 'conflict';
      }
      this.rev = latest.rev;
      await this.deps.local.set(KEY.rev, latest.rev);
    }
    const result = await cloud.putIfUnchanged(this.settings.remotePath, data, this.rev);
    if (result.ok) {
      await this.storeRemoteMirror(data, result.newRev);
      await this.noteSync();
      return 'pushed';
    }
    if (result.reason === 'conflict') {
      const latest = await cloud.fetchLatest(this.settings.remotePath);
      this.setConflict(data, latest.bytes, result.currentRev || latest.rev);
      return 'conflict';
    }
    throw new Error(result.detail ?? 'Dropbox-Netzwerkfehler');
  }

  /**
   * Remote-Stand holen. Ein Konflikt entsteht nur, wenn eigene Änderungen noch
   * nicht auf Dropbox sind (`dirty`) — sonst ist ein fremder Stand schlicht die
   * neuere Version und wird übernommen. Genau deshalb gibt es keinen
   * „hochladen"-Knopf: Schreiben passiert sofort nach jeder Mutation, der
   * manuelle Weg ist ein Reload.
   */
  async pull(force = false): Promise<SyncResult> {
    await this.init();
    const cloud = this.cloud();
    if (!cloud) throw new Error('Nicht mit Dropbox verbunden');
    // Der Download ist der Abbruchpunkt: bis hierher ist lokal nichts angefasst.
    const latest = await cloud.fetchLatest(this.settings.remotePath);
    const local = force ? null : await this.currentBytes();
    if (local && bytesEqual(local, latest.bytes)) {
      // Inhalt ist schon der richtige — nur die rev nachziehen.
      await this.deps.local.set(KEY.rev, latest.rev);
      this.rev = latest.rev;
      await this.noteSync();
      return 'synced';
    }
    if (local && this.dirty) {
      // Beide Seiten geändert: nie still überschreiben und nie still verwerfen.
      // Die rev bleibt die eigene, sonst hielte der nächste Push den fremden
      // Stand für den eigenen.
      this.setConflict(local, latest.bytes, latest.rev);
      return 'local-changes';
    }
    try {
      await this.adoptRemote(latest.bytes, latest.rev);
    } catch (e) {
      // Remote hat anderes Master-Passwort → hart sperren, Klartext-Raten nie.
      await this.lock();
      this.lastError = `Remote-Datenbank passt nicht zu den gespeicherten Zugangsdaten (${errText(e)})`;
      return 'cached';
    }
    await this.noteSync();
    return this.db ? 'synced' : 'cached';
  }

  /**
   * Ein Sync-Knopf: liegengebliebene lokale Änderungen nachreichen, dann den
   * Remote-Stand holen.
   */
  async syncNow(): Promise<SyncResult> {
    await this.init();
    if (this.dirty && this.db && (await this.push()) === 'conflict') return 'local-changes';
    return this.pull();
  }

  /**
   * Poll fürs Popup: erst die rev holen, nur bei Abweichung laden. Der
   * Download bleibt also aus, solange niemand anders geschrieben hat.
   */
  async pollRemote(): Promise<SyncResult> {
    await this.init();
    const cloud = this.cloud();
    if (!cloud) return 'unchanged';
    const rev = await cloud.fetchRev(this.settings.remotePath);
    if (!rev) return 'unchanged'; // rev nicht lesbar → keine Bestätigung
    if (rev === this.rev) {
      this.lastSyncAt = this.now();
      return 'unchanged';
    }
    return this.pull();
  }

  async resolveConflict(mode: 'push' | 'pull'): Promise<void> {
    await this.init();
    const conflict = this.conflict;
    if (!conflict) throw new Error('Kein Konflikt vorhanden');
    const cloud = this.cloud();
    if (!cloud) throw new Error('Nicht mit Dropbox verbunden');
    if (mode === 'push') {
      const result = await cloud.putIfUnchanged(
        this.settings.remotePath,
        conflict.localBytes,
        conflict.remoteRev,
      );
      if (!result.ok) {
        if (result.reason === 'conflict') {
          const latest = await cloud.fetchLatest(this.settings.remotePath);
          this.setConflict(conflict.localBytes, latest.bytes, result.currentRev || latest.rev);
          throw new Error('Konflikt erneut aufgetreten — bitte erneut prüfen.');
        }
        throw new Error(result.detail ?? 'Dropbox-Netzwerkfehler');
      }
      // Hochgeladen: lokal ist der Stand jetzt der Remote-Stand (Inhalt zuerst).
      await this.storeRemoteMirror(conflict.localBytes, result.newRev);
    } else {
      await this.adoptRemote(conflict.remoteBytes, conflict.remoteRev);
    }
    this.conflict = null;
    await this.noteSync();
  }

  // ---------- Einstellungen / Dropbox-Verbindung ----------

  async setSettings(patch: Partial<Settings>): Promise<Settings> {
    await this.init();
    const next = mergeSettings(this.settings, patch);
    if (next.remotePath !== this.settings.remotePath) await this.resetSyncLink();
    // Anderer Keyfile-Pfad = anderer Schlüssel: das gecachte Keyfile ist
    // ungültig und wird beim nächsten Entsperren neu geholt (one shot).
    if (next.keyfilePath !== this.settings.keyfilePath) {
      await this.deps.session.remove(KEY.keyfile);
    }
    this.settings = next;
    await this.deps.local.set(KEY.settings, this.settings);
    await this.scheduleAutoLock();
    return this.settings;
  }

  /**
   * Andere Datei = anderer Sync-Stand: rev, dirty und Zeitstempel gehören zur
   * alten Datei und müssen weg, sonst hielte der nächste Push den alten Tresor
   * für den Stand der neuen Datei und überschriebe sie. Übernommen wird die
   * gewählte Datei erst durch den nächsten Abgleich (pull).
   */
  private async resetSyncLink(): Promise<void> {
    this.rev = '';
    this.lastSyncAt = null;
    this.dirty = false;
    await this.deps.local.remove(KEY.rev);
    await this.deps.local.remove(KEY.lastSync);
    await this.deps.local.set(KEY.dirty, false);
  }

  /** Datei-Auswahl in den Options: KDBX/Keyfile im App-Scope (nur lesen). */
  async remoteFiles(suffixes: readonly string[]): Promise<RemoteFile[]> {
    await this.init();
    const cloud = this.cloud();
    if (!cloud) throw new Error('Nicht mit Dropbox verbunden');
    return cloud.listFiles(suffixes);
  }

  async setRefreshToken(token: string): Promise<void> {
    await this.init();
    this.refreshToken = token.trim();
    this.cloudInstance = null;
    this.lastError = null;
    await this.deps.local.set(KEY.token, this.refreshToken);
  }

  async disconnect(): Promise<void> {
    await this.init();
    this.refreshToken = '';
    this.cloudInstance = null;
    await this.deps.local.set(KEY.token, '');
  }
}
