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

test('Whisper prefers WebGPU (fp16 when supported) and falls back to WebAssembly when the GPU fails', async () => {
  assert.deepEqual(await (await import('../src/inference-worker.js')).gpuPlan({requestAdapter: async () => ({features: new Set(['shader-f16'])})}), {device: 'webgpu', dtype: {encoder_model: 'fp16', decoder_model_merged: 'fp16'}});
  assert.equal((await (await import('../src/inference-worker.js')).gpuPlan({requestAdapter: async () => ({features: new Set()})})).dtype.decoder_model_merged, 'q4');
  assert.equal(await (await import('../src/inference-worker.js')).gpuPlan(undefined), null);
  const loads = [];
  const factory = async (task, model, options) => {
    loads.push(options.device);
    if (options.device === 'webgpu') return Object.assign(async () => { throw new Error('GPU device lost'); }, {dispose() {}});
    return async () => ({chunks: [{timestamp: [0, 1], text: 'Bonjour'}]});
  };
  const out = await executeInference({task: 'asr', model: 'Xenova/whisper-base', pcm: new Float32Array(16000), source: 'fr'}, {pipelineFactory: factory, gpu: {device: 'webgpu', dtype: 'fp16'}});
  assert.equal(out.chunks[0].text, 'Bonjour');
  assert.deepEqual(loads, ['webgpu', 'wasm']);
  loads.length = 0;
  await executeInference({task: 'asr', model: 'Xenova/whisper-tiny', pcm: new Float32Array(16000), source: 'fr'}, {pipelineFactory: async (t, m, o) => { loads.push(o.device); if (o.device === 'webgpu') throw new Error('missing fp16 weights offline'); return async () => ({chunks: []}); }, gpu: {device: 'webgpu', dtype: 'fp16'}});
  assert.deepEqual(loads, ['webgpu', 'wasm']);
});

test('Puter (signed-in, no key) translates with chat and transcribes five-minute pieces into timed, speaker-labelled lines', async () => {
  const {wordsToSegments} = await import('../src/engines.js');
  const lines = wordsToSegments([{text: 'Hello', start: 0, end: 0.4, speaker: 'spk:0'}, {text: 'there.', start: 0.5, end: 0.9, speaker: 'spk:0'}, {text: 'Hi!', start: 1.3, end: 1.6, speaker: 'spk:1'}, {text: 'Later', start: 4, end: 4.4, speaker: 'spk:1'}], 10);
  assert.deepEqual(lines.map(l => [l.text, l.start, l.speaker]), [['Hello there.', 10, '0'], ['Hi!', 11.3, '1'], ['Later', 14, '1']]);
  const chats = [], audio = [];
  const puter = {ai: {
    chat: async (messages, test, options) => { chats.push({messages, options}); return {message: {content: JSON.stringify(JSON.parse(messages[1].content).map(t => 'fr ' + t))}}; },
    speech2txt: async (blob, options) => { audio.push({size: blob.size, options}); return {text: 'x', words: [{text: 'Bonjour.', start: 1, end: 2, speaker: 'spk:0'}]}; },
  }};
  const out = await translate({language: 'en', segments: [{start: 0, end: 1, text: 'Hello'}]}, {provider: 'puter', model: '', allowCloud: true, source: 'en', target: 'fr'}, {puter: async () => puter, scheduler: direct});
  assert.equal(out.segments[0].translation, 'fr Hello');
  assert.deepEqual(chats[0].options, {});
  const originalContext = globalThis.AudioContext;
  globalThis.AudioContext = class { async decodeAudioData() { return {sampleRate: 16000, numberOfChannels: 1, length: 16000 * 610, getChannelData: () => new Float32Array(16000 * 610)}; } async close() {} };
  try {
    const doc = await transcribe(new Blob(['x']), {provider: 'puter', model: 'gemini', allowCloud: true, source: 'fr', diarization: true}, {puter: async () => puter});
    assert.equal(audio.length, 3);
    assert.ok(audio.every(a => a.size <= 10 * 1024 * 1024));
    assert.deepEqual(audio[0].options, {provider: 'gemini', timestamp_granularities: ['word'], language: 'fr', diarize: true});
    assert.deepEqual(doc.segments.map(s => s.start), [1, 301, 601]);
    assert.equal(doc.language, 'fr');
    await assert.rejects(transcribe(new Blob(['x']), {provider: 'puter', allowCloud: false, source: 'fr'}, {puter: async () => puter}), /consent/i);
  } finally { globalThis.AudioContext = originalContext; }
  const {puterError} = await import('../src/puter-client.js');
  assert.equal(puterError({error: {code: 'insufficient_funds', message: 'secret detail'}}).code, 'PROVIDER_QUOTA_EXHAUSTED');
  assert.doesNotMatch(puterError({error: {message: 'secret detail'}}).message, /secret/);
  // Sign-in rejects with plain objects ({error: 'code', msg}); each becomes a readable, typed error.
  assert.match(puterError({error: 'popup_blocked', msg: 'x'}).message, /Allow pop-ups/);
  assert.deepEqual([puterError({error: 'auth_window_closed'}).code, puterError({error: 'auth_window_closed'}).reason], ['PROVIDER_AUTH', 'auth_window_closed']);
  assert.match(puterError({code: 'phone_verification_required', message: 'x'}).message, /verify a phone number/);
  assert.equal(puterError('token expired').code, 'PROVIDER_AUTH');
  assert.equal(puterError({error: {code: 'too_many_requests', message: 'rate'}}).code, 'PROVIDER_RATE_LIMITED');
  assert.equal(puterError(undefined).code, 'PROVIDER_REQUEST_FAILED');
  const typed = Object.assign(new Error('kept'), {code: 'PUTER_LOADING'});
  assert.equal(puterError(typed), typed);
});

test('activity survives a reload as resumable history, without API keys and without restarting by itself', async () => {
  await import('fake-indexeddb/auto');
  const {saveJobs, loadJobs, storable} = await import('../src/services/job-store.js');
  const chain = 'c1', resume = {identity: 'x', translations: ['a', 'b']};
  await saveJobs([
    {id: '1', chain, episodeId: 'e', title: 'T', kind: 'asr', status: 'done', config: {provider: 'groq', key: 'SECRET'}},
    {id: '2', chain, episodeId: 'e', title: 'T', kind: 'translate', status: 'running', progress: 40, message: 'Translating', resume, config: {provider: 'openrouter', key: 'SECRET', model: 'openrouter/free'}},
    {id: '3', chain: 'c2', episodeId: 'f', title: 'U', kind: 'download', status: 'queued'},
    {id: '4', chain: 'c2', episodeId: 'f', title: 'U', kind: 'asr', status: 'queued'},
  ]);
  const rows = await loadJobs();
  assert.equal(JSON.stringify(rows).includes('SECRET'), false);
  assert.deepEqual(rows.map(j => [j.id, j.status, j.code]), [['1', 'done', undefined], ['2', 'error', 'INTERRUPTED'], ['3', 'error', 'INTERRUPTED'], ['4', 'cancelled', undefined]]);
  assert.deepEqual(rows[1].resume, resume);
  assert.equal(rows[1].config.model, 'openrouter/free');
  assert.equal(storable({id: 'z', kind: 'asr', progress: 3}).progress, undefined);
});

test('long MP3 episodes are decoded in frame-aligned parts and chunked continuously across them', async () => {
  const {mp3FrameLength, mp3SyncFrom, pcmChunks} = await import('../src/engines.js');
  const FRAME = 417, frames = 2000, id3 = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]);
  const bytes = new Uint8Array(id3.length + frames * FRAME); bytes.set(id3);
  for (let f = 0; f < frames; f++) bytes.set([0xFF, 0xFB, 0x90, 0x00], id3.length + f * FRAME);
  assert.equal(mp3FrameLength(bytes, id3.length), FRAME);
  assert.equal(mp3FrameLength(bytes, id3.length + 1), 0);
  assert.equal(mp3SyncFrom(bytes, id3.length + 5), id3.length + FRAME);
  const decodedSlices = [];
  const restore = [globalThis.Audio, globalThis.AudioContext];
  globalThis.Audio = class { set src(v) { setTimeout(() => this.onloadedmetadata?.()); } get duration() { return 3000; } removeAttribute() {} load() {} };
  globalThis.AudioContext = class {
    async decodeAudioData(buffer) { const view = new Uint8Array(buffer); decodedSlices.push(view); const length = buffer.byteLength; return {sampleRate: 16000, numberOfChannels: 2, length, getChannelData: ch => new Float32Array(length).fill(ch ? 1 : 0)}; }
    async close() {}
  };
  try {
    const file = new Blob([bytes], {type: 'audio/mpeg'}), chunks = [];
    for await (const chunk of pcmChunks(file, 30, new AbortController().signal, 100 * 1024 * 1024)) chunks.push(chunk);
    assert.equal(decodedSlices.length, 4);
    for (const slice of decodedSlices.slice(1)) assert.equal(mp3FrameLength(slice, 0), FRAME, 'every later part starts on a frame');
    assert.equal(decodedSlices.reduce((n, s) => n + s.length, 0), bytes.length, 'parts cover the whole file without overlap');
    assert.equal(chunks.reduce((n, c) => n + c.pcm.length, 0), bytes.length, 'no samples lost at part boundaries');
    for (let i = 1; i < chunks.length; i++) assert.ok(Math.abs(chunks[i].offset - (chunks[i - 1].offset + chunks[i - 1].pcm.length / 16000)) < 1e-9);
    assert.ok(chunks.every(c => c.pcm.length <= 30 * 16000 && c.pcm[0] === 0.5));
  } finally { [globalThis.Audio, globalThis.AudioContext] = restore; }
});

test('word-per-segment publisher transcripts are regrouped into sentences that keep word timings', async () => {
  const {parseTranscript} = await import('../src/core.js');
  const words = 'Bonjour à tous. Aujourd’hui on parle du marché du dimanche et des fraises qui arrivent enfin. Merci.'.split(' ');
  const json = JSON.stringify({version: '1.0.0', segments: words.map((body, i) => ({speaker: 'Léa', startTime: i * 0.4, endTime: i * 0.4 + 0.3, body}))});
  const doc = parseTranscript(json, 'publisher.json');
  assert.ok(doc.segments.length <= 4, `${doc.segments.length} lines`);
  assert.equal(doc.segments[0].text, 'Bonjour à tous.');
  assert.equal(doc.segments[0].speaker, 'Léa');
  assert.equal(doc.segments[0].words.length, 3);
  assert.equal(doc.segments.reduce((n, s) => n + s.words.length, 0), words.length);
  const normal = parseTranscript(JSON.stringify({segments: [{start: 0, end: 2, text: 'A full sentence here.'}]}), 'x.json');
  assert.equal(normal.segments[0].words, undefined);
});
