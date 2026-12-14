import test from 'node:test';
import assert from 'node:assert/strict';
import { asrProviders, translationProviders } from '../src/engines.js';

test('provider catalog covers every existing adapter with dated official evidence', async () => {
  const { providerInfo, getProviderInfo } = await import('../src/provider-info.js');
  const expected = [...asrProviders.map(p => `asr:${p.id}`), ...translationProviders.map(p => `translation:${p.id}`)];
  assert.deepEqual(providerInfo.map(p => `${p.kind}:${p.id}`).sort(), expected.sort());
  assert.equal(new Set(providerInfo.map(p => `${p.kind}:${p.id}`)).size, providerInfo.length);
  for (const p of providerInfo) {
    assert.equal(getProviderInfo(p.kind, p.id), p);
    assert.equal(p.integration, 'integrated');
    assert.match(p.verifiedAt, /^\d{4}-\d{2}-\d{2}$/);
    for (const key of ['name','hosting','auth','offer','offerType','privacy','limitations','speakerSupport','browserCors']) assert.ok(p[key], `${p.id}.${key}`);
    assert.ok(p.sources.length);
    for (const s of p.sources) { assert.equal(new URL(s.url).protocol, 'https:'); assert.ok(s.title); }
  }
  assert.equal(getProviderInfo('asr', 'not-real'), undefined);
});

test('local model list is the worker allow-list and records upstream licences honestly', async () => {
  const { localModels } = await import('../src/provider-info.js');
  const { LOCAL_MODELS, OPUS_PAIRS, localModelFor, nllbCode, opusPrefix } = await import('../src/local-models.js');
  const { executeInference } = await import('../src/inference-worker.js');
  assert.equal(localModels.length, LOCAL_MODELS.length);
  assert.equal(new Set(localModels.map(m => m.id)).size, localModels.length);
  assert.equal(Object.keys(OPUS_PAIRS).length, 64);
  for (const m of localModels) {
    assert.equal(m.downloadRequired, true);
    assert.equal(m.hosting, 'browser-offline');
    assert.ok(m.sources.length === 2 && m.downloadSize && m.memory && m.upstreamLicense);
    if (m.source) assert.ok(m.target && m.source !== m.target && m.id === `Xenova/opus-mt-${m.source}-${m.target}`);
    // Every listed model reaches the loader; nothing else does.
    const seen = [];
    await executeInference({task: 'prepare', kind: m.kind, model: m.id}, {pipelineFactory: async (task, id) => { seen.push(id); return {}; }, cohereFactory: async job => { seen.push(job.model); return {device: 'wasm'}; }});
    assert.deepEqual(seen, [m.id]);
  }
  await assert.rejects(executeInference({task: 'prepare', kind: 'asr', model: 'Xenova/whisper-large'}, {pipelineFactory: async () => ({})}), /Unsupported local model/);
  assert.equal(localModels.find(m => m.id === 'Xenova/opus-mt-en-de').upstreamLicense, 'CC-BY-4.0');
  assert.equal(localModels.find(m => m.id === 'Xenova/nllb-200-distilled-600M').upstreamLicense, 'CC-BY-NC-4.0');
  assert.match(localModels.find(m => m.id === 'Xenova/opus-mt-ja-en').upstreamLicense, /Not verified/);
  assert.equal(localModelFor('ja', 'en-GB'), 'Xenova/opus-mt-ja-en');
  assert.equal(localModelFor('pt-BR', 'ja'), 'Xenova/m2m100_418M');
  assert.deepEqual([nllbCode('zh-TW'), nllbCode('zh-CN'), nllbCode('pt-BR'), nllbCode('xx')], ['zho_Hant', 'zho_Hans', 'por_Latn', undefined]);
  assert.deepEqual([opusPrefix('Xenova/opus-mt-en-zh', 'zh-TW'), opusPrefix('Xenova/opus-mt-en-zh', 'zh'), opusPrefix('Xenova/opus-mt-en-ar', 'ar'), opusPrefix('Xenova/opus-mt-en-fr', 'fr'), opusPrefix('Xenova/opus-mt-zh-en', 'en')], ['>>cmn_Hant<< ', '>>cmn_Hans<< ', '>>ara<< ', '', '']);
});

test('worker picks weight formats per model and passes the right language arguments', async () => {
  const { executeInference, gpuPlan } = await import('../src/inference-worker.js');
  const { LOCAL_MODEL_BY_ID } = await import('../src/local-models.js');
  const turbo = LOCAL_MODEL_BY_ID.get('onnx-community/whisper-large-v3-turbo').gpu;
  assert.deepEqual((await gpuPlan({requestAdapter: async () => ({features: new Set(['shader-f16'])})}, turbo)).dtype, {encoder_model: 'fp16', decoder_model_merged: 'q4'});
  assert.deepEqual((await gpuPlan({requestAdapter: async () => ({features: new Set()})}, turbo)).dtype, {encoder_model: 'q4', decoder_model_merged: 'q4'});
  const calls = [], pipelineFactory = async (task, model) => async (text, options) => { calls.push([model, text, options.src_lang, options.tgt_lang]); return [{translation_text: 'ok'}]; };
  await executeInference({task: 'translate', model: 'Xenova/nllb-200-distilled-600M', texts: ['Hello'], source: 'en', target: 'zh-TW'}, {pipelineFactory});
  await executeInference({task: 'translate', model: 'Xenova/opus-mt-en-zh', texts: ['Hello'], source: 'en', target: 'zh-TW'}, {pipelineFactory});
  await executeInference({task: 'translate', model: 'Xenova/m2m100_418M', texts: ['Hello'], source: 'en-US', target: 'pt-BR'}, {pipelineFactory});
  assert.deepEqual(calls, [['Xenova/nllb-200-distilled-600M', 'Hello', 'eng_Latn', 'zho_Hant'], ['Xenova/opus-mt-en-zh', '>>cmn_Hant<< Hello', undefined, undefined], ['Xenova/m2m100_418M', 'Hello', 'en', 'pt']]);
  await executeInference({task: 'translate', model: 'Xenova/nllb-200-distilled-600M', texts: ['Hello'], source: 'en', target: 'sw'}, {pipelineFactory});
  assert.equal(calls.at(-1)[3], 'swh_Latn');
  await assert.rejects(executeInference({task: 'translate', model: 'Xenova/nllb-200-distilled-600M', texts: ['Hello'], source: 'en', target: 'xx'}, {pipelineFactory}), /NLLB-200 is not set up/);
});

test('free labels, diarization and unsupported extras cannot imply integration', async () => {
  const { providerInfo, providerExtras, getProviderInfo } = await import('../src/provider-info.js');
  const mymemory = getProviderInfo('translation','mymemory');
  assert.equal(mymemory.keyRequired, false);
  assert.match(mymemory.offer, /5,000 characters\/day/);
  assert.match(mymemory.offer, /500 UTF-8 bytes/);
  assert.match(mymemory.offer, /does not send de/);
  assert.equal(getProviderInfo('translation','libretranslate').auth, 'instance-dependent');
  assert.equal(getProviderInfo('translation','deepl').browserCors, 'blocked-by-provider');
  assert.equal(getProviderInfo('asr','openai').diarization, false);
  assert.equal(getProviderInfo('asr','together').diarization, false);
  for (const id of ['deepgram','assemblyai','gladia','speechmatics']) {
    const p = getProviderInfo('asr', id);
    assert.equal(p.diarization, true);
    assert.equal(p.speakerSupport, 'audio-diarization');
    assert.ok(p.settings.includes('diarization'));
  }
  for (const p of providerInfo.filter(p => p.kind === 'translation')) assert.equal(p.speakerSupport, 'not-applicable');
  for (const extra of providerExtras) {
    assert.equal(extra.integration, 'not-integrated');
    assert.ok(extra.sources.length && extra.limitations);
    assert.equal(getProviderInfo(extra.kind, extra.id), undefined);
  }
});
