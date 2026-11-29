#!/usr/bin/env node
/**
 * Build (ADR-001/007): esbuild-Bundles + Manifest-Transform für beide Ziele.
 *
 *   node build.mjs chrome|firefox|all
 *
 * Output: dist/chrome, dist/firefox (unpacked, load-ready).
 */
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, 'src');

const target = process.argv[2] ?? 'all';
const targets = target === 'all' ? ['chrome', 'firefox'] : [target];

const entryPoints = {
  background: join(src, 'main.ts'),
  content: join(src, 'features/autofill/content-script.ts'),
  'popup/popup': join(src, 'ui/popup/app.tsx'),
  'options/options': join(src, 'ui/options/options.ts'),
};

const staticFiles = (name) => [
  // ADR-012: Schema für chrome.storage.managed (Host-Deploy)
  ['../assets/managed-schema.json', 'managed-schema.json'],
  // Icon-Größen (Manifest „icons" + „action.default_icon")
  ['../assets/icons/icon-16.png', 'icons/icon-16.png'],
  ['../assets/icons/icon-32.png', 'icons/icon-32.png'],
  ['../assets/icons/icon-48.png', 'icons/icon-48.png'],
  ['../assets/icons/icon-128.png', 'icons/icon-128.png'],
  // Quelle liegt im UI-Ordner, im Bundle bleibt der Pfad wie im Manifest.
  ['ui/popup/index.html', 'popup/index.html'],
  ['ui/popup/style.css', 'popup/style.css'],
  ['ui/options/index.html', 'options/index.html'],
];

function copyStatic(out, name) {
  for (const [from, to] of staticFiles(name)) {
    const dest = join(out, to);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(src, from), dest);
  }
}

for (const name of targets) {
  const out = join(here, 'dist', name);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });

  const browserTarget = name === 'chrome' ? 'chrome116' : 'firefox127';

  await build({
    entryPoints,
    outdir: out,
    bundle: true,
    format: 'iife',
    target: [browserTarget],
    minify: true,
    sourcemap: false,
    logLevel: 'info',
    alias: {
      // kdbxweb-UMD externals: Node-'crypto' → WebCrypto-Stub; @xmldom/xmldom
      // wird als echtes Paket gebundelt (SW hat keinen DOMParser).
      crypto: join(here, '../core/src/shims/crypto-shim.ts'),
    },
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
    },
  });

  // Manifest-Transform: Chrome bekommt klassischen Service Worker (IIFE-Bundle),
  // Firefox eine Event-Page mit scripts[].
  const manifest = JSON.parse(readFileSync(join(here, `manifest.${name}.json`), 'utf8'));
  // Versionsabhängiger SW-Dateiname: Chromium cached Service-Worker-Skripte
  // im ScriptCache und lädt entpackte Extensions bei gleichem Dateinamen NICHT
  // neu (nicht mal nach Browser-Restart). Neue URL = neue Registrierung =
  // garantiert frischer Code nach jedem Version-Bump.
  const swName = `sw-${manifest.version}.js`;
  manifest.background =
    name === 'chrome' ? { service_worker: swName } : { scripts: ['background.js'] };
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
  if (name === 'chrome') copyFileSync(join(out, 'background.js'), join(out, swName));

  copyStatic(out, name);
  console.log(`✓ dist/${name} gebaut`);
}
