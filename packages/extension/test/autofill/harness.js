/**
 * Test-Harness fürs Content-Script (ADR-006) — läuft in echtem Firefox gegen
 * lokale Nachbauten der Login-Flows (http://127.0.0.1, echte Timer).
 *
 * Emuliert die Background-Seite: `chrome.runtime.onMessage`-Stub, `fill()` löst
 * den registrierten Listener aus (wie chrome.tabs.sendMessage). Für den
 * Navigations-Fall übernimmt `sessionStorage` die Rolle von storage.session.
 *
 * Ergebnisse gehen über console.log raus; der Runner (scripts/test-autofill-dom.sh)
 * liest sie aus dem stdout des headless Browser (`devtools.console.stdout.content`).
 */
(() => {
  let listener = null;
  window.chrome = {
    runtime: {
      lastError: undefined,
      onMessage: { addListener: (fn) => { listener = fn; } },
    },
  };

  const fails = [];
  const log = (...parts) => console.log(`[autofill] ${parts.join(' ')}`);
  const scenario = new URLSearchParams(location.search).get('scenario') ?? '?';

  const check = (name, ok, detail) => {
    if (!ok) fails.push(name);
    log(ok ? 'PASS' : 'FAIL', `${scenario}:${name}`, detail === undefined ? '' : JSON.stringify(detail));
  };

  const summary = () => {
    log('SUMMARY', scenario, `fails=${fails.length}`);
  };

  window.__kdbx = {
    log,
    check,
    summary,
    scenario,
    /** Fill auslösen — synchron, wie ein echter sendMessage-Roundtrip im DOM. */
    fill: (values) => {
      let out = null;
      listener({ type: 'FILL_INTO_DOM', ...values }, {}, (r) => { out = r; });
      return out;
    },
    val: (selector) => document.querySelector(selector)?.value ?? '(fehlt)',
    /** sessionStorage als "storage.session" des Backgrounds (ein Tab, Navigation). */
    store: {
      get: (k) => JSON.parse(sessionStorage.getItem(k) ?? 'null'),
      set: (k, v) => sessionStorage.setItem(k, JSON.stringify(v)),
      clear: (k) => sessionStorage.removeItem(k),
    },
    after: (ms, fn) => window.setTimeout(fn, ms),
  };
})();
