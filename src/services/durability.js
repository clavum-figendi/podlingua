// Browsers may evict site storage (low disk, or Safari after weeks without visits unless installed).
// Ask for persistent storage as soon as the library holds something worth keeping, and if the browser
// says no, remind about backups — at most once a month, never on the first visit.
// UI is imported lazily so this module (and the job queue using it) loads without a DOM.
const toast = async (...args) => (await import('../ui/feedback.js')).toast(...args);

const REMINDED = 'podlingua-backup-reminded', BACKED_UP = 'podlingua-last-backup', FIRST_USE = 'podlingua-first-use', DAY = 86400000, MONTH = 30 * DAY;
const read = key => { try { return Number(localStorage.getItem(key)) || 0; } catch { return 0; } };
const write = (key, value) => { try { localStorage.setItem(key, String(value)); } catch { /* Storage unavailable. */ } };
export const noteBackup = (now = Date.now()) => write(BACKED_UP, now);

/** Returns true when storage is (now) persistent. Safe to call often; the browser decides silently or asks once. */
export async function ensurePersistent({storage = globalThis.navigator?.storage, now = Date.now(), remind = toast} = {}) {
  if (!storage?.persist) return false;
  try {
    if (await storage.persisted?.() || await storage.persist()) return true;
  } catch { /* Treated as not persistent. */ }
  const firstUse = read(FIRST_USE) || (write(FIRST_USE, now), now);
  if (now - firstUse > 3 * DAY && now - read(REMINDED) > MONTH && now - read(BACKED_UP) > MONTH) {
    write(REMINDED, now);
    remind('This browser may clear Podlingua’s library when space runs low or after weeks unused. Install the app, or export a backup now and then.', {action: {label: 'Back up', run: () => { location.hash = '#/settings'; }}, timeout: 15000});
  }
  return false;
}
