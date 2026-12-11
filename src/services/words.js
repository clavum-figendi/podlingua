// Saved words live in their own small IndexedDB database and are mirrored in memory for rendering.
import {normalizeWord, review as schedule, mergeWords, wordKey, MAX_WORDS} from '../vocabulary.js';

const DB = 'podlingua-words', STORE = 'words';
let database, loaded = false;
export const words = [];
let index = new Map(), revision = 0;
const listeners = new Set();
export const onWords = fn => (listeners.add(fn), () => listeners.delete(fn));
/** Changes whenever the set of saved words changes (transcript highlighting keys its cache on it). */
export const wordsRevision = () => revision;
const emit = () => { revision++; index = new Map(words.map(w => [w.id, w])); for (const fn of listeners) fn(words); };

function open() {
  if (!globalThis.indexedDB) return Promise.reject(new Error('IndexedDB is unavailable. Saved words need browser storage.'));
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, {keyPath: 'id'});
    request.onsuccess = () => { request.result.onversionchange = () => { request.result.close(); database = undefined; }; resolve(request.result); };
    request.onerror = () => { database = undefined; reject(new Error('Could not open saved words. Check browser storage permissions.')); };
  });
}
async function tx(mode, action) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode), request = action(t.objectStore(STORE));
    t.oncomplete = () => resolve(request?.result);
    t.onabort = t.onerror = () => reject(new Error(t.error?.name === 'QuotaExceededError' ? 'Browser storage is full. Words were not saved.' : 'Saved words could not be written.'));
  });
}

export async function loadWords() {
  const rows = (await tx('readonly', s => s.getAll())).map(r => normalizeWord(r)).filter(Boolean).sort((a, b) => b.createdAt - a.createdAt);
  words.splice(0, words.length, ...rows);
  loaded = true;
  emit();
  return words;
}
const ready = () => loaded ? Promise.resolve() : loadWords();

export const findWord = (word, source, target) => index.get(wordKey(word, source, target));
/** True when this exact word form is saved for the language (any reading language). */
export function savedForms(source) {
  const forms = new Set();
  for (const w of words) if (w.source === source) forms.add(w.word.toLocaleLowerCase());
  return forms;
}

export async function saveWord(input) {
  await ready();
  const entry = normalizeWord(input);
  if (!entry) throw new Error('This word cannot be saved: its language is unknown. Choose the spoken language first.');
  const old = index.get(entry.id);
  if (!old && words.length >= MAX_WORDS) throw new Error('The word list is full. Remove words you already know.');
  // Saving again refreshes translation and context but keeps review progress.
  const merged = old ? {...entry, createdAt: old.createdAt, box: old.box, due: old.due, reviews: old.reviews, lapses: old.lapses} : entry;
  await tx('readwrite', s => s.put(merged));
  if (old) words[words.indexOf(old)] = merged; else words.unshift(merged);
  emit();
  return merged;
}
export async function removeWord(id) {
  await ready();
  await tx('readwrite', s => s.delete(id));
  const at = words.findIndex(w => w.id === id);
  if (at >= 0) { words.splice(at, 1); emit(); }
}
export async function reviewWord(id, grade) {
  await ready();
  const old = index.get(id);
  if (!old) return null;
  const next = schedule(old, grade);
  await tx('readwrite', s => s.put(next));
  words[words.indexOf(old)] = next;
  emit();
  return next;
}
/** Restores words from a backup without discarding local review history. */
export async function importWords(incoming) {
  await ready();
  const merged = mergeWords(words, incoming);
  await tx('readwrite', s => { let last; for (const w of merged) last = s.put(w); return last; });
  words.splice(0, words.length, ...merged.sort((a, b) => b.createdAt - a.createdAt));
  emit();
  return merged.length;
}
export async function clearWords() { await tx('readwrite', s => s.clear()); words.length = 0; emit(); }
