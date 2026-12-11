import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeWord, wordKey, review, dueWords, nextReviewLabel, isLearned, cloze, exportWords, mergeWords, INTERVAL_DAYS} from '../src/vocabulary.js';

const DAY = 86400000, now = 1e12;
const entry = extra => normalizeWord({word: 'Marché', source: 'fr', target: 'en', translation: 'market', context: 'On parle du marché du dimanche.', ...extra}, now);

test('saved words are validated and identified by folded word and language pair', () => {
  assert.equal(wordKey('  Marché! ', 'FR', 'en'), wordKey('marché', 'fr', 'en'));
  assert.notEqual(wordKey('marché', 'fr', 'en'), wordKey('marché', 'fr', 'de'));
  const e = entry({box: 99, at: -4, episodeId: 'x'.repeat(500), translation: 'm'.repeat(900)});
  assert.equal(e.box, INTERVAL_DAYS.length); assert.equal(e.at, 0); assert.equal(e.episodeId.length, 128); assert.equal(e.translation.length, 500);
  assert.equal(e.due, now);
  for (const bad of [{word: '', source: 'fr', target: 'en'}, {word: '…', source: 'fr', target: 'en'}, {word: 'a', source: 'auto!', target: 'en'}, {word: 'a', source: 'fr', target: ''}, null]) assert.equal(normalizeWord(bad), null);
});

test('spaced repetition: good climbs one box, easy two, again restarts in ten minutes', () => {
  let e = entry();
  e = review(e, 'good', now); assert.equal(e.box, 1); assert.equal(e.due, now + DAY);
  e = review(e, 'easy', now); assert.equal(e.box, 3); assert.equal(e.due, now + 7 * DAY);
  e = review(e, 'again', now); assert.deepEqual([e.box, e.due, e.lapses, e.reviews], [0, now + 600000, 1, 3]);
  for (let i = 0; i < 10; i++) e = review(e, 'good', now);
  assert.equal(e.box, INTERVAL_DAYS.length); assert.equal(isLearned(e), true); assert.equal(e.due, now + 90 * DAY);
  assert.equal(nextReviewLabel(e, now), 'Learned');
  assert.equal(nextReviewLabel(entry(), now), 'Due');
  assert.equal(nextReviewLabel({...entry(), due: now + 5 * 60000}, now), 'in 5 min');
  assert.equal(nextReviewLabel({...entry(), due: now + 3 * DAY}, now), 'in 3 d');
});

test('due cards come oldest first and respect the session limit', () => {
  const cards = [entry({word: 'a', due: now - 10}), entry({word: 'b', due: now + 10}), entry({word: 'c', due: now - 500}), entry({word: 'd', due: now})];
  assert.deepEqual(dueWords(cards, now).map(c => c.word), ['c', 'a', 'd']);
  assert.equal(dueWords(cards, now, 2).length, 2);
});

test('cloze blanks the word case-insensitively and leaves other sentences alone', () => {
  assert.equal(cloze('On parle du marché du dimanche.', 'Marché'), 'On parle du _____ du dimanche.');
  assert.equal(cloze('Rien ici.', 'marché'), 'Rien ici.');
});

test('exports: CSV escapes and neutralises formulas; Anki TSV keeps one note per line', () => {
  const rows = [entry({word: '=SUM(A1)', translation: 'say "hi", ok', context: 'line\nbreak\tand tab'})];
  const csv = exportWords(rows, 'csv');
  assert.ok(csv.startsWith('﻿Word,Translation'));
  assert.match(csv, /'=SUM\(A1\),"say ""hi"", ok",fr,en,"line\nbreak\tand tab"/);
  const anki = exportWords(rows, 'anki').split('\n');
  assert.equal(anki[2], '#columns:Front\tBack\tContext\tTags');
  assert.equal(anki[3], '=SUM(A1)\tsay "hi", ok\tline break and tab\tpodlingua fr-en');
  assert.equal(anki.length, 5);
  assert.throws(() => exportWords(rows, 'xls'));
});

test('restoring words keeps the copy with more review history and drops invalid rows', () => {
  const local = [review(review(entry(), 'good', now), 'good', now)];
  const merged = mergeWords(local, [{word: 'marché', source: 'fr', target: 'en', translation: 'older copy', reviews: 0}, {word: 'fraise', source: 'fr', target: 'en'}, {word: '', source: 'fr', target: 'en'}, 7], now);
  assert.equal(merged.length, 2);
  assert.equal(merged.find(w => w.id === wordKey('marché', 'fr', 'en')).reviews, 2);
  assert.equal(mergeWords([], [{...local[0], reviews: 9}], now)[0].reviews, 9);
});

test('library backups carry saved words; restoring validates them and old backups still load', async () => {
  const {createBackup, parseBackup} = await import('../src/library-services.js');
  const words = [entry(), {word: '<script>', source: 'nope!', target: 'en'}];
  const blob = await createBackup({episodes: [], subscriptions: [], state: {}, words});
  const restored = await parseBackup(new File([blob], 'backup.zip'));
  assert.equal(restored.words.length, 1);
  assert.equal(restored.words[0].word, 'Marché');
  const legacy = new File([JSON.stringify({format: 'podlingua', version: 1, episodes: [], subscriptions: [], state: {}})], 'old.json');
  assert.deepEqual((await parseBackup(legacy)).words, []);
});

test('line helpers: the line to hear, and previous/replay/next', async () => {
  const {lineIndexAt, lineToHear, stepLine} = await import('../src/study.js');
  const lines = [{start: 0, end: 2}, {start: 2.5, end: 4}, {start: 4, end: 6}];
  assert.deepEqual([-1, 0, 2.2, 2.5, 5, 99].map(t => lineIndexAt(lines, t)), [-1, 0, 0, 1, 2, 2]);
  assert.deepEqual([0, 1.99, 2.2, 3.97, 6].map(t => lineToHear(lines, t)), [0, 1, 1, 2, -1]);
  assert.equal(stepLine(lines, 1, -1, 2.8), 0, 'just started: go to the previous line');
  assert.equal(stepLine(lines, 1, -1, 4.2), 1, 'well into the line: restart it');
  assert.equal(stepLine(lines, 1, 0, 3), 1);
  assert.equal(stepLine(lines, 2, 1, 5), 2, 'clamped at the last line');
  assert.equal(stepLine(lines, -1, 1, 0), 1);
  assert.equal(stepLine([], 0, 1, 0), -1);
});

test('phrase search finds lines in originals and translations across transcripts', async () => {
  const {searchTranscripts} = await import('../src/core.js');
  const eps = [{id: 'a', title: 'A', doc: {segments: [{start: 1, text: 'On parle du Marché.', translation: 'We talk about the market.'}, {start: 3, text: 'Rien.'}]}}, {id: 'b', title: 'B'}, {id: 'c', title: 'C', doc: {segments: [{start: 9, text: 'Au marché !'}]}}];
  assert.deepEqual(searchTranscripts(eps, 'ma'), [], 'needs three characters');
  const hits = searchTranscripts(eps, 'marché');
  assert.deepEqual(hits.map(h => [h.id, h.start, h.side, h.at]), [['a', 1, 'text', 12], ['c', 9, 'text', 3]]);
  assert.equal(searchTranscripts(eps, 'the market')[0].side, 'translation');
  assert.equal(searchTranscripts(eps, 'marché', 1).length, 1);
});

test('discover uses the storefront where the listening language is spoken', async () => {
  const {storeForLanguage} = await import('../src/discovery-extra.js');
  assert.deepEqual(['fr', 'pt-BR', 'zh-TW', 'zh', 'auto', '', 'xx'].map(storeForLanguage), ['FR', 'BR', 'TW', 'CN', '', '', '']);
});

test('listening streak counts consecutive days and survives until the end of today', async () => {
  const {listeningStreak} = await import('../src/parity.js');
  const day = n => new Date(Date.UTC(2026, 11, n)).toISOString().slice(0, 10), now = Date.UTC(2026, 11, 11, 12);
  const streak = daily => listeningStreak(daily, now);
  assert.equal(streak([{day: day(9), seconds: 5}, {day: day(10), seconds: 9}, {day: day(11), seconds: 1}]), 3);
  assert.equal(streak([{day: day(9), seconds: 5}, {day: day(10), seconds: 9}]), 2, 'today not played yet');
  assert.equal(streak([{day: day(8), seconds: 5}]), 0);
});
