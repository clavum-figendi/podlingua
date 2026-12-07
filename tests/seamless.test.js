import test from 'node:test';
import assert from 'node:assert/strict';
import {chunkPCM, translate, transcribe, waitOutRateLimits, maxBatchSegments} from '../src/engines.js';
import {executeInference} from '../src/inference-worker.js';

const direct = {run: async (url, work) => work()};
const llm = {provider: 'openai', model: 'fixture', key: 'fixture', allowCloud: true, source: 'en', target: 'fr'};
const chat = texts => Response.json({choices: [{message: {content: JSON.stringify(texts)}}]});
const sentTexts = init => JSON.parse(JSON.parse(init.body).messages.at(-1).content);

test('chunk boundaries move to the quietest moment before the limit instead of cutting through speech', () => {
  const pcm = new Float32Array(16000 * 70).fill(0.5);
  pcm.fill(0, 16000 * 27, 16000 * 27.3);
  const chunks = chunkPCM(pcm, 30);
  assert.ok(chunks[1].offset >= 27.05 && chunks[1].offset <= 27.25, `cut at ${chunks[1].offset} is inside the pause`);
  assert.ok(chunks.every(c => c.pcm.length <= 30 * 16000));
  assert.equal(chunks.reduce((n, c) => n + c.pcm.length, 0), pcm.length);
});

test('language-model translation packs many short lines per request, so free daily request caps last', async () => {
  const original = globalThis.fetch, sizes = [];
  globalThis.fetch = async (url, init) => { const texts = sentTexts(init); sizes.push(texts.length); return chat(texts.map(t => 'fr ' + t)); };
  try {
    const segments = Array.from({length: 100}, (_, i) => ({start: i, end: i + 1, text: 'Short line ' + i}));
    const out = await translate({language: 'en', segments}, llm, {scheduler: direct});
    assert.deepEqual(sizes, [64, 36]);
    assert.equal(out.segments[99].translation, 'fr Short line 99');
    assert.equal(maxBatchSegments({provider: 'mymemory'}), 1);
    assert.equal(maxBatchSegments({provider: 'deepl'}), 8);
  } finally { globalThis.fetch = original; }
});

test('a batch whose line count comes back wrong is re-sent in halves instead of failing the episode', async () => {
  const original = globalThis.fetch, sizes = [];
  globalThis.fetch = async (url, init) => {
    const texts = sentTexts(init); sizes.push(texts.length);
    return chat(texts.length > 2 ? texts.slice(1) : texts.map(t => 'fr ' + t));
  };
  try {
    const segments = Array.from({length: 4}, (_, i) => ({start: i, end: i + 1, text: 'Line ' + i}));
    const out = await translate({language: 'en', segments}, llm, {scheduler: direct});
    assert.deepEqual(sizes, [4, 2, 2]);
    assert.deepEqual(out.segments.map(s => s.translation), ['fr Line 0', 'fr Line 1', 'fr Line 2', 'fr Line 3']);
  } finally { globalThis.fetch = original; }
});

test('rate-limit waits honour Retry-After, back off when it is missing, and give up on long waits', async () => {
  const limited = extra => Object.assign(new Error('limited'), {status: 429, ...extra});
  let attempts = 0, slept = 0;
  const sleep = async () => { slept++; };
  assert.equal(await waitOutRateLimits(async () => { if (++attempts < 3) throw limited({retryAfterSeconds: 2}); return 'ok'; }, 'X', undefined, undefined, {sleep}), 'ok');
  assert.equal(slept, 4);
  slept = 0; attempts = 0;
  await waitOutRateLimits(async () => { if (++attempts < 2) throw limited(); return 'ok'; }, 'X', undefined, undefined, {sleep});
  assert.equal(slept, 15);
  await assert.rejects(waitOutRateLimits(async () => { throw limited({retryAfterSeconds: 3600}); }, 'X', undefined, undefined, {sleep: async () => assert.fail('waited')}), /limited/);
  await assert.rejects(waitOutRateLimits(async () => { throw Object.assign(new Error('bad'), {status: 500}); }, 'X', undefined, undefined, {sleep: async () => assert.fail('waited')}), /bad/);
  await assert.rejects(waitOutRateLimits(async () => { throw limited({retryAfterSeconds: 1}); }, 'X', undefined, undefined, {sleep, attempts: 0}), /limited/);
});

test('Whisper language identification pools language-token scores instead of defaulting to English', async () => {
  class LogitsProcessor { constructor() { const f = (...a) => this._call(...a); Object.setPrototypeOf(f, new.target.prototype); return f; } }
  class LogitsProcessorList { constructor() { this.items = []; } push(p) { this.items.push(p); } }
  const vocab = 10, langToId = {'<|en|>': 3, '<|fr|>': 4, '<|de|>': 5};
  let generated;
  const pipe = Object.assign(async () => assert.fail('must not transcribe'), {
    processor: async pcm => ({input_features: pcm}),
    model: {generation_config: {lang_to_id: langToId, decoder_start_token_id: 1}, async generate(options) {
      generated = options;
      const row = new Float32Array(vocab).fill(0); row[2] = 9; row[3] = 1; row[4] = 3; row[5] = 0;
      for (const p of options.logits_processor.items) p([[1]], [{data: row}]);
      assert.equal(row[2], -Infinity, 'non-language tokens are masked');
      return [[1, 4]];
    }},
  });
  const out = await executeInference({task: 'detect', model: 'Xenova/whisper-tiny', pcm: new Float32Array(16000)}, {pipelineFactory: async () => pipe, logitsTools: {LogitsProcessor, LogitsProcessorList}});
  assert.deepEqual(generated.decoder_input_ids, [1]);
  assert.equal(generated.max_new_tokens, 1);
  const best = Object.entries(out.scores).sort((a, b) => b[1] - a[1])[0][0];
  assert.equal(best, 'fr');
  assert.ok(Math.abs(Object.values(out.scores).reduce((s, v) => s + Math.exp(v), 0) - 1) < 1e-6);
});

test('on-device translation uses the browser built-in translator when it supports the pair (no model download)', async () => {
  const created = [];
  globalThis.Translator = {
    availability: async ({sourceLanguage, targetLanguage}) => sourceLanguage === 'fr' && targetLanguage === 'zh-Hant' ? 'available' : 'unavailable',
    create: async options => { created.push(options); return {translate: async text => `[${options.targetLanguage}] ${text}`, destroy() { created.at(-1).destroyed = true; }}; },
  };
  try {
    const doc = {language: 'fr', segments: [{start: 0, end: 1, text: 'Bonjour'}, {start: 1, end: 2, text: ' '}]};
    const out = await translate(doc, {provider: 'local', model: 'Xenova/m2m100_418M', autoModel: true, allowDownload: true, source: 'auto', target: 'zh-TW'});
    assert.equal(out.translationModel, 'browser');
    assert.deepEqual(out.segments.map(s => s.translation), ['[zh-Hant] Bonjour', ' ']);
    assert.equal(created.length, 1);
    assert.equal(created[0].destroyed, true);
  } finally { delete globalThis.Translator; }
});

test('unknown transcript language is identified from the text before on-device translation', async () => {
  globalThis.LanguageDetector = {availability: async () => 'available', create: async () => ({detect: async () => [{detectedLanguage: 'fr', confidence: 0.97}], destroy() {}})};
  globalThis.Translator = {availability: async ({sourceLanguage}) => sourceLanguage === 'fr' ? 'available' : 'unavailable', create: async () => ({translate: async t => 'en ' + t, destroy() {}})};
  try {
    const out = await translate({language: 'unknown', segments: [{start: 0, end: 1, text: 'Merci beaucoup'}]}, {provider: 'local', model: 'auto', autoModel: true, allowDownload: true, source: 'auto', target: 'en'});
    assert.equal(out.language, 'fr');
    assert.equal(out.segments[0].translation, 'en Merci beaucoup');
  } finally { delete globalThis.LanguageDetector; delete globalThis.Translator; }
});

test('hosted transcription keeps finished chunks: Resume sends only the remaining audio', async () => {
  const original = globalThis.fetch, originalContext = globalThis.AudioContext, seconds = 1210;
  globalThis.AudioContext = class { async decodeAudioData() { return {sampleRate: 16000, numberOfChannels: 1, length: 16000 * seconds, getChannelData: () => new Float32Array(16000 * seconds)}; } async close() {} };
  let calls = 0, checkpoint;
  globalThis.fetch = async () => { calls++; return calls === 2 ? Response.json({}, {status: 503}) : Response.json({language: 'dutch', segments: [{start: 0, end: 1, text: 'Hallo'}]}); };
  const config = {provider: 'groq', model: 'whisper-large-v3-turbo', key: 'fixture', allowCloud: true, source: 'auto', endpoint: 'https://api.groq.com/openai/v1'};
  try {
    const audio = new Blob(['x']);
    await assert.rejects(transcribe(audio, config, {scheduler: direct, onCheckpoint: c => { checkpoint = c; }}), /503/);
    assert.equal(checkpoint.next, 1);
    assert.equal(checkpoint.language, 'nl');
    const out = await transcribe(audio, config, {scheduler: direct, resume: checkpoint});
    assert.equal(calls, 4);
    assert.deepEqual(out.segments.map(s => s.start), [0, 600, 1200]);
    assert.equal(out.language, 'nl');
    await assert.rejects(transcribe(audio, {...config, model: 'other'}, {scheduler: direct, resume: checkpoint}), /changed/);
  } finally { globalThis.fetch = original; globalThis.AudioContext = originalContext; }
});
