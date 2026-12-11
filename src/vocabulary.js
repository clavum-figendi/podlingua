// Saved words: pure rules (validation, spaced repetition, export). No DOM or storage.
const DAY = 86400000;
/** Leitner boxes: days until the next review after a correct answer from each box. */
export const INTERVAL_DAYS = [1, 3, 7, 16, 35, 90];
export const MAX_WORDS = 20000;
const text = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const lang = value => /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/i.test(value || '') ? String(value) : '';
const fold = value => String(value).normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Stable identity: the same word in the same language pair is one card, whatever its capitalisation. */
export const wordKey = (word, source, target) => `${fold(word)}|${String(source || '').toLowerCase()}|${String(target || '').toLowerCase()}`;

/** Validates untrusted input (UI or backup); returns null when it is not a usable entry. */
export function normalizeWord(input, now = Date.now()) {
  const word = text(input?.word, 200), source = lang(input?.source), target = lang(input?.target);
  if (!word || !fold(word) || !source || !target) return null;
  const number = (value, min, max, fallback) => Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
  const createdAt = number(input.createdAt, 0, 1e15, now);
  return {
    id: wordKey(word, source, target), word, source, target,
    translation: text(input.translation, 500), context: text(input.context, 1000), contextTranslation: text(input.contextTranslation, 1000),
    episodeId: text(input.episodeId, 128), episodeTitle: text(input.episodeTitle, 300), at: number(input.at, 0, 1e7, 0),
    createdAt, box: Math.round(number(input.box, 0, INTERVAL_DAYS.length, 0)), due: number(input.due, 0, 1e15, createdAt),
    reviews: Math.round(number(input.reviews, 0, 1e6, 0)), lapses: Math.round(number(input.lapses, 0, 1e6, 0)),
  };
}

/** Next state after a review. again: back to the start, shown again in ten minutes; good: one box up; easy: two. */
export function review(entry, grade, now = Date.now()) {
  const reviews = (entry.reviews || 0) + 1;
  if (grade === 'again') return {...entry, box: 0, due: now + 10 * 60000, reviews, lapses: (entry.lapses || 0) + 1};
  const box = Math.min(INTERVAL_DAYS.length, (entry.box || 0) + (grade === 'easy' ? 2 : 1));
  return {...entry, box, due: now + INTERVAL_DAYS[box - 1] * DAY, reviews};
}
export const isDue = (entry, now = Date.now()) => entry.due <= now;
export const isLearned = entry => entry.box >= INTERVAL_DAYS.length;
/** Cards to study now: overdue first, oldest due date first. */
export const dueWords = (entries, now = Date.now(), limit = 50) => entries.filter(e => isDue(e, now)).sort((a, b) => a.due - b.due || a.createdAt - b.createdAt).slice(0, limit);
export function nextReviewLabel(entry, now = Date.now()) {
  if (isLearned(entry) && !isDue(entry, now)) return 'Learned';
  const ms = entry.due - now;
  if (ms <= 0) return 'Due';
  if (ms < 3600000) return `in ${Math.max(1, Math.round(ms / 60000))} min`;
  if (ms < DAY - 1800000) return `in ${Math.round(ms / 3600000)} h`;
  return `in ${Math.max(1, Math.round(ms / DAY))} d`;
}

/** Sentence with the saved word replaced by a blank, for recall practice; unchanged when the word is not found. */
export function cloze(context, word) {
  const at = context.toLocaleLowerCase().indexOf(word.toLocaleLowerCase());
  return at < 0 ? context : context.slice(0, at) + '_____' + context.slice(at + word.length);
}

const csvCell = value => /[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
const tsvCell = value => String(value).replace(/[\t\r\n]+/g, ' ');
// Spreadsheet formula injection: a leading = + - @ is neutralised with an apostrophe.
const inert = value => /^[=+\-@]/.test(value) ? `'${value}` : value;
/** csv: spreadsheet with a header row. anki: tab-separated Front/Back/Context/Tags, importable as Basic notes. */
export function exportWords(entries, format) {
  if (format === 'anki') {
    return ['#separator:tab', '#html:false', '#columns:Front\tBack\tContext\tTags', ...entries.map(e =>
      [e.word, e.translation, [e.context, e.contextTranslation].filter(Boolean).join(' — '), `podlingua ${e.source}-${e.target}`].map(tsvCell).join('\t'))].join('\n') + '\n';
  }
  if (format !== 'csv') throw new Error('Unsupported word export format.');
  return '﻿' + [['Word', 'Translation', 'Language', 'Translated into', 'Sentence', 'Sentence translation', 'Episode', 'Saved'],
    ...entries.map(e => [e.word, e.translation, e.source, e.target, e.context, e.contextTranslation, e.episodeTitle, new Date(e.createdAt).toISOString().slice(0, 10)])]
    .map(row => row.map(v => csvCell(inert(String(v ?? '')))).join(',')).join('\r\n') + '\r\n';
}

/** Merges validated entries by id, keeping whichever copy has more review history (then the newer one). */
export function mergeWords(current, incoming, now = Date.now()) {
  const byId = new Map(current.map(e => [e.id, e]));
  for (const raw of Array.isArray(incoming) ? incoming.slice(0, MAX_WORDS) : []) {
    const entry = normalizeWord(raw, now);
    if (!entry) continue;
    const old = byId.get(entry.id);
    if (!old || entry.reviews > old.reviews || (entry.reviews === old.reviews && entry.createdAt > old.createdAt)) byId.set(entry.id, entry);
  }
  return [...byId.values()].slice(0, MAX_WORDS);
}
