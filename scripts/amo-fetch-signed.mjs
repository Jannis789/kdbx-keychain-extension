#!/usr/bin/env node
// Holt die signierte XPI einer bei AMO bereits eingereichten Version
// (AMO-API v5, Anmeldung wie web-ext 10 sie bildet).
//
// Anlass: `web-ext sign` hat nach dem Einreichen sein Zeitlimit
// überschritten. Ein erneutes Einreichen derselben Version lehnt AMO ab
// („This upload has already been submitted“), herunterladen darf man sie
// trotzdem — ein Nur-Download-Schalter fehlt web-ext aber (10.8).
//
//   AMO_API_KEY + AMO_API_SECRET aus der Umgebung (agenix amo-sign-env)
//   node scripts/amo-fetch-signed.mjs <addon-id> <version> <ziel.xpi> [maxSekunden]
//   node scripts/amo-fetch-signed.mjs <addon-id> <version> --exists
//     → Status 0: AMO kennt die Version, 3: nein (404)
import { createHmac } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const [id, version, out, maxSeconds = '600'] = process.argv.slice(2);
const existsOnly = out === '--exists';
const { AMO_API_KEY, AMO_API_SECRET } = process.env;
if (!id || !version || (!existsOnly && !out) || !AMO_API_KEY || !AMO_API_SECRET) {
  console.error('Nutzung: amo-fetch-signed.mjs <addon-id> <version> (<ziel.xpi> [maxSekunden] | --exists)  (AMO_API_KEY/AMO_API_SECRET nötig)');
  process.exit(2);
}

const API = 'https://addons.mozilla.org/api/v5';
const SIGNER = 'kdbx-keychain-release';
const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

/**
 * Anmeldung wie web-ext 10 sie bildet (lib/util/submit-addon.js): HS256-JWT
 * mit iss = API-Key, iat und exp = iat + 5 min — und mit dem Präfix „JWT “
 * im Authorization-Header. Ohne Präfix meldet AMO „Authentication
 * credentials were not provided“.
 */
function authHeader() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'HS256' });
  const body = b64({ iss: AMO_API_KEY, iat: now, exp: now + 300 });
  const sig = createHmac('sha256', AMO_API_SECRET).update(`${head}.${body}`).digest('base64url');
  return `JWT ${head}.${body}.${sig}`;
}

async function api(path) {
  const res = await fetch(`${API}${path}`, { headers: { Authorization: authHeader(), Accept: 'application/json' } });
  if (!res.ok) {
    throw Object.assign(new Error(`AMO antwortet ${res.status} für ${path}: ${(await res.text()).slice(0, 300)}`), { status: res.status });
  }
  return res.json();
}

const versionPath = `/addons/addon/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}/`;

if (existsOnly) {
  try {
    const { file } = await api(versionPath);
    console.log(`${SIGNER}: AMO kennt Version ${version} — Datei-Status ${file?.status ?? 'unbekannt'}`);
  } catch (error) {
    if (error.status === 404) process.exit(3);
    throw error;
  }
} else {
  const deadline = Date.now() + Number(maxSeconds) * 1000;
  let file;
  for (;;) {
    const { file: current } = await api(versionPath);
    file = current;
    if (file?.url && (file.status === 'public' || file.status === 'nominated')) break;
    if (Date.now() > deadline) throw new Error(`Zeitlimit überschritten — Datei-Status: ${file?.status ?? 'unbekannt'}`);
    console.log(`${SIGNER}: AMO-Status ${file?.status ?? 'unbekannt'}, warte auf die Freigabe …`);
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }

  const res = await fetch(file.url, { headers: { Authorization: authHeader() } });
  if (!res.ok) throw new Error(`Download ${res.status}: ${file.url}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(out));
  console.log(`${SIGNER}: ${out} (${(await readFile(out)).length} Bytes, AMO-Datei ${file.id}, Status ${file.status})`);
}
