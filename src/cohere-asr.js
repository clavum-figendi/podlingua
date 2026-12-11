// Cohere Transcribe 2 Nano on ONNX Runtime Web: log-mel features → encoder → greedy decoder → word alignment.
// The graphs come from rjwittams/cohere-transcribe-2-nano-onnx-q4; feature extraction, tokenizers and the
// aligner are the earshot ports in ./vendor/earshot (Apache-2.0).
import {logMel} from './vendor/earshot/features.js';
import {Tokenizer} from './vendor/earshot/tokenizer.js';
import {CtcTokenizer, alignmentTargets, ctcFrames, timeWords} from './vendor/earshot/align.js';

const DECODER_START = 13764, EOS = 3, MAX_LENGTH = 512, MAX_SAMPLES = 35 * 16000;
const ENCODER_OUTPUTS = ['cross_k', 'cross_v', 'h_ts', 'h_wb'];
// Per-layer decoder caches kept on the GPU; names beyond the graph's real layer count are ignored by the runtime.
const DECODER_CACHE_OUTPUTS = Array.from({length: 32}, (_, i) => [`present_k_${i}`, `present_v_${i}`]).flat();
export const MODEL_CACHE = 'podlingua-models-v1';
export const cohereBase = model => `https://huggingface.co/${model}/resolve/main/`;

/** Device plans in order of preference: half-precision encoder on capable GPUs, the standard encoder elsewhere. */
export function coherePlans(adapter) {
  const plans = [];
  if (adapter?.features?.has?.('shader-f16')) plans.push({device: 'webgpu', encoder: 'encoder-fp16.onnx'});
  if (adapter) plans.push({device: 'webgpu', encoder: 'encoder.onnx'});
  plans.push({device: 'wasm', encoder: 'encoder.onnx'});
  return plans;
}
const hex = buffer => Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, '0')).join('');

/**
 * Returns the verified bytes of one model file, from the model cache or (unless offline) the network.
 * Downloads are checked against the manifest's SHA-256 before they are stored.
 */
async function modelFile(url, expected, {cache, fetcher, offlineOnly, onBytes}) {
  const hit = await cache.match(url);
  if (hit) { const bytes = new Uint8Array(await hit.arrayBuffer()); onBytes(bytes.length, true); return bytes; }
  if (offlineOnly) throw new Error('This model is not fully downloaded on this device. Download it in Settings while online.');
  const response = await fetcher(url);
  if (!response.ok) throw new Error(`Model download failed (${response.status}). Check your connection and try again.`);
  const reader = response.body.getReader(), parts = [];
  let size = 0;
  for (let step; !(step = await reader.read()).done;) { parts.push(step.value); size += step.value.length; onBytes(step.value.length, false); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  if (expected && hex(await crypto.subtle.digest('SHA-256', bytes)) !== expected) throw new Error('A downloaded model file failed its integrity check. Try the download again.');
  await cache.put(url, new Response(bytes, {headers: {'Content-Type': 'application/octet-stream', 'Content-Length': String(size)}}));
  return bytes;
}

/**
 * Loads the model for the first device plan that works.
 * @param {object} options ort: the onnxruntime-web module; assets: {mel: Float32Array, tokenizer, ctcTokenizer} parsed JSON;
 *   cache: a Cache; fetcher: fetch; adapter: GPUAdapter|null; offlineOnly; onProgress({status, progress}).
 */
export async function loadCohere({model, ort, assets, cache, fetcher, adapter = null, offlineOnly = false, onProgress = () => {}}) {
  const base = cohereBase(model), manifestURL = `${base}manifest.json`;
  let manifestResponse = offlineOnly ? await cache.match(manifestURL) : await fetcher(manifestURL).catch(() => undefined);
  if (!manifestResponse?.ok) manifestResponse = await cache.match(manifestURL);
  if (!manifestResponse) throw new Error(offlineOnly ? 'This model is not downloaded on this device. Download it in Settings while online.' : 'The model file list could not be downloaded. Check your connection and try again.');
  const manifestText = await manifestResponse.text(), files = JSON.parse(manifestText).files;
  if (!files?.['decoder.onnx'] || !files['align.onnx'] || !files['encoder.onnx']) throw new Error('The model repository has an unexpected layout.');
  if (!offlineOnly) await cache.put(manifestURL, new Response(manifestText, {headers: {'Content-Type': 'application/json'}}));
  const withData = name => files[`${name}.data`] ? [name, `${name}.data`] : [name];
  const tokenizer = new Tokenizer(assets.tokenizer), ctcTokenizer = new CtcTokenizer(assets.ctcTokenizer);
  const sessionOptions = (device, outputs) => ({
    executionProviders: [device], logSeverityLevel: 3, graphOptimizationLevel: 'all',
    // Encoder states and decoder caches stay on the GPU between steps instead of round-tripping through memory.
    ...(device === 'webgpu' ? {preferredOutputLocation: Object.fromEntries(outputs.map(name => [name, 'gpu-buffer']))} : {}),
  });
  let failure;
  for (const plan of coherePlans(adapter)) {
    const names = [plan.encoder, 'decoder.onnx', 'align.onnx'].flatMap(withData);
    if (names.some(name => !files[name])) continue;
    const total = names.reduce((sum, name) => sum + (files[name].size || 0), 0);
    let done = 0;
    const created = [];
    try {
      const bytes = {};
      for (const name of names) bytes[name] = await modelFile(base + name, files[name].sha256, {cache, fetcher, offlineOnly, onBytes: (count, cached) => { done += count; onProgress({status: cached ? 'ready' : 'progress', progress: total ? Math.min(100, done / total * 100) : undefined}); }});
      const create = async (name, outputs) => {
        const session = await ort.InferenceSession.create(bytes[name], {...sessionOptions(plan.device, outputs), ...(bytes[`${name}.data`] ? {externalData: [{path: `${name}.data`, data: bytes[`${name}.data`]}]} : {})});
        created.push(session);
        return session;
      };
      const encoder = await create(plan.encoder, ENCODER_OUTPUTS), decoder = await create('decoder.onnx', DECODER_CACHE_OUTPUTS), align = await create('align.onnx', []);
      return new CohereTranscriber({ort, device: plan.device, encoder, decoder, align, tokenizer, ctcTokenizer, mel: assets.mel});
    } catch (error) {
      failure = error;
      await Promise.all(created.map(session => session.release?.()));
    }
  }
  throw failure ?? new Error('No usable model files were found.');
}
export class CohereTranscriber {
  constructor({ort, device, encoder, decoder, align, tokenizer, ctcTokenizer, mel}) {
    Object.assign(this, {ort, device, encoder, decoder, align, tokenizer, ctcTokenizer, mel});
    this.pastNames = decoder.inputNames.filter(name => /^past_[kv]_\d+$/.test(name));
    if (!this.pastNames.length) throw new Error('Unsupported decoder graph.');
    const shape = decoder.inputMetadata?.find?.(input => input.name === this.pastNames[0])?.shape;
    this.heads = Number.isInteger(shape?.[1]) ? shape[1] : 4;
    this.headSize = Number.isInteger(shape?.[3]) ? shape[3] : 128;
    this.languageIds = new Map(Object.entries(tokenizer.ids).flatMap(([token, id]) => { const m = /^<\|([a-z]{2,3})\|>$/.exec(token); return m ? [[id, m[1]]] : []; }));
  }

  prompt(language) {
    const id = token => this.tokenizer.id(token);
    // Without a language the slot stays open and the model names the language it hears as its first token.
    return [DECODER_START, id('<|startofcontext|>'), id('<|startoftranscript|>'), id('<|pnc|>'), id('<|verbatim|>'), ...(language ? [id(`<|${language}|>`)] : [])];
  }

  /** Greedy decode; `limit` caps the number of generated tokens. Consumes (disposes) the cross-attention tensors. */
  async decode(crossK, crossV, prompt, limit) {
    const {ort} = this, out = [];
    let cache = Object.fromEntries(this.pastNames.map(name => [name, new ort.Tensor('float32', new Float32Array(0), [1, this.heads, 0, this.headSize])]));
    try {
      for (let ids = prompt, past = 0; out.length < limit && prompt.length + out.length < MAX_LENGTH;) {
        const result = await this.decoder.run({
          input_ids: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]), cross_k: crossK, cross_v: crossV, ...cache,
          seqlens_k: new ort.Tensor('int32', Int32Array.of(past + ids.length - 1), [1]), total_seq_len: new ort.Tensor('int32', Int32Array.of(past + ids.length), []),
        });
        past += ids.length;
        for (const tensor of Object.values(cache)) tensor.dispose?.();
        cache = Object.fromEntries(this.pastNames.map(name => [name, result[name.replace('past', 'present')]]));
        const logits = result.logits.data;
        let best = 0;
        for (let i = 1; i < logits.length; i++) if (logits[i] > logits[best]) best = i;
        result.logits.dispose?.();
        if (best === EOS) break;
        out.push(best);
        ids = [best];
      }
    } finally {
      for (const tensor of Object.values(cache)) tensor.dispose?.();
      crossK.dispose?.(); crossV.dispose?.();
    }
    return out;
  }

  async encode(pcm, withAlignment) {
    if (!(pcm instanceof Float32Array) || pcm.length < 320 || pcm.length > MAX_SAMPLES) throw new Error('Invalid local audio chunk');
    const {data, frames} = logMel(pcm, this.mel), features = new this.ort.Tensor('float32', data, [1, frames, 128]);
    return {frames, features, states: await this.encoder.run({features}, withAlignment ? ENCODER_OUTPUTS : ENCODER_OUTPUTS.slice(0, 2))};
  }

  /** The language the model hears in this excerpt (one decoder step), or undefined. */
  async detect(pcm) {
    const {states} = await this.encode(pcm, false);
    const [first] = await this.decode(states.cross_k, states.cross_v, this.prompt(), 1);
    return this.languageIds.get(first);
  }

  /** Transcribes one chunk of at most 35 s. Returns {text, language, words: [{text, start, end}]} with times from the chunk start. */
  async transcribe(pcm, language) {
    const {frames, features, states} = await this.encode(pcm, true);
    try {
      let tokens = await this.decode(states.cross_k, states.cross_v, this.prompt(language), MAX_LENGTH);
      if (!language && this.languageIds.has(tokens[0])) { language = this.languageIds.get(tokens[0]); tokens = tokens.slice(1); }
      const text = this.tokenizer.decode(tokens).trim(), targets = text ? alignmentTargets(text, tokens, language ?? null, this.tokenizer, this.ctcTokenizer) : {labels: []};
      if (!targets.labels.length) return {text, language, words: []};
      const aligned = await this.align.run({h_ts: states.h_ts, h_wb: states.h_wb, features, labels: new this.ort.Tensor('int64', BigInt64Array.from(targets.labels, BigInt), [targets.labels.length])});
      return {text, language, words: timeWords(targets, aligned.ctc.data, ctcFrames(frames), aligned.boundary.data, frames).words};
    } finally { states.h_ts.dispose?.(); states.h_wb.dispose?.(); }
  }

  async dispose() { await Promise.all([this.encoder, this.decoder, this.align].map(session => session.release?.())); }
}
