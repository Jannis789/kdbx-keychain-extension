#!/usr/bin/env bash
# Signiert die Firefox-Extension per AMO (unlisted self-distribution) —
# nötig, weil Firefox-Release KEINE unsignden XPIs per Enterprise-Policy
# installiert (empirisch: ERROR_SIGNEDSTATE_REQUIRED, Nov 2026).
#
#   Env-Quelle:  /run/agenix/amo-sign-env  (export AMO_API_KEY=… / AMO_API_SECRET=…)
#   Ziel:        release/kdbx-keychain-<version>-firefox.xpi  (signiert)
#
# Weiter geht es mit dem GitHub-Release (Rolltag `release`, Assets aus
# release/): den Pin in nixos-configuration hosts/jannis/home.nix (URL +
# Hash) anfassen und schalten — siehe docs/ROADMAP.md.
#
# Hinweis: AMO lehnt RE-SIGNierung derselben Version ab → zuerst die
# Version in manifest.{chrome,firefox}.json hochziehen, dann ausführen.
#
# Zeitlimit überschritten: web-ext merkt sich die Upload-UUID im Quell-
# ordner (dist/firefox/.amo-upload-uuid). Solange die Marke liegt, ist die
# Version bei AMO schon eingereicht — dieses Script baut dann NICHT neu
# (der Bau würde die Marke löschen und einen Zweit-Upload auslösen), sondern
# holt nur die signierte XPI. Also einfach erneut aufrufen. Zeitlimits für
# den ersten Versuch: WEB_EXT_TIMEOUT_MS (Validierung),
# WEB_EXT_APPROVAL_TIMEOUT_MS (Freigabe).
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ ! -r /run/agenix/amo-sign-env ]]; then
  echo "✗ /run/agenix/amo-sign-env fehlt — erst agenix-Secret befüllen (AMO_API_KEY/AMO_API_SECRET)." >&2
  exit 1
fi
# shellcheck disable=SC1091
source /run/agenix/amo-sign-env

command -v web-ext >/dev/null || {
  # devDep im Workspace?
  if [[ -x node_modules/.bin/web-ext ]]; then
    PATH="$PWD/node_modules/.bin:$PATH"
  else
    echo "web-ext fehlt — npm ci im Workspace oder nix develop." >&2
    exit 1
  fi
}

SRC=packages/extension/dist/firefox
MANIFEST=packages/extension/manifest.firefox.json
VERSION="$(node -p "require('./$MANIFEST').version")"
ADDON_ID="$(node -p "require('./$MANIFEST').browser_specific_settings.gecko.id")"
OUT="release/kdbx-keychain-${VERSION}-firefox.xpi"
mkdir -p release

if [[ -f "$SRC/.amo-upload-uuid" ]]; then
  # Ein erneutes Einreichen lehnt AMO ab („This upload has already been
  # submitted“) — nur die freigegebene Datei abholen. Meldet AMO 404, war
  # der Upload noch keine Version: Marke löschen und erneut aufrufen.
  echo "→ Version $VERSION ist bei AMO bereits eingereicht: hole die signierte XPI"
  node scripts/amo-fetch-signed.mjs "$ADDON_ID" "$VERSION" "$OUT"
  rm -f "$SRC/.amo-upload-uuid"
  echo "✓ Signiert: $OUT ($(wc -c < "$OUT") Bytes)"
  exit 0
fi

# 1) Bauen
BUILD_TARGET=firefox scripts/build-extension.sh

# 2) Signieren (unlisted = self-distribution, NICHT in AMO gelistet).
# Ausgabe bewusst ohne --verbose und in eine Logdatei: die Debug-Ausgabe
# von web-ext kann Request-Header mit dem API-Key enthalten.
ART="$(mktemp -d)"
trap 'rm -rf "$ART"' EXIT
web-ext sign \
  --source-dir "$SRC" \
  --artifacts-dir "$ART" \
  --channel unlisted \
  --timeout "${WEB_EXT_TIMEOUT_MS:-300000}" \
  --approval-timeout "${WEB_EXT_APPROVAL_TIMEOUT_MS:-1800000}" \
  --api-key "${AMO_API_KEY:?AMO_API_KEY fehlt}" \
  --api-secret "${AMO_API_SECRET:?AMO_API_SECRET fehlt}"

SIGNED="$(find "$ART" -name '*.xpi' | head -1)"
[[ -n "$SIGNED" ]] || { echo "✗ Keine signierte XPI im Artifacts-Dir." >&2; exit 1; }

rm -f "$SRC/.amo-upload-uuid"
cp "$SIGNED" "$OUT"
echo "✓ Signiert: $OUT ($(wc -c < "$OUT") Bytes)"
echo "  → gh release upload release $OUT  (Rolltag \`release\`)"
echo "  → Pin in nixos-configuration/hosts/jannis/home.nix: URL + Hash, dann switchen"
