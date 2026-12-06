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
# Hinweis: AMO lehnt RE-SIGNierung derselben Version teils ab → zuerst die
# Version in manifest.{chrome,firefox}.json hochziehen, dann ausführen.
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

VERSION="$(node -p "require('./packages/extension/manifest.firefox.json').version")"
OUT="release/kdbx-keychain-${VERSION}-firefox.xpi"

# 1) Bauen
BUILD_TARGET=firefox scripts/build-extension.sh

# 2) Signieren (unlisted = self-distribution, NICHT in AMO gelistet).
# Ausgabe bewusst ohne --verbose und in eine Logdatei: die Debug-Ausgabe
# von web-ext kann Request-Header mit dem API-Key enthalten.
ART="$(mktemp -d)"
trap 'rm -rf "$ART"' EXIT
web-ext sign \
  --source-dir packages/extension/dist/firefox \
  --artifacts-dir "$ART" \
  --channel unlisted \
  --api-key "${AMO_API_KEY:?AMO_API_KEY fehlt}" \
  --api-secret "${AMO_API_SECRET:?AMO_API_SECRET fehlt}"

SIGNED="$(find "$ART" -name '*.xpi' | head -1)"
[[ -n "$SIGNED" ]] || { echo "✗ Keine signierte XPI im Artifacts-Dir." >&2; exit 1; }

mkdir -p release
cp "$SIGNED" "$OUT"
echo "✓ Signiert: $OUT ($(wc -c < "$OUT") Bytes)"
echo "  → gh release upload release $OUT  (Rolltag \`release\`)"
echo "  → Pin in nixos-configuration/hosts/jannis/home.nix: URL + Hash, dann switchen"
