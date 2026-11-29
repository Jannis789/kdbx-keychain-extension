/**
 * Dropbox-App der Extension (ADR-007) — derselbe Weg wie bei Tusk:
 * der App-Key steckt im Build (`static_data.dropbox.client_id`), der Nutzer
 * trägt nichts ein und macht nur einen Klick.
 *
 * Der Key ist **kein Secret** (öffentlicher client_id; der implizite Grant
 * kennt kein client_secret). Ein Host-Deploy kann ihn über
 * `chrome.storage.managed` überschreiben (s. credentials.ts, ADR-012).
 */
export const DEFAULT_DROPBOX_APP_KEY = 'l1nwsr8i2rpbzmk';
