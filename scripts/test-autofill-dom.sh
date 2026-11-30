#!/usr/bin/env bash
# Ende-zu-Ende-Test des Content-Scripts (ADR-006) in echtem Firefox.
#
# Warum nicht Unit-Test: die Fragen sind DOM-Fragen — existiert das Feld erst
# nach 700 ms (Twitch), tauscht der Flow den DOM aus (Google Schritt 2), ist das
# Passwortfeld eine aria-hidden-Falle, und kommt der Wert als input-Event an
# (React)? Das lässt sich nur im Browser beantworten.
#
# Die Seiten in packages/extension/test/autofill/ sind Nachbauten der echten
# Flows (Google mit den echten Feld-Attributen), harness.js emuliert die
# Background-Seite. Ergebnisse kommen über console.log → stdout
# (`devtools.console.stdout.content`).
#
# Aufruf: FIREFOX=/pfad/zu/firefox bash scripts/test-autofill-dom.sh
#   (nix-shell -p nodejs python3 firefox --run ... — oder FIREFOX setzen)
set -euo pipefail
cd "$(dirname "$0")/.."

FIREFOX=${FIREFOX:-firefox}
DIR=packages/extension/test/autofill

BUILT=packages/extension/dist/firefox/content.js
if [[ ! -f $BUILT ]]; then
  echo "✗ $BUILT fehlt — erst 'node packages/extension/build.mjs firefox' bauen"
  exit 1
fi
cp "$BUILT" "$DIR/content.js"

# Port 0 = freien Port nehmen (8123 ist gern schon belegt); der Server nennt ihn.
# -u: ohne TTY ist stdout gepuffert — die Port-Zeile käme sonst nie an.
python3 -u -m http.server 0 --bind 127.0.0.1 --directory "$DIR" >/tmp/autofill-http.log 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null || true' EXIT
sleep 0.7
PORT=$(grep -o 'port [0-9]*' /tmp/autofill-http.log | grep -o '[0-9]*' | head -1 || true)
if [[ -z ${PORT:-} ]]; then
  echo "✗ lokaler HTTP-Server nicht gestartet:"; cat /tmp/autofill-http.log; exit 1
fi
echo "Fixture-Server: http://127.0.0.1:$PORT/"

fail=0
run() { # run <scenario> <seite>
  local scenario=$1 page=$2 out profile
  profile=$(mktemp -d)
  echo 'user_pref("devtools.console.stdout.content", true);' >"$profile/user.js"
  echo "── $scenario ($page)"
  out=$(timeout 30 "$FIREFOX" --headless --no-remote --profile "$profile" \
    "http://127.0.0.1:$PORT/$page?scenario=$scenario" 2>&1 | grep -o '\[autofill\].*' || true)
  rm -rf "$profile"
  echo "$out" | sed 's/^/   /'
  if echo "$out" | grep -q 'FAIL'; then fail=1; fi
  if ! echo "$out" | grep -q 'SUMMARY'; then
    echo "   ✗ kein SUMMARY — Szenario lief nicht durch"
    fail=1
  fi
}

run google-identity google-identifier.html
run google-nav google-identifier.html
run typed google-identifier.html
run twitch twitch-login.html
run youtube-modal youtube-signin.html
run authelia-otp authelia-2fa.html
run otp-split otp-split.html
run google-totp google-totp.html

if [[ $fail -ne 0 ]]; then
  echo "✗ Autofill-DOM-Test fehlgeschlagen"
  exit 1
fi
echo "✓ Autofill-DOM-Test grün (Szenarien: google-identity, google-nav, twitch, youtube-modal, authelia-otp, otp-split, google-totp)"
