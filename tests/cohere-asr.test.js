import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {loadCohere, coherePlans, cohereBase} from '../src/cohere-asr.js';
import {executeInference} from '../src/inference-worker.js';
import {parseLocalChunks} from '../src/engines.js';
import {COHERE_NANO} from '../src/local-models.js';

const asset = name => readFileSync(new URL(`../src/vendor/earshot/assets/${name}`, import.meta.url));
const mel = (() => { const b = asset('mel_filters.bin'); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); })();
const tokenizerJson = JSON.parse(asset('tokenizer.json')), assets = {mel, tokenizer: tokenizerJson, ctcTokenizer: JSON.parse(asset('ctc_tokenizer.json'))};
const piece = word => { const id = tokenizerJson.vocab.indexOf(word); assert.ok(id > 0, word); return id; };
const FR = tokenizerJson.ids['<|fr|>'], WORDS = [piece('▁bon'), piece('▁jour')], EOS = 3;

class Tensor { constructor(type, data, dims) { Object.assign(this, {type, data, dims}); } dispose() { this.disposed = true; } }
/** A scripted runtime: the decoder emits `script` one token per step; sessions record what they were given. */
function fakeOrt(script, {failEncoder = () => false} = {}) {
  const log = {created: [], decoderFeeds: [], released: 0};
  const session = name => ({name, release: async () => { log.released++; }});
  return {log, Tensor, InferenceSession: {async create(bytes, options) {
    const name = new TextDecoder().decode(bytes);
    log.created.push({name, device: options.executionProviders[0], external: options.externalData?.[0]?.path, gpuOutputs: Object.keys(options.preferredOutputLocation ?? {})});
    if (name.startsWith('encoder') && failEncoder(name, options)) throw new Error('unsupported kernel');
    if (name.startsWith('encoder')) return {...session(name), async run({features}, outputs) { return Object.fromEntries(outputs.map(o => [o, new Tensor('float32', new Float32Array(4), [2, 1, features.dims[1] >> 3, 2])])); }};
    if (name === 'decoder.onnx') {
      let step = 0;
      return {...session(name), inputNames: ['input_ids', 'cross_k', 'cross_v', 'past_k_0', 'past_v_0', 'past_k_1', 'past_v_1', 'seqlens_k', 'total_seq_len'], inputMetadata: [{name: 'past_k_0', isTensor: true, shape: [1, 6, 'past', 64]}],
        async run(feed) {
          log.decoderFeeds.push({ids: [...feed.input_ids.data].map(Number), seqlens: feed.seqlens_k.data[0], total: feed.total_seq_len.data[0], past: feed.past_k_0.dims});
          if (feed.input_ids.dims[1] > 1) step = 0;
          const logits = new Float32Array(tokenizerJson.vocab.length); logits[script[step++] ?? EOS] = 5;
          return {logits: new Tensor('float32', logits, [1, 1, logits.length]), ...Object.fromEntries(['k_0', 'v_0', 'k_1', 'v_1'].map(n => [`present_${n}`, new Tensor('float32', new Float32Array(0), [1, 6, feed.total_seq_len.data[0], 64])]))};
        }};
    }
    return {...session(name), async run({labels, features}) { const frames = features.dims[1], S = Math.ceil(frames / 8), L = labels.dims[0]; return {ctc: new Tensor('float32', new Float32Array(S * (L + 1)), [S, L + 1]), boundary: new Tensor('float32', new Float32Array(frames * 2), [frames, 2])}; }};
  }}};
}
const FILES = ['encoder.onnx', 'encoder.onnx.data', 'encoder-fp16.onnx', 'encoder-fp16.onnx.data', 'decoder.onnx', 'decoder.onnx.data', 'align.onnx'];
function repository({corrupt} = {}) {
  const base = cohereBase(COHERE_NANO), bodies = Object.fromEntries(FILES.map(name => [name, new TextEncoder().encode(name)]));
  const manifest = {files: Object.fromEntries(FILES.map(name => [name, {size: bodies[name].length, sha256: createHash('sha256').update(bodies[name]).digest('hex')}]))};
  const requests = [], store = new Map();
  return {requests, store,
    cache: {match: async url => store.get(url)?.clone(), put: async (url, response) => { store.set(url, response); }},
    fetcher: async url => { const name = url.slice(base.length); requests.push(name); return name === 'manifest.json' ? Response.json(manifest) : bodies[name] ? new Response(name === corrupt ? new TextEncoder().encode('tampered') : bodies[name]) : new Response(null, {status: 404}); }};
}
const tone = seconds => Float32Array.from({length: seconds * 16000}, (_, i) => 0.3 * Math.sin(i / 9));

test('Cohere plans: half-precision encoder only with shader-f16, WebAssembly last', () => {
  assert.deepEqual(coherePlans({features: new Set(['shader-f16'])}).map(p => `${p.device}:${p.encoder}`), ['webgpu:encoder-fp16.onnx', 'webgpu:encoder.onnx', 'wasm:encoder.onnx']);
  assert.deepEqual(coherePlans({features: new Set()}).map(p => p.device), ['webgpu', 'wasm']);
  assert.deepEqual(coherePlans(null), [{device: 'wasm', encoder: 'encoder.onnx'}]);
});

test('Cohere runner: verified download, cached offline reload, greedy decode with open language slot, word timings', async () => {
  const repo = repository(), ort = fakeOrt([FR, ...WORDS]), progress = [];
  const model = await loadCohere({model: COHERE_NANO, ort, assets, cache: repo.cache, fetcher: repo.fetcher, onProgress: p => progress.push(p.progress)});
  assert.equal(model.device, 'wasm');
  assert.deepEqual(repo.requests, ['manifest.json', 'encoder.onnx', 'encoder.onnx.data', 'decoder.onnx', 'decoder.onnx.data', 'align.onnx']);
  assert.deepEqual(ort.log.created.map(c => [c.name, c.external]), [['encoder.onnx', 'encoder.onnx.data'], ['decoder.onnx', 'decoder.onnx.data'], ['align.onnx', undefined]]);
  assert.equal(progress.at(-1), 100);
  const result = await model.transcribe(tone(2));
  assert.equal(result.language, 'fr');
  assert.equal(result.text, 'bon jour');
  assert.deepEqual(result.words.map(w => w.text), ['bon', 'jour']);
  assert.ok(result.words.every(w => w.start >= 0 && w.end >= w.start && w.end <= 2.01));
  const feeds = ort.log.decoderFeeds;
  assert.equal(feeds[0].ids.length, 5, 'prompt leaves the language slot open');
  assert.deepEqual([feeds[0].seqlens, feeds[0].total, feeds[0].past], [4, 5, [1, 6, 0, 64]]);
  assert.deepEqual([feeds[1].ids, feeds[1].seqlens, feeds[1].total, feeds[1].past[2]], [[FR], 5, 6, 5]);
  assert.equal(feeds.length, 4, 'three tokens then end-of-text');
  // A forced language is part of the prompt and is not stripped from the output.
  ort.log.decoderFeeds.length = 0;
  assert.equal((await model.transcribe(tone(1), 'fr')).language, 'fr');
  assert.equal(ort.log.decoderFeeds[0].ids.at(-1), FR);
  assert.equal(await model.detect(tone(1)), 'fr');
  await assert.rejects(model.transcribe(new Float32Array(36 * 16000)), /Invalid local audio chunk/);
  await model.dispose();
  assert.equal(ort.log.released, 3);
  // Offline: everything comes from the cache, nothing is requested.
  repo.requests.length = 0;
  await loadCohere({model: COHERE_NANO, ort: fakeOrt([]), assets, cache: repo.cache, fetcher: repo.fetcher, offlineOnly: true});
  assert.deepEqual(repo.requests, []);
});

test('Cohere runner: GPU plan keeps states on the GPU and falls back when the half-precision encoder is refused', async () => {
  const repo = repository(), ort = fakeOrt([], {failEncoder: name => name === 'encoder-fp16.onnx'});
  const model = await loadCohere({model: COHERE_NANO, ort, assets, cache: repo.cache, fetcher: repo.fetcher, adapter: {features: new Set(['shader-f16'])}});
  assert.equal(model.device, 'webgpu');
  assert.deepEqual(ort.log.created.map(c => c.name), ['encoder-fp16.onnx', 'encoder.onnx', 'decoder.onnx', 'align.onnx']);
  assert.deepEqual(ort.log.created[1].gpuOutputs, ['cross_k', 'cross_v', 'h_ts', 'h_wb']);
  assert.ok(ort.log.created[2].gpuOutputs.includes('present_k_0'));
});

test('Cohere runner: tampered downloads are rejected and not stored; offline without a download fails plainly', async () => {
  const repo = repository({corrupt: 'decoder.onnx.data'});
  await assert.rejects(loadCohere({model: COHERE_NANO, ort: fakeOrt([]), assets, cache: repo.cache, fetcher: repo.fetcher}), /integrity/);
  assert.equal(repo.store.has(cohereBase(COHERE_NANO) + 'decoder.onnx.data'), false);
  const empty = repository();
  await assert.rejects(loadCohere({model: COHERE_NANO, ort: fakeOrt([]), assets, cache: empty.cache, fetcher: empty.fetcher, offlineOnly: true}), /not downloaded/);
  assert.deepEqual(empty.requests, []);
});

test('worker routes Cohere jobs, validates languages and the app turns words into timed lines', async () => {
  const calls = [], pipe = {device: 'webgpu', detect: async () => 'de', transcribe: async (pcm, language) => { calls.push(language); return {text: 'Guten Tag. Wie geht es?', language: language ?? 'de', words: [['Guten', 0.1, 0.4], ['Tag.', 0.45, 0.8], ['Wie', 1.4, 1.6], ['geht', 1.6, 1.8], ['es?', 1.8, 2]].map(([text, start, end]) => ({text, start, end}))}; }, dispose: async () => {}};
  const cohereFactory = async () => pipe, pcm = new Float32Array(16000);
  assert.deepEqual(await executeInference({task: 'prepare', kind: 'asr', model: COHERE_NANO}, {cohereFactory}), {ready: true, model: COHERE_NANO, device: 'webgpu'});
  assert.deepEqual(await executeInference({task: 'detect', model: COHERE_NANO, pcm}, {cohereFactory}), {scores: {de: 1}});
  const result = await executeInference({task: 'asr', model: COHERE_NANO, pcm, source: 'de-AT'}, {cohereFactory});
  await executeInference({task: 'asr', model: COHERE_NANO, pcm, source: 'auto'}, {cohereFactory});
  assert.deepEqual(calls, ['de', undefined]);
  await assert.rejects(executeInference({task: 'asr', model: COHERE_NANO, pcm, source: 'sv'}, {cohereFactory}), /does not support this spoken language/);
  await assert.rejects(executeInference({task: 'translate', model: COHERE_NANO, texts: ['x'], source: 'en', target: 'fr'}, {cohereFactory}), /Unsupported local model/);
  assert.deepEqual(parseLocalChunks(result, 60).map(s => [s.start, s.end, s.text]), [[60.1, 60.8, 'Guten Tag.'], [61.4, 62, 'Wie geht es?']]);
  assert.deepEqual(parseLocalChunks({text: 'ohne Zeiten', words: []}, 30, 12), [{start: 30, end: 42, text: 'ohne Zeiten'}]);
  assert.deepEqual(parseLocalChunks({text: '', words: []}, 30, 12), []);
});
