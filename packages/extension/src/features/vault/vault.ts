/**
 * VaultService — das Herz der Extension.
 *
 * Stay-open (ADR-004): Master-Passwort + KDBX-Ciphertext liegen ausschließlich
 * in storage.session (RAM, stirbt mit dem Browser). Der Service-Worker kann
 * jederzeit sterben — beim nächsten Zugriff wird aus der Session rekonstruiert
 * (deshalb „stay open“ über SW-Neustarts). Auf Disk (storage.local) liegt der
 * verschlüsselte KDBX-Cache und das **importierte Keyfile** (Amendment
 * Keyfile: wie Tusk, nie übertragen) — nie das Master-Passwort. Eine einzige
 * Ausnahme erlaubt „restart in: never“ (ADR-004-Amendment): dann liegt das
 * Passwort zusätzlich als Spiegel in storage.local und der Tresor öffnet sich
 * nach dem Browser-Neustart selbst wieder.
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
import { readDebugLog, sha8, type DebugLogEntry, type DebugSink } from '../../shared/debug-log';
import type {
  CopyableField,
  KeyfileInfo,
  Snapshot,
  SyncInfo,
  SyncResult,
  TotpInfo,
} from '../../shared/messages';
import type { AlarmScheduler, CloudFactory, KVStore } from './ports';
import {
  DEFAULT_SETTINGS,
  mergeSettings,
  type AccessToken,
  type Settings,
} from '@kdbx-keychain/core';

export interface VaultDeps {
  session: KVStore;
  local: KVStore;
  alarms: AlarmScheduler;
  port: DatabasePort;
  cloudFactory: CloudFactory;
  /** ADR-012: Dropbox-Credentials-Cache muss vor erster Factory-Nutzung geladen sein. */
  ready?: Promise<void>;
  /** ADR-012: Host-Defaults aus Managed — erst NACH `ready` auswerten! */
  seed?: () => { remotePath: string };
  /**
   * Passive Re-Autorisierung (launchWebAuthFlow interactive:false, ADR-007):
   * erneuert einen abgelaufenen Access-Token ohne UI. Nur die Extension kann
   * das liefern — Tests faken es.
   */
  reauthorize?: () => Promise<AccessToken>;
  /** Diagnose: Fire-and-forget Log (ohne Secrets — nur Längen/Hashes, s. shared/debug-log.ts). */
  log?: DebugSink;
  now?(): number;
}

interface StoredCreds {
  password?: string;
  /**
   * Keyfile, mit dem die Session die Datenbank geöffnet hat — Prefill
   * (ADR-010) oder Import. Nur in storage.session: jeder Wieder-Zugriff ohne
   * `unlock()` (adoptRemote beim Pull, Restore nach SW-Neustart) braucht es,
   * sonst öffnet er ohne Keyfile → InvalidKey → Sperre. Der Platten-Spiegel
   * trägt es bewusst nicht (ADR-004, siehe diskMirror).
   */
  keyfile?: StoredKeyfile;
}

/**
 * Platten-Spiegel der Zugangsdaten („restart in: never“): nur das Passwort.
 * Ein Session-Keyfile bleibt im RAM — das NMH-Prefill liefert es pro Unlock
 * neu, der Spiegel im Browser-Profil bekommt keine Kopie (ADR-004). Ein
 * importiertes Keyfile liegt ohnehin separat unter KEY.keyfile.
 */
function diskMirror(creds: StoredCreds): StoredCreds {
  return creds.password ? { password: creds.password } : {};
}

/**
 * Importiertes Keyfile — **bewusst auf der Platte** (`storage.local`), genau
 * wie Tusk es macht: einmal importieren, Kopie bleibt lokal, wird **nie**
 * übertragen und nie abgeglichen. Ein Keyfile im selben Cloud-Konto wie die
 * KDBX wäre kein zweiter Faktor mehr. Begründung ausführlich in ADR-004
 * (Amendment Keyfile).
 */
interface StoredKeyfile {
  b64: string;
  name: string;
}

interface ConflictState {
  localBytes: Uint8Array;
  remoteBytes: Uint8Array;
  remoteRev: string;
}

export const AUTO_LOCK_ALARM = 'kdbx-auto-lock';

const KEY = {
  /**
   * Zugangsdaten (Stay-open). Session = immer; der gleiche Schlüssel in
   * storage.local ist der Spiegel für „restart in: never“ — sonst existiert
   * er dort nicht (ADR-004-Amendment).
   */
  creds: 'kdbx.creds',
  bytes: 'kdbx.bytes',
  activity: 'kdbx.activity',
  cache: 'kdbx.cache',
  rev: 'kdbx.rev',
  lastSync: 'kdbx.lastSyncAt',
  settings: 'kdbx.settings',
  /**
   * Access-Token des impliziten Grants (ADR-007) — **nur** in storage.session:
   * er lebt ~4 h, ein SW-Neustart überlebt ihn, ein Browser-Neustart nicht.
   * Kein refresh_token: abgelaufen wird passiv re-autorisiert.
   */
  token: 'kdbx.accessToken',
  tokenExp: 'kdbx.accessTokenExpiresAt',
  dirty: 'kdbx.dirty',
  keyfile: 'kdbx.keyfile',
} as const;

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
  /** Access-Token des impliziten Grants (ADR-007) — nur in storage.session. */
  private accessToken = '';
  /** Ablaufzeitpunkt des Access-Tokens (ms seit Epoch). */
  private tokenExpiresAt = 0;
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

  /** Diagnose-Zeile (niemals Passwörter oder Klartext-Bytes). */
  private out(msg: string): void {
    this.deps.log?.(msg);
  }

  // ---------- Lifecycle ----------

  async init(): Promise<void> {
    if (!this.initPromise) this.initPromise = this.doInit();
    await this.initPromise;
  }

  private async doInit(): Promise<void> {
    await this.deps.ready;
    // Host-Seed (ADR-012): Managed-Defaults ersetzen die alte Build-Injection —
    // remotePath als Settings-Default. Einen Token gibt es dort nicht mehr:
    // den erzeugt ausschließlich der OAuth-Flow (ADR-007).
    const seed = this.deps.seed?.() ?? { remotePath: '' };
    const defaults: Settings = seed.remotePath
      ? { ...DEFAULT_SETTINGS, remotePath: seed.remotePath }
      : DEFAULT_SETTINGS;
    this.settings = mergeSettings(
      defaults,
      (await this.deps.local.get(KEY.settings)) as Partial<Settings> | undefined ?? {},
    );
    this.rev = ((await this.deps.local.get(KEY.rev)) as string | undefined) ?? '';
    // Access-Token aus der Session (überlebt SW-Neustarts, nicht den Browser).
    this.accessToken = ((await this.deps.session.get(KEY.token)) as string | undefined) ?? '';
    this.tokenExpiresAt =
      ((await this.deps.session.get(KEY.tokenExp)) as number | undefined) ?? 0;
    this.lastSyncAt =
      ((await this.deps.local.get(KEY.lastSync)) as number | null | undefined) ?? null;
    this.dirty = (await this.deps.local.get(KEY.dirty)) === true;
    this.out(`init: remotePath=${this.settings.remotePath} dirty=${this.dirty}`);
    // Stay-open (ADR-004): SW-Neustart → aus storage.session rekonstruieren.
    // „restart in: never“ (Amendment): nach dem Browser-Neustart ist die
    // Session leer — dann den Platten-Spiegel in die Session übernehmen und
    // aus dem Ciphertext-Cache öffnen; der Tresor entsperrt sich damit selbst.
    const mirror = this.persistsCreds
      ? ((await this.deps.local.get(KEY.creds)) as StoredCreds | undefined)
      : undefined;
    let creds = (await this.deps.session.get(KEY.creds)) as StoredCreds | undefined;
    let bytes = (await this.deps.session.get(KEY.bytes)) as string | undefined;
    if (!creds && mirror) {
      creds = mirror;
      await this.deps.session.set(KEY.creds, mirror);
    }
    if (creds && !bytes) {
      bytes = (await this.deps.local.get(KEY.cache)) as string | undefined;
    }
    const keyfile = await this.reopenKeyfile(creds);
    if (creds && bytes) {
      try {
        this.db = await this.openDb(decodeBase64(bytes), creds.password, keyfile);
        if (mirror) {
          // Der Spiegel ist jetzt Session: ab dem nächsten SW-Neustart greift
          // wieder der normale Stay-open-Pfad.
          await this.deps.session.set(KEY.bytes, bytes);
          await this.deps.session.set(KEY.activity, this.now());
          this.out('init: Tresor aus Platten-Spiegel wieder geöffnet (restart in: never)');
        }
      } catch {
        // Restore fehlgeschlagen = Zugangsdaten passen nicht mehr → sauber
        // sperren; auch der Spiegel ist dann tot (Fail closed, kein Raten).
        await this.clearCreds();
        this.out('init: Session-Restore fehlgeschlagen → gesperrt');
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
  }

  /**
   * Sperren räumt Zugangsdaten **überall** auf: Session und Platten-Spiegel
   * („restart in: never“). Wer sperrt — egal ob manuell oder weil die Daten
   * nicht mehr passen — hat danach wirklich einen geschlossenen Tresor.
   */
  private async clearCreds(): Promise<void> {
    await this.clearSession();
    await this.deps.local.remove(KEY.creds);
  }

  /** Auto-Lock-Fenster in Minuten — nur Minuten-Optionen sperren nach Inaktivität. */
  private autoLockMinutes(): number {
    return typeof this.settings.restartIn === 'number' ? this.settings.restartIn : 0;
  }

  /** „restart in: never“: Passwort-Spiegel auf der Platte (ADR-004-Amendment). */
  private get persistsCreds(): boolean {
    return this.settings.restartIn === 'never';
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
   * Keyfile-Anzeige für Popup/Options: nur der Dateiname, nie der Inhalt.
   * Das Keyfile selbst liegt in `storage.local` (Tusk-Modell).
   */
  async keyfileInfo(): Promise<KeyfileInfo | null> {
    await this.init();
    const stored = await this.storedKeyfile();
    return stored ? { name: stored.name } : null;
  }

  async syncInfo(): Promise<SyncInfo> {
    return {
      connected: this.accessToken !== '' && this.cloud() !== null,
      rev: this.rev,
      dirty: this.db !== null && this.dirty,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
      conflict: this.conflict ? { remoteRev: this.conflict.remoteRev } : null,
    };
  }

  // ---------- Unlock / Lock / Auto-Lock ----------

  /**
   * Tresor öffnen — mit InvalidKey-Fallback ohne Keyfile: Ein angehängtes
   * Keyfile (NMH-Prefill, ADR-010) macht passwort-only-Tresore unöffnbar,
   * selbst bei korrektem Passwort. Schlägt das Öffnen mit Keyfile fehl, wird
   * einmal ohne versucht; echte Passwortfehler scheitern weiterhin.
   */
  private async openDb(
    bytes: Uint8Array,
    password?: string,
    keyfile?: StoredKeyfile,
  ): Promise<UnlockedDatabase> {
    try {
      return await this.deps.port.open(bytes, toUnlockOptions(password, keyfile));
    } catch (e) {
      if (!keyfile || !errText(e).includes('InvalidKey')) throw e;
      this.out('unlock: InvalidKey mit Keyfile → Wiederholung ohne Keyfile (Tresor evtl. passwort-only)');
      return await this.deps.port.open(bytes, toUnlockOptions(password, undefined));
    }
  }

  async unlock(password: string, keyFileBase64?: string): Promise<void> {
    await this.init();
    const sess = (await this.deps.session.get(KEY.bytes)) as string | undefined;
    let b64 = sess ?? ((await this.deps.local.get(KEY.cache)) as string | undefined);
    let src = sess ? 'session' : typeof b64 === 'string' ? 'cache' : 'cloud';
    if (typeof b64 !== 'string') {
      const cloud = this.cloud();
      if (!cloud) {
        this.out(`unlock: FEHLER — keine Bytes, nicht verbunden (remotePath=${this.settings.remotePath})`);
        throw new Error('Keine Datenbank hinterlegt — bitte zuerst in den Einstellungen mit Dropbox verbinden.');
      }
      const latest = await cloud.fetchLatest(this.settings.remotePath);
      b64 = encodeBase64(latest.bytes);
      src = 'cloud';
      // Inhalt zuerst, rev zuletzt (Abbruch dazwischen = kein Halbzustand).
      await this.deps.local.set(KEY.cache, b64);
      await this.deps.local.set(KEY.rev, latest.rev);
      this.rev = latest.rev;
    }
    const stored: StoredCreds = {};
    if (password) stored.password = password;
    const keyfile = keyFileBase64
      ? ({ b64: keyFileBase64, name: 'manuell gewählt' } satisfies StoredKeyfile)
      : await this.storedKeyfile();
    // Keyfile der Session mitführen (nur storage.session): adoptRemote beim
    // Pull öffnet die Datenbank ohne neuen Unlock-Aufruf und braucht sonst
    // ein Keyfile, das nur der NMH-Prefill kannte → InvalidKey → Sperre.
    if (keyfile) stored.keyfile = keyfile;
    this.out(
      `unlock: ${password ? 'mit Passwort' : 'ohne Passwort'}, keyfile=${keyfile ? keyfile.name : 'keins'}, bytes von ${src}` +
        (typeof b64 === 'string' ? ` (len=${b64.length}, sha=${await sha8(decodeBase64(b64))})` : '') +
        ` (pw.len=${password?.length ?? 0}, pw.fp=${password ? await sha8(new TextEncoder().encode(password)) : '-'})`,
    );
    try {
      this.db = await this.openDb(decodeBase64(b64), password, keyfile);
      this.out('unlock: OK');
    } catch (e) {
      this.out(`unlock: FEHLGESCHLAGEN (${errText(e)})`);
      throw new Error(`Entsperren fehlgeschlagen — Passwort/Keyfile falsch? (${errText(e)})`);
    }
    await this.deps.session.set(KEY.creds, stored);
    await this.deps.session.set(KEY.bytes, b64);
    await this.deps.session.set(KEY.activity, this.now());
    // „restart in: never“: Passwort-Spiegel auf die Platte (Amendment); bei
    // jeder anderen Option einen etwaigen alten Spiegel entsorgen.
    if (this.persistsCreds) await this.deps.local.set(KEY.creds, diskMirror(stored));
    else await this.deps.local.remove(KEY.creds);
    await this.scheduleAutoLock();
  }

  /**
   * Das importierte Keyfile (Tusk-Modell, ADR-004-Amendment): liegt in
   * `storage.local`, wird bei jedem Unlock von dort gelesen, **nie** übertragen
   * und **nicht** abgeglichen. Kein rev, kein Push, keine Konflikte.
   */
  private async storedKeyfile(): Promise<StoredKeyfile | undefined> {
    return ((await this.deps.local.get(KEY.keyfile)) as StoredKeyfile | undefined) ?? undefined;
  }

  /**
   * Keyfile für ein Wieder-Öffnen ohne `unlock()` (adoptRemote, Restore): die
   * Vorlage der Session geht vor der lokalen Kopie — sonst bleibt ein Keyfile,
   * das nur der NMH-Prefill kannte, unberücksichtigt.
   */
  private async reopenKeyfile(creds?: StoredCreds): Promise<StoredKeyfile | undefined> {
    return creds?.keyfile ?? (await this.storedKeyfile());
  }

  /** Options: Keyfile importieren — eine Kopie bleibt lokal, wie bei Tusk. */
  async importKeyfile(name: string, b64: string): Promise<void> {
    await this.init();
    await this.deps.local.set(KEY.keyfile, { b64, name } satisfies StoredKeyfile);
  }

  async clearKeyfile(): Promise<void> {
    await this.init();
    await this.deps.local.remove(KEY.keyfile);
  }

  async lock(): Promise<void> {
    this.db = null;
    this.conflict = null;
    await this.clearCreds();
    await this.deps.alarms.clear(AUTO_LOCK_ALARM);
  }

  async touch(): Promise<void> {
    if (!this.db) return;
    await this.deps.session.set(KEY.activity, this.now());
    await this.scheduleAutoLock();
  }

  private async scheduleAutoLock(): Promise<void> {
    const minutes = this.autoLockMinutes();
    if (minutes > 0) {
      await this.deps.alarms.create(AUTO_LOCK_ALARM, minutes * 60);
    } else {
      await this.deps.alarms.clear(AUTO_LOCK_ALARM);
    }
  }

  /** Alarm-Handler. true = wurde gesperrt. */
  async checkAutoLock(): Promise<boolean> {
    await this.init();
    if (!this.db) return false;
    const windowMs = this.autoLockMinutes() * 60_000;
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
      this.out(`push nach Mutation: FEHLER (${errText(e)})`);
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
    const keyfile = await this.reopenKeyfile(stored);
    const db = stored ? await this.openDb(bytes, stored.password, keyfile) : null;
    await this.storeRemoteMirror(bytes, rev);
    if (!db) return;
    this.db = db;
    await this.deps.session.set(KEY.bytes, encodeBase64(bytes));
    await this.deps.session.set(KEY.activity, this.now());
  }

  private cloud(): CloudPort | null {
    if (!this.accessToken) return null;
    if (!this.cloudInstance) {
      this.cloudInstance = this.deps.cloudFactory({
        getToken: () => this.currentToken(),
        refreshToken: () => this.renewToken(),
      });
    }
    return this.cloudInstance;
  }

  /** Gültiger Access-Token; abgelaufen → passive Re-Autorisierung (ohne UI). */
  private async currentToken(): Promise<string> {
    if (this.accessToken && this.now() < this.tokenExpiresAt - 60_000) return this.accessToken;
    return this.renewToken();
  }

  private async renewToken(): Promise<string> {
    const reauthorize = this.deps.reauthorize;
    if (!reauthorize) throw new Error('Dropbox-Verbindung abgelaufen — bitte neu verbinden.');
    let token: AccessToken;
    try {
      token = await reauthorize();
    } catch (e) {
      this.out(`token-renew: fehlgeschlagen (${errText(e)})`);
      throw new Error(`Dropbox-Verbindung abgelaufen — bitte neu verbinden (${errText(e)})`);
    }
    await this.setAccessToken(token);
    return token.accessToken;
  }

  /** Ergebnis des OAuth-Flows (ADR-007): Token nur in der Session, nie auf Platte. */
  async setAccessToken(token: AccessToken): Promise<void> {
    await this.init();
    this.accessToken = token.accessToken;
    this.tokenExpiresAt = this.now() + token.expiresInSeconds * 1000;
    this.cloudInstance = null;
    this.lastError = null;
    this.out(`connect: Token gesetzt (läuft in ${token.expiresInSeconds}s ab)`);
    await this.deps.session.set(KEY.token, this.accessToken);
    await this.deps.session.set(KEY.tokenExp, this.tokenExpiresAt);
  }

  /** ADR-012: nach Credential-Änderung Cloud-Instanz verwerfen (neu gebaut). */
  invalidateCloud(): void {
    this.cloudInstance = null;
    this.lastError = null;
  }

  /**
   * Stille Wiederverbindung nach Browser-Neustart: storage.session ist leer,
   * aber der Grant in Dropbox besteht weiter (ADR-007). Passive Re-
   * Autorisierung ohne UI — damit das Popup „verbunden“ zeigt, statt erst
   * nach dem ersten Sync. Fehlschläge (Session abgelaufen, Freigabe entzogen)
   * bleiben absichtlich still: der Status bleibt „nicht verbunden“, der
   * Fehler erscheint erst beim nächsten Sync/Connect-Versuch.
   */
  async ensureConnected(): Promise<void> {
    await this.init();
    if (this.accessToken) return; // läuft schon
    if (!this.settings.remotePath) return; // nie eingerichtet — nichts reaktivieren
    if (!this.deps.reauthorize) return; // kein App-Key — nichts zu holen
    try {
      await this.renewToken();
      this.out('reconnect: OK (passiv)');
    } catch {
      this.out('reconnect: fehlgeschlagen (silent) — s. token-renew');
    }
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
      this.out(`push: OK (rev=${result.newRev})`);
      return 'pushed';
    }
    if (result.reason === 'conflict') {
      const latest = await cloud.fetchLatest(this.settings.remotePath);
      this.setConflict(data, latest.bytes, result.currentRev || latest.rev);
      this.out('push: KONFLIKT');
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
    this.out(`pull: remote rev=${latest.rev} sha=${await sha8(latest.bytes)} (len=${latest.bytes.length})`);
    const local = force ? null : await this.currentBytes();
    if (local && bytesEqual(local, latest.bytes)) {
      // Inhalt ist schon der richtige — nur die rev nachziehen.
      await this.deps.local.set(KEY.rev, latest.rev);
      this.rev = latest.rev;
      await this.noteSync();
      this.out('pull: bereits aktuell (inhaltsgleich)');
      return 'synced';
    }
    if (local && this.dirty) {
      // Beide Seiten geändert: nie still überschreiben und nie still verwerfen.
      // Die rev bleibt die eigene, sonst hielte der nächste Push den fremden
      // Stand für den eigenen.
      this.setConflict(local, latest.bytes, latest.rev);
      this.out('pull: KONFLIKT — eigene ungepushte Änderungen');
      return 'local-changes';
    }
    try {
      await this.adoptRemote(latest.bytes, latest.rev);
    } catch (e) {
      // Remote hat anderes Master-Passwort → hart sperren, Klartext-Raten nie.
      await this.lock();
      this.out(`pull: adopt FEHLGESCHLAGEN (${errText(e)}) → gesperrt`);
      this.lastError = `Remote-Datenbank passt nicht zu den gespeicherten Zugangsdaten (${errText(e)})`;
      return 'cached';
    }
    await this.noteSync();
    this.out(`pull: ${this.db ? 'synced' : 'cached'} — Cache auf Remote-Stand`);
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
    const restartChanged = next.restartIn !== this.settings.restartIn;
    this.settings = next;
    await this.deps.local.set(KEY.settings, this.settings);
    if (restartChanged) await this.applyRestartPolicy();
    await this.scheduleAutoLock();
    return this.settings;
  }

  /**
   * Restart-in-Wechsel auf den Passwort-Spiegel anwenden: „never“ schreibt ihn
   * (offener Tresor vorausgesetzt — gesperrt schreibt ihn der nächste Unlock),
   * jede andere Option entfernt ihn. Die Session bleibt unberührt: am RAM
   * ändert die Einstellung nichts.
   */
  private async applyRestartPolicy(): Promise<void> {
    if (this.persistsCreds) {
      const creds = (await this.deps.session.get(KEY.creds)) as StoredCreds | undefined;
      if (creds) await this.deps.local.set(KEY.creds, diskMirror(creds));
    } else {
      await this.deps.local.remove(KEY.creds);
    }
  }

  /**
   * Andere Datei = anderer Sync-Stand: rev, dirty und Zeitstempel gehören zur
   * alten Datei und müssen weg, sonst hielte der nächste Push den alten Tresor
   * für den Stand der neuen Datei und überschriebe sie. **Auch der Ciphertext-
   * Cache gehört zur alten Datei** — unlock() bevorzugt ihn (Session zuerst,
   * dann Cache) und würde sonst still die ALTE Datei weiterverwenden, obwohl
   * remotePath schon auf die neue zeigt (empirisch Nov 2026: Helium hatte
   * test.kdbx im Cache und lief gegen /Apps/KeeWeb/export.kdbx → InvalidKey).
   * Übernommen wird die gewählte Datei erst durch den nächsten Abgleich (pull).
   */
  private async resetSyncLink(): Promise<void> {
    this.rev = '';
    this.lastSyncAt = null;
    this.dirty = false;
    await this.deps.local.remove(KEY.rev);
    await this.deps.local.remove(KEY.lastSync);
    await this.deps.local.remove(KEY.cache);
    await this.deps.local.set(KEY.dirty, false);
    this.out('sync-link: zurückgesetzt (Cache gelöscht)');
  }

  /** Datei-Auswahl in den Options: KDBX/Keyfile im App-Scope (nur lesen). */
  async remoteFiles(suffixes: readonly string[]): Promise<RemoteFile[]> {
    await this.init();
    const cloud = this.cloud();
    if (!cloud) throw new Error('Nicht mit Dropbox verbunden');
    return cloud.listFiles(suffixes);
  }

  /** Diagnose: Persistenter Log-Ring-Puffer (GET_DEBUG_LOG). */
  async debugLog(): Promise<DebugLogEntry[]> {
    await this.init();
    return readDebugLog(this.deps.local);
  }

  async disconnect(): Promise<void> {
    await this.init();
    this.accessToken = '';
    this.tokenExpiresAt = 0;
    this.cloudInstance = null;
    await this.deps.session.remove(KEY.token);
    await this.deps.session.remove(KEY.tokenExp);
  }
}
