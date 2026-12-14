// Background work survives a reload as resumable history. Keys are never stored here (retry reads the
// current session or remembered key); interrupted work never restarts by itself.
const DB = 'podlingua-jobs', STORE = 'jobs', KEY = 'current';
let database;
function open() {
  if (!globalThis.indexedDB) return Promise.reject(new Error('IndexedDB unavailable'));
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => { request.result.onversionchange = () => { request.result.close(); database = undefined; }; resolve(request.result); };
    request.onerror = () => { database = undefined; reject(request.error); };
  });
}
async function run(mode, action) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode), request = action(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
}
const FIELDS = ['id', 'chain', 'episodeId', 'title', 'kind', 'status', 'error', 'code', 'requiredMB', 'resume'];
/** Persistable copy: secrets and transient progress are dropped. */
export const storable = job => ({...Object.fromEntries(FIELDS.filter(k => job[k] !== undefined).map(k => [k, job[k]])), config: job.config ? Object.fromEntries(Object.entries(job.config).filter(([k]) => k !== 'key')) : undefined});
/** Work that was running or waiting when the page closed comes back as stopped, never running. */
export function revive(rows) {
  const interrupted = new Set();
  return (Array.isArray(rows) ? rows : []).filter(j => j && typeof j.id === 'string' && typeof j.kind === 'string').map(job => {
    if (!['running', 'queued'].includes(job.status)) return {...job, progress: null, message: ''};
    const first = !interrupted.has(job.chain); interrupted.add(job.chain);
    return {...job, progress: null, message: '', status: first ? 'error' : 'cancelled', code: first ? 'INTERRUPTED' : job.code, error: first ? 'Stopped when Podlingua was closed. Resume to continue where it left off.' : job.error};
  });
}
export const loadJobs = async () => revive(await run('readonly', s => s.get(KEY)).catch(() => []));
export const saveJobs = jobs => run('readwrite', s => s.put(jobs.map(storable), KEY)).catch(() => {});
