// A dedicated worker keeps inference off the UI thread; terminate it to cancel.
import {LOCAL_MODEL_BY_ID, nllbCode, opusPrefix} from './local-models.js';
let cached;
const nativeFetch=globalThis.fetch?.bind(globalThis);
const WASM={device:'wasm',dtype:'q8'};
/**
 * Whisper on the GPU where the browser offers WebGPU (several times faster than single-threaded
 * WebAssembly). `formats` gives the weight precision with and without shader-f16 support.
 */
export async function gpuPlan(gpu=globalThis.navigator?.gpu,formats=LOCAL_MODEL_BY_ID.get('Xenova/whisper-tiny').gpu){
  try{const adapter=await gpu?.requestAdapter?.();if(!adapter)return null;return {device:'webgpu',dtype:adapter.features?.has?.('shader-f16')?formats.f16:formats.plain};}
  catch{return null;}
}
/** Loads Cohere Transcribe with the real runtime, bundled assets and the shared model cache. */
async function cohereRuntime(job,onProgress){
  const [ort,{loadCohere,MODEL_CACHE},mel,tokenizer,ctcTokenizer]=await Promise.all([
    import('onnxruntime-web/webgpu'),import('./cohere-asr.js'),
    nativeFetch(new URL('./vendor/earshot/assets/mel_filters.bin',import.meta.url)).then(r=>r.arrayBuffer()),
    nativeFetch(new URL('./vendor/earshot/assets/tokenizer.json',import.meta.url)).then(r=>r.json()),
    nativeFetch(new URL('./vendor/earshot/assets/ctc_tokenizer.json',import.meta.url)).then(r=>r.json()),
  ]);
  ort.env.wasm.numThreads=wasmThreads();
  ort.env.wasm.proxy=false;
  const adapter=await globalThis.navigator?.gpu?.requestAdapter?.().catch(()=>null) ?? null;
  return loadCohere({model:job.model,ort,assets:{mel:new Float32Array(mel),tokenizer,ctcTokenizer},cache:await caches.open(MODEL_CACHE),fetcher:nativeFetch,adapter,offlineOnly:job.offlineOnly===true,onProgress});
}
// Threads need cross-origin isolation (SharedArrayBuffer), which GitHub Pages cannot enable; use them where available.
const wasmThreads=()=>globalThis.crossOriginIsolated?Math.max(1,Math.min(4,(globalThis.navigator?.hardwareConcurrency||2)-1)):1;
export async function executeInference(job, options = {}) {
  const {pipelineFactory, onProgress = () => {}, gpu} = options;
  const preparing=job.task==='prepare',detect=job.task==='detect',asr=job.task==='asr'||detect||(preparing&&job.kind==='asr');
  if (!asr && job.task !== 'translate' && !(preparing&&job.kind==='translation')) throw new Error('Unknown local task');
  const spec=LOCAL_MODEL_BY_ID.get(job.model);
  if (spec?.kind !== (asr ? 'asr' : 'translation')) throw new Error('Unsupported local model');
  if (!preparing && !asr && (!job.source || job.source === 'auto')) throw new Error('Local translation requires an explicit source language.');
  const source=job.source?.toLowerCase().split('-')[0],target=job.target?.toLowerCase().split('-')[0];
  if(!preparing && spec.pair && (source!==spec.pair[0]||target!==spec.pair[1]))throw new Error('Selected OPUS model does not support this language pair. Choose its matching direction or M2M100.');
  if(!preparing && spec.runner==='nllb' && !(nllbCode(job.source)&&nllbCode(job.target)))throw new Error('NLLB-200 is not set up for this language pair in Podlingua. Choose M2M100.');
  if(!preparing && asr && spec.languages && source && source!=='auto' && !spec.languages.includes(source))throw new Error(`${spec.name} does not support this spoken language (it covers ${spec.languages.join(', ')}). Choose a Whisper model.`);
  if (!preparing && asr && (!(job.pcm instanceof Float32Array) || !job.pcm.length || job.pcm.length > 30*16000)) throw new Error('Invalid local audio chunk');
  if (!preparing && !asr && (!Array.isArray(job.texts) || job.texts.length > 8 || job.texts.some(t=>typeof t !== 'string' || t.length > 4000))) throw new Error('Invalid translation batch');
  if(spec.runner==='cohere'){
    const factory=options.cohereFactory ?? cohereRuntime;
    if(!cached || cached.model!==job.model || cached.factory!==factory){await cached?.pipe?.dispose?.();cached=undefined;const pipe=await factory(job,onProgress);cached={model:job.model,factory,device:pipe.device,pipe};}
    if(preparing)return {ready:true,model:job.model,device:cached.device};
    if(detect){const language=await cached.pipe.detect(job.pcm);return {scores:language?{[language]:1}:{}};}
    return cached.pipe.transcribe(job.pcm,source && source!=='auto'?source:undefined);
  }
  let factory=pipelineFactory,logitsTools=options.logitsTools;
  if(!factory){
    const transformers=await import('@huggingface/transformers');
    logitsTools={LogitsProcessor:transformers.LogitsProcessor,LogitsProcessorList:transformers.LogitsProcessorList};
    transformers.env.allowLocalModels=job.offlineOnly===true;
    transformers.env.allowRemoteModels=job.offlineOnly!==true;
    globalThis.fetch=job.offlineOnly===true?(input,options)=>{const url=new URL(typeof input==='string'?input:input instanceof URL?input.href:input.url,globalThis.location.href);if(url.origin!==globalThis.location.origin||url.pathname.startsWith('/models/'))return Promise.resolve(new Response(null,{status:404}));return nativeFetch(input,options);}:nativeFetch;
    transformers.env.cacheKey='podlingua-models-v1';
    transformers.env.backends.onnx.wasm.numThreads=wasmThreads();
    transformers.env.backends.onnx.wasm.proxy=false;
    factory=transformers.pipeline;
  }
  const task = asr ? 'automatic-speech-recognition' : 'translation';
  const load = async plans => {
    await cached?.pipe?.dispose?.();cached=undefined;
    for(const [index,plan] of plans.entries()){
      try{cached={model:job.model,factory,device:plan.device,pipe:await factory(task, job.model, {...plan,local_files_only:job.offlineOnly===true,progress_callback:onProgress})};return;}
      catch(error){if(index===plans.length-1)throw error;}
    }
  };
  if (!cached || cached.model !== job.model || cached.factory !== factory) {
    // GPU weights may be missing offline (the library verified the WebAssembly ones) or the GPU may refuse: fall back.
    const gpuFirst = asr ? (gpu !== undefined ? gpu : pipelineFactory ? null : await gpuPlan(undefined,spec.gpu)) : null;
    await load(gpuFirst ? [gpuFirst, WASM] : [WASM]);
  }
  if(preparing)return {ready:true,model:job.model,device:cached.device};
  const run = async fn => { try { return await fn(cached.pipe); } catch (error) { if (cached.device !== 'webgpu') throw error; await load([WASM]); return fn(cached.pipe); } };
  if (detect) return run(pipe => detectLanguage(pipe, job.pcm, logitsTools));
  if (asr) return run(pipe => pipe(job.pcm, {return_timestamps:true,task:'transcribe',...(job.source && job.source !== 'auto' ? {language:job.source} : {})}));
  const languages=spec.runner==='opus'?{}:spec.runner==='nllb'?{src_lang:nllbCode(job.source),tgt_lang:nllbCode(job.target)}:{src_lang:source,tgt_lang:target};
  const prefix=spec.runner==='opus'?opusPrefix(job.model,job.target):'';
  const result = [];
  for(const text of job.texts){
    const item=await cached.pipe(prefix+text, {...languages,max_new_tokens:512});
    result.push(item[0]);
  }
  const texts = result.map(r=>r.translation_text);
  if (texts.length !== job.texts.length || texts.some(t=>typeof t !== 'string')) throw new Error('Invalid local translation result');
  return texts;
}
/**
 * Whisper language identification: one decoder step after <|startoftranscript|>,
 * restricted to language tokens. Transformers.js otherwise silently forces English
 * when no language is given, which mistranscribes (or translates) other languages.
 * Returns log-probabilities so callers can pool several excerpts.
 */
export async function detectLanguage(pipe, pcm, {LogitsProcessor, LogitsProcessorList}) {
  const config = pipe.model.generation_config, langToId = config?.lang_to_id;
  if (!langToId || !Object.keys(langToId).length) throw new Error('This model cannot identify languages. Choose the spoken language.');
  const entries = Object.entries(langToId).map(([token, id]) => [token.slice(2, -2), Number(id)]);
  const scores = {};
  class LanguageOnly extends LogitsProcessor {
    _call(inputIds, logits) {
      const data = logits[0].data;
      let max = -Infinity;
      for (const [, id] of entries) if (data[id] > max) max = data[id];
      let sum = 0;
      for (const [, id] of entries) sum += Math.exp(data[id] - max);
      const norm = max + Math.log(sum);
      for (const [code, id] of entries) scores[code] = data[id] - norm;
      const keep = new Float32Array(entries.length);
      entries.forEach(([, id], i) => { keep[i] = data[id]; });
      data.fill(-Infinity);
      entries.forEach(([, id], i) => { data[id] = keep[i]; });
      return logits;
    }
  }
  const processors = new LogitsProcessorList();
  processors.push(new LanguageOnly());
  const {input_features} = await pipe.processor(pcm);
  await pipe.model.generate({inputs: input_features, decoder_input_ids: [Number(config.decoder_start_token_id)], max_new_tokens: 1, logits_processor: processors});
  if (!Object.keys(scores).length) throw new Error('Language identification returned no scores.');
  return {scores};
}
if (typeof self !== 'undefined' && typeof self.postMessage === 'function' && typeof document === 'undefined') {
  self.onmessage = async ({data:{id,job}}) => {
    try { const result = await executeInference(job,{onProgress:progress=>self.postMessage({id,progress})}); self.postMessage({id,result}); }
    catch(error) { self.postMessage({id,error: error instanceof Error ? error.message.slice(0,400) : 'Local inference failed. Check model download access, language support and available memory.'}); }
  };
}
