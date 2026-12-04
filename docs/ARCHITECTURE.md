# Architektur

## Komponenten

| Paket/Ort | Inhalt |
|---|---|
| `packages/core` | KDBX-Domänenlogik, **browser-frei** (läuft in Service Worker, Event Page und Node-Tests) |
| `packages/extension` | Extension: Manifest-Templates (Chrome/Firefox), Background, Popup/Options, Content-Script |
| `~/Cloud/kdbx-keychain/` | lokale Kopie der DB (rclone), die GNOME Secrets öffnet |
| `nixos-configuration` (separates Repo) | agenix-Secrets, rclone-Service (Phase 2), gsecrets-Installation (Phase 5) |

## Projektstruktur

Feature-first, MVC nur als Rolle — nicht als Ordner-Trias. Ein `controllers/`
+ `models/` + `views/`-Baum verteilt eine Änderung über fünf Verzeichnisse;
hier liegt sie in einem Feature.

```
packages/core/src/          # Domäne, browser-frei, ohne chrome.*
├── model/                  # entry, totp, matching, settings, unlock
├── ports/                  # database, cloud (Schnittstellen)
├── adapters/               # kdbx (kdbxweb), dropbox (REST + PKCE)
└── shims/                  # crypto-shim für kdbxwebs Node-Import

packages/extension/src/
├── main.ts                 # Background-Einstieg: nur Wiring + Listener
├── router.ts               # CONTROLLER: Message → Feature
├── features/               # vertikale Schnitte (Model + Use-Cases)
│   ├── vault/              # vault.ts + ports.ts (KVStore/AlarmScheduler)
│   ├── sync/               # credentials, oauth, cloudFactory
│   ├── unlock/             # native-keyfile (NMH, agenix)
│   └── autofill/           # pick-fields (pure) + content-script (DOM)
├── ui/                     # VIEW: popup/, options/ (je Surface)
├── platform/               # Adapter: storage, alarms, tabs, ipc, wrap
└── shared/                 # Verträge + Utilities: messages, base64
```

Regeln: `ui/*` liest Snapshots und schickt Messages — nie `chrome.storage`.
`chrome.*` und HTTP existieren nur in `platform/` und `core/adapters/`.
`shared/` ist kein Sammelbecken: dort landet nur, was zwei Features brauchen
und keine Domäne hat.

## Entscheidungsrecords (ADR)

### ADR-001 — Monorepo, eine Codebasis, zwei Extensions
Chrome MV3 (background `service_worker`) und Firefox MV3 (background `scripts`,
Event Page) unterscheiden sich im Background-Modell. Die Manifeste liegen als
Templates im Repo (`manifest.chrome.json`, `manifest.firefox.json`), der Build
wählt per Flag. UI + Logik sind 100 % geteilt, `webextension-polyfill` glättet
API-Differenzen. Ergebnis: zwei unabhängige Artefakte, keine Duplikation.

### ADR-002 — Konnektoren: Dropbox-API direkt (Extension), rclone (Desktop)
- **Extension ↔ Dropbox REST:** OAuth 2.0 mit **PKCE**. Für PKCE wird das
  App-Secret nicht gebraucht und taucht im Browser-Bundle nicht auf — der
  App-Key kommt zur Laufzeit (ADR-012: Options/Managed-Storage; die
  frühere Build-Injection ist entfernt).- **Desktop ↔ Dropbox:** rclone bisync zwischen `dropbox:kdbx-keychain/` und
  `~/Cloud/kdbx-keychain/` (systemd user timer, deklarativ via NixOS).
- **Verworfen fürs MVP:** Native-Messaging-Host für die Extension (Setup-Aufwand
  auf jedem Browser-Profil, kein Mehrwert, solange gsecrets über rclone bedient wird).

### ADR-003 — KDBX-Stack: kdbxweb (+ Argon2-WASM) — **entschieden 2026-11-25**
Gewählt: **kdbxweb** (KeeWeb-Familie). Verworfen: **keepass-rs** (Rust) und eigene
Implementierung. Begründung:
- Der Browser ist unsere Laufzeit: Rust würde nach WASM kompiliert — der
  Geschwindigkeitsvorteil von Rust existiert dort nicht. Argon2 ist memory-hard,
  die KDF kostet in beiden Welten gleich viel.
*Bundle-Notiz (Phase 3):* kdbxweb 2.x ist UMD mit Node-Externals — esbuild-Alias
`crypto` → WebCrypto-Shim (`src/shims/crypto-shim.ts`; die Node-API-Pfade sind
nur Fallback im Browser), `@xmldom/xmldom` wird als echtes Paket gebundelt,
weil Service Worker keinen `DOMParser` haben. Verifiziert per Bundle-Smoke-Test
(KDBX-Roundtrip im Browser-Zweig, `SMOKE OK`).
- Eine Toolchain (TS + esbuild + vitest) statt zwei (Rust + wasm-pack + Glue-Code
  + Typen + CI).
- kdbxwebs Edit/Create-API ist produktivreift (KeeWeb): CRUD, Times, protected
  fields, KDBX 3/4, Keyfiles — exakt unser Feature-Set.
- keepass-rs bleibt die Wahl, falls später doch ein nativer Host/das CLI
  dazukommt (ADR-002: fürs MVP verworfen).
Details: Argon2 läuft in einem dedizierten Worker (nicht im UI-/SW-Thread);
CSP `wasm-unsafe-eval` steht in beiden Manifesten. Austauschbarkeit gesichert:
kdbxweb sitzt nur hinter dem `DatabasePort`-Interface (packages/core/src/types.ts).

### ADR-004 — Zugangs-Konzept „Always open“ und seine Grenze
- **Extension:** nach dem Unlock liegen der abgeleitete Schlüssel (Passwort/
  Keyfile) **und der verschlüsselte KDBX-Ciphertext** ausschließlich in
  `chrome.storage.session` (RAM, wird beim Browser-Ende verworfen). Das
  überlebt Service-Worker-Neustarts → „stay open“ für die ganze Browser-Session.
  Auf Disk (`storage.local`) liegt der **Ciphertext-Cache** (KDBX bleibt
  AES-256/Argon2-geschützt) und das **importierte Keyfile** (Amendment unten) —
  nie das Passwort oder der abgeleitete Key.
  Sperrung über das Setting „restart in“ (`chrome.alarms`, s. Amendment unten).
- **Desktop:** gsecrets läuft dauerhaft (GNOME-Autostart) und hält die DB offen.
- **Bewusst NICHT:** Master-Passwort oder abgeleiteter Key auf Disk
  (`storage.local`, Datei, Keyring). „Always open über Neustarts“ wäre nur damit
  möglich — abgelehnt.
- **Akzeptierter Kompromiss:** nach Browser-/Rechner-Neustart einmal entsperren.
  Optional später: Freigabe via OS-Keyring (libsecret) als Opt-in.

**Amendment (2026-11-28) — Keyfile-Kopie auf der Platte (Tusk-Modell).** Der
Satz „nie ein Schlüssel auf Disk" gilt für **Master-Passwort und abgeleiteten
Key**, nicht für das importierte Keyfile. Wie Tusk (Wiki „Sensitive Data"):
Keyfile **einmal importieren**, als Kopie in `storage.local` halten, **nie
übertragen**; gültig bis zum erneuten Import oder `entfernen`. Begründung: ein
Keyfile im selben Cloud-Konto wie die KDBX ist kein zweiter Faktor mehr, der
Datei-Ort schützt nicht (KeePass-Doku: geheim muss der *Inhalt* bleiben), und
wer Dateizugriff hat, liest die Originaldatei ohnehin. Preis: eine zusätzliche
Kopie im Browserprofil — die „entfernen" löscht.

**Amendment (2026-12-04) — „Restart in“ (Vault-Timeout wie Bitwarden).** Das
Setting `restartIn` bestimmt, wann der Tresor nach dem Entsperren wieder
sperrt: **1/3/5/10/15/30 Minuten** Inaktivität (Auto-Lock-Alarm — ersetzt das
alte Zahlenfeld `autoLockMinutes`; Migration: 0 → `every-launch`, Passung →
Minuten, Rest → 15), **`every-launch`** (offen bis zum Browser-Ende, einmal
pro Browserstart entsperren — bisheriges Verhalten bei `0`) oder **`never`**
(dauerhaft offen; **Default**, Nutzungsentscheid 2026-12-04). `never` revidiert
das „Bewusst NICHT“ oben *bewusst*: das Master-Passwort liegt dann als Spiegel
in `storage.local` und `doInit()` öffnet den Tresor nach dem Browser-Neustart
aus Spiegel + Ciphertext-Cache selbst. Manuelles Sperren und ein
Policy-Wechsel entfernen den Spiegel; ein toter Spiegel (Passwort woanders
geändert) sperrt und entsorgt ihn. Preis: der Schutz des Browserprofils ist
das Master-Passwort allein — die Options-Seite warnt sichtbar davor.

### ADR-005 — Sync & Konflikte
Optimistische Nebenläufigkeit: vor jedem Upload wird die Dropbox-`rev` über
`files/get_metadata` geprüft. Schreiben passiert sofort nach jeder Mutation —
es gibt deshalb **keinen Upload-Knopf**: der manuelle Weg ist ein Reload
(`SYNC_NOW`), der liegengebliebene lokale Änderungen (`dirty`) nachreicht und
dann den Remote-Stand holt. Ein fremder Stand ist **nur dann** Konflikt, wenn
eigene Änderungen noch nicht auf Dropbox sind; sonst ist er schlicht die
neuere Version und wird übernommen (`adoptRemote`, inkl. Neuöffnen der DB aus
der Session). Nie stilles Overwrite, aber auch nie stilles Verwerfen —
rclone-bisync führt seinerseits ein Konflikt-Log.

Übernehmen ist *lazy und atomar*: geladen wird zuerst, geöffnet wird vor dem
Ersetzen, gespeichert wird **Inhalt zuerst, rev zuletzt**. Ein Abbruch (Netz
weg, fremdes Master-Passwort) lässt Cache + rev auf dem letzten gültigen Stand;
erst ein vollständig geladener und geöffneter Stand ersetzt beides. Andersherum
stünde eine neue rev neben altem Inhalt — und der nächste Push würde den
Remote-Stand still mit veraltetem Inhalt überschreiben.

Datei-Auswahl: `LIST_REMOTE_FILES` listet rekursiv alle `.kdbx` im App-Scope
(`files/list_folder`, paginiert). Ein Pfadwechsel setzt `rev`, `dirty` und den
Zeitstempel zurück — die gehören zur alten Datei — und der nächste Abgleich
(`SYNC_NOW`) lädt die gewählte Datei; gepusht wird vorher nichts, sonst
überschriebe der alte Tresor die Auswahl.

Polling: solange die Login-Liste im Popup sichtbar ist, fragt `SYNC_POLL` alle
5 s nur die rev ab (`CloudPort.fetchRev`, kein Download) und lädt ausschließlich
bei Abweichung. Das Popup-Dokument stirbt mit dem Schließen — es läuft kein
Timer im Hintergrund, und der Download entfällt, solange niemand sonst
geschrieben hat.

**Amendment (2026-11-28) — Options-Seite & Keyfile.** Die Einstellungen folgen
der Reihenfolge des Einrichtens: **Dropbox → Dateien → Sicherheit**. Alles
Seltene (Redirect-URI, Code-Flow, Refresh-Token-Import, App-Zugang, freier Pfad)
steckt in `<details>`; im Alltag stehen drei Karten da.

Das Keyfile ist **kein Sync-Objekt** (ADR-004-Amendment): importiert, lokal,
nie übertragen — nur die KDBX wird abgeglichen (sofortiger Push nach jeder
Mutation, fremder Stand beim Sichtbarwerden via `SYNC_POLL`, Konflikt nur bei
eigenen ungepushten Änderungen). Ein Dateiwechsel setzt rev/dirty/Zähler zurück
und lädt die neue Datei im nächsten Abgleich; gepusht wird vorher nichts. Das
Popup zeigt vom Keyfile nur den Namen (`Snapshot.keyfile`), nie den Inhalt.

### ADR-006 — Auto-Fill (Antwort auf Tusks Schwachpunkt)
Eigener Content-Script-Ansatz statt iframe-Injection:
1. Form-Erkennung: `autocomplete`-Attribute, name/id-Heuristik, Passwort-Feld als Anker.
2. URL-Matching: exakt auf eTLD+1-Basis; Subdomain-Treffer mit Hinweis; fremde
   Hosts nie still füllen.
3. Bedienwege: Kontextmenü auf Eingabefeldern, Shortcut (Ctrl+Shift+L), Popup.
4. Local-first: kein Scanning ohne User-Intent.
5. **OTP ohne Passwort-Anker (Amendment, 2026-11-30):** reine 2FA-Seiten
   (Authelia …/2fa/one-time-password) haben kein Passwortfeld — ohne Anker
   wird `otpIndex` nur bei starkem Signal gewählt (`autocomplete=one-time-code`
   oder eindeutiger Feldname wie `otp`/`totp`/`2fa`; bloßes „code" bleibt
   unberührt). Split-Slots (eine Ziffer pro Input, Base-UI/react-otp-input)
   bekommen Ziffer für Ziffer mit Events; Authelias Slot 0 (`maxLength=digits`)
   bekommt den ganzen Code — die Komponente verteilt ihn selbst. Das hidden
   kombinierte Feld (`aria-hidden`, `tabindex="-1"`) bleibt Fallen-regelgemäß leer.

**Amendment (2026-11-28) — mehrstufige Logins.** Anmelde-Flows sind asynchron
und mehrstufig: Google zeigt auf `accounts.google.com/v3/signin/identifier` nur
`name="identifier"` (plus eine `aria-hidden`-Falle `name="hiddenPassword"`),
Twitch/YouTube mounten ihre Formulare erst nach der Hydration. Ein Fill ist
deshalb ein **Auftrag**, kein Einzelaufruf: `FILL_INTO_DOM` füllt, was jetzt da
ist, und beobachtet den DOM (MutationObserver + 500 ms-Poll) bis alles geliefert
ist oder 35 s um sind. Bleibt etwas offen, merkt der Background es sich pro Tab
(`storage.session`, TTL 60 s) und setzt es nach der Navigation via
`tabs.onUpdated` im neuen Dokument fort. Regeln: nur leere Felder beschreiben
(nie Getipptes überschreiben), `aria-hidden`/`tabindex="-1"` gilt als
unsichtbar, und der Benutzername allein wird nur bei starkem Signal gefüllt
(`autocomplete=username|email`), damit Suchfelder nichts abbekommen.

*Test:* `scripts/test-autofill-dom.sh` fährt das echte `content.js` in Firefox
gegen Nachbauten der drei Flows (Attribute von der echten Google-Seite) —
Szenarien `google-identity`, `google-nav` (Navigation), `typed` (Mensch war
schneller), `twitch` (spätes Mount + React-Input-Events), `youtube-modal`.

### ADR-007 — Keys & Secrets (Amendment 2026-11-28: impliziter Grant wie Tusk)
- **Der App-Key gehört zum Projekt.** Er steht als Konstante im Code
  (`packages/extension/src/features/sync/dropbox-app.ts`,
  `DEFAULT_DROPBOX_APP_KEY = '2fxu8791oc4wxyk'`) — genau wie Tusk seinen
  `static_data.dropbox.client_id` mitbaut. Er ist **kein Secret** (öffentliche
  client_id). Der Nutzer trägt nichts ein: Options-Pflege, Code-Einfügen und
  Refresh-Token-Import sind entfallen.
- **OAuth 2.0 impliziter Grant** (aus der Tusk-Quelle übernommen):
  `response_type=token`, `force_reapprove=false`, `redirect_uri` + `state`.
  Dropbox liefert `access_token` + `expires_in` im URL-**Fragment**; es gibt
  **keinen** Authorization-Code, **kein** PKCE, **kein** refresh_token und
  **kein** client_secret. Der Token lebt ~4 h und liegt ausschließlich in
  `storage.session` (`kdbx.accessToken` / `kdbx.accessTokenExpiresAt`) — nie
  auf der Platte.
- **Erneuerung ohne UI:** Antwortet Dropbox mit 401 oder ist der Token
  abgelaufen, ruft der Vault `reauthorize` → `launchWebAuthFlow({ interactive:
  false })`. Das Fenster bleibt unsichtbar, solange die Freigabe besteht; erst
  nach Entzug der Freigabe muss der Nutzer erneut „Verbinden" klicken.
- **`redirect_uri` ist beim impliziten Grant Pflicht** und muss exakt in der
  App-Konsole stehen (inklusive Pfad!), sonst antwortet Dropbox mit „Invalid
  redirect_uri". Die Extension nutzt
  `chrome.identity.getRedirectURL('dropbox')`: Chrome
  `https://<extension-id>.chromiumapp.org/dropbox` (ID über das `key`-Feld
  gepinnt), Firefox
  `https://<sha1(gecko-id)>.extensions.allizom.org/dropbox` — Firefox
  (`ext-identity.js`) leitet die Subdomain als **SHA-1 der Extension-ID** ab,
  nicht aus der Profil-UUID; mit gepinnter gecko.id ist die URI also stabil
  über Profile und Rebuilds.
  Für die App `2fxu8791oc4wxyk` sind beide Einträge registriert; „Allow public
  clients" ist aktiv (sonst verlangt Dropbox ein Secret).
- **Scopes der App:** `files.content.read`, `files.content.write`,
  `files.metadata.read`.
- **Managed-Override (ADR-012):** ein Host-Deploy kann den App-Key über
  `chrome.storage.managed` überschreiben; sonst gilt der Build-Default.
- Master-Passwort + Keyfile bleiben bewusst nicht injizierbar (ADR-004).
- Die Test-kdbx liegt **nicht** im Repo; Passwort steht in agenix. Reale
  Datenbanken berühren dieses Repo nie.

### ADR-008 — TOTP
Gelesen werden KeePassXC-Konventionen: `otp`-Feld (`otpauth://…`) sowie Legacy
`TOTP Seed` + `TOTP Settings` (`Periode;Stellen;Algorithmus`). Generierung:
RFC 6238 lokal. Steam-TOTP optional später.

### ADR-009 — Copy-Funktion & Clipboard
Kopieren von Passwort/Username/TOTP/Custom-Fields — **nur Schreiben**. Ein
Clipboard-Auto-Clear war nie gefordert und wurde 2026-11-27 auf Produkt-
entscheidung entfernt (YAGNI).

Geschrieben wird **im Popup**, nicht im Background: `READ_FIELD` liefert den
Wert, `navigator.clipboard.writeText` läuft im fokussierten Dokument mit
Nutzergeste. Die API ist zwar auch im Worker/SW exponiert (`WorkerNavigator`),
aber `writeText` dort scheitert in Chrome an `NotAllowedError: Document is not
focused` — deshalb sind Offscreen-Dokument, `offscreen`-Permission und der
Browser-Zweig entfallen (2026-11-27).

### ADR-010 — Design: libadwaita-inspiriert
Tokens statt Pixelkopie: Akzent `#3584e4`, Cards mit 12 px Radius, dunkles Scheme
via `prefers-color-scheme`, Font-Pfad „Adwaita Sans → Inter → Cantarell“.
Freiheiten ausdrücklich erlaubt (Wunsch), die GNOME-Haptik bleibt erhalten.

### ADR-011 — Popup-UI: Preact, Deklarativität zuerst
Das Popup wird vollständig als Preact-Komponentenbaum (TSX) gerendert — kein
imperativer DOM-Code mehr. Ziel ist „mehr HTML als JS-Ausdrücke“:
- **State lebt im Background** (Snapshot = Quelle der Wahrheit, ADR-004). Das
  Popup ist eine Projektion: Views bekommen Daten als Props, nie via
  DOM-Lesezugriff. Ein gesperrter Tresor überschreibt jede Navigation.
- **Interaktion = Message.** Jede Nutzeraktion schickt eine RuntimeMessage an
  den Router (READ_FIELD, SYNC_NOW, UNLOCK, …) und übernimmt den neuen Snapshot —
  nie einen direkten DOM-Zweig.
- **JSX schlägt Helfer.** Bedingte Abschnitte stehen als JSX-Blöcke
  (`{f.url && <Row … />}`), nicht in h()-Ketten; nur wirklich
  wiederverwendbare Bausteine bleiben Komponenten (Row, IconButton, Banner,
  CopyButton).
- **Icons bleiben inline-SVG** (Lucide, ISC) und werden per
  `dangerouslySetInnerHTML` eingesetzt — kein Font, kein Netz.
- Verworfen: Alpine.js/alpine-ajax (Client-State-Duplikat, `new Function`-Eval
  gegen MV3-CSP, und ohne Server gibt es kein „html over the wire“) sowie
  htmx-Stil (setzt Server voraus, den eine Extension nicht hat). Preact ist
  hier reines Komponenten-Modell (~4 KB), kein Statement über htmx.

### ADR-012 — Dropbox-Credentials zur Laufzeit (Managed + Build-Default)
Der App-Key ist ein **Build-Default** (ADR-007): er steht als Konstante im
Code, nicht in `dist/`-Artefakten aus einer Env, und ist kein Secret. Ein
Host-Deploy (`chrome.storage.managed`) kann ihn überschreiben. Resolution-Order:
**Managed-Storage > Build-Default**. Konsequenzen:
- Jedes Bundle — auch Dev und AMO — ist secret-frei baubar.
- `loadDropboxAppConfig()` läuft vor der ersten Vault-Init
  (`VaultDeps.ready`); die CloudFactory liest den aufgelösten Key.
- Es gibt **keinen** App-Credential-Cache in `storage.local` mehr: nichts,
  was ein Nutzer pflegen müsste, nichts, was eine Cloud-Instanz verwirft.
- Firefox (MV3): `chrome.identity` existiert nativ; das Firefox-Manifest
  braucht die `identity`-Permission, und `getRedirectURL('dropbox')` liefert
  dort eine `https://<sha1(id)>.extensions.allizom.org/dropbox`-URI (statt
  chromiumapp.org) — SHA-1 der gepinnten Extension-ID, stabil — die exakt in
  der Dropbox-App-Konsole registriert werden muss.
*Managed-Storage (Host-Deploy):* `chrome.storage.managed` mit Schema
(`managed-schema.json`, Manifest `storage.managed_schema`) — umfasst
**appKey** und **remotePath**. Kein Token: den erzeugt ausschließlich der
OAuth-Flow (ADR-007), er lebt in `storage.session`. Firefox liest
`~/.mozilla/managed-storage/<id>.json` (nixOS: `home.activation` schreibt es
lazy aus der agenix-Env — pro Key nur ergänzen, nie überschreiben), Chrome
bekäme das `3rdparty`-Policy-Äquivalent (`/etc/opt/chrome/policies`).

*Format-Falle (empirisch, FF 161):* Die Datei ist **kein** reines Daten-JSON,
sondern ein Native-Manifest (`toolkit/modules/NativeManifests.sys.mjs`):
`{ "name": "<extension-id>", "description": "…", "type": "storage",
"data": { … } }`. `name` muss exakt der Extension-ID entsprechen, `type`
`"storage"` sein — sonst wird die Datei **still** verworfen und
`storage.managed` bleibt leer (kein Fehler im Log, wenn die Datei nicht
gefunden wird; die Suche läuft über `XREUserNativeManifests`).
Vault-Seed (`VaultDeps.seed`) bezieht refreshToken/remotePath daraus und
wird erst nach dem Ladeversprechen (`VaultDeps.ready`) ausgewertet.

## Sicherheitsmodell (Kurz-Threat-Modell)

- At rest ist die KDBX immer verschlüsselt (KDBX4: AES-256 + Argon2id).
- Entsperrt liegt Klartext **nur im RAM** des jeweiligen Prozesses
  (Extension: `storage.session`; gsecrets: eigener Prozess).
- Dropbox sieht ausschließlich Ciphertext.
- Größte Angriffsflächen: Clipboard und Auto-Fill → Schreiben nur im Popup
  mit Nutzergeste (ADR-009), Matching nur bei User-Intent (ADR-006).
- Dropbox-Tokens (Extension, rclone) und App-Secret stehen nie in einem Repo.
