// Detects that a newer Podlingua was deployed while this tab stayed open, and offers a reload instead of
// letting on-demand chunks or workers fail with cryptic errors.
import {toast} from '../ui/feedback.js';

const entry = () => document.querySelector('script[type="module"][src*="/assets/"]')?.src || '';
const loaded = entry();
let offered = false, lastCheck = 0;
const STALE_IMPORT = /dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS/i;
export const looksLikeStaleAsset = error => STALE_IMPORT.test(String(error?.message ?? error ?? ''));

/** Compares this tab's entry script with the deployed index.html; offers a reload once when they differ. */
export async function checkForUpdate({fetchFn = fetch} = {}) {
  if (offered || !loaded) return offered;
  lastCheck = Date.now();
  try {
    // A query string bypasses the opt-in offline cache, which would answer with the old shell.
    const html = await (await fetchFn(`${location.pathname}?update-check=${Date.now()}`, {cache: 'no-store', credentials: 'same-origin'})).text();
    const src = /<script[^>]+type="module"[^>]+src="([^"]+)"/.exec(html)?.[1];
    if (src && new URL(src, location.href).href !== loaded) {
      offered = true;
      toast('A new version of Podlingua is available. Reload to use it — saved work and progress are kept.', {action: {label: 'Reload', run: () => location.reload()}, timeout: 10 * 60000});
    }
  } catch { /* Offline: nothing to compare against. */ }
  return offered;
}

window.addEventListener('vite:preloadError', () => { checkForUpdate(); });
window.addEventListener('podlingua:asset-error', () => { checkForUpdate(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && Date.now() - lastCheck > 30 * 60000) checkForUpdate(); });
