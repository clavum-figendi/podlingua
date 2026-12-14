import {executeInference} from "../src/inference-worker.js";
import test from 'node:test';
import assert from 'node:assert/strict';
import * as e from '../src/engines.js';

test('catalog exposes local multilingual Whisper and MIT multilingual translation', () => {
  assert.equal(e.asrProviders.find(p => p.id === 'local').model, 'Xenova/whisper-tiny');
  assert.match(e.translationProviders.find(p => p.id === 'local').description, /MIT/);
});
test('endpoint policy rejects plaintext hosted, credentials and fragments', () => {
  for (const url of ['http://example.com', 'https://user:secret@example.com', 'https://example.com/#secret', 'ftp://localhost/a']) assert.throws(() => e.safeEndpoint(url));
  assert.equal(e.safeEndpoint('http://localhost:11434/v1').protocol, 'http:');
});
test('all cloud calls require explicit consent before transport', async () => {
  await assert.rejects(e.transcribe(new Blob(['a']), {provider:'openai'}), /consent/i);
  await assert.rejects(e.translate({segments:[{start:0,end:1,text:'a'}]}, {provider:'openai',target:'de'}), /consent/i);
});
test('Whisper parser preserves measured segments, word offsets and unknown speakers', () => {
  const s=e.parseASR('openai',{segments:[{start:1,end:2,text:'Hi'}],words:[{start:1,end:1.5,word:'Hi'}]},30);
  assert.deepEqual(s,[{start:31,end:32,text:'Hi',words:[{start:31,end:31.5,text:'Hi'}]}]);
  assert.throws(()=>e.parseASR('openai',{text:'untimed'}),/timed/i);
});
test('local timestamp parser rejects missing boundaries instead of inventing alignment', () => {
  assert.deepEqual(e.parseLocalChunks({chunks:[{timestamp:[0.2,1.4],text:'Hello'}]},30),[{start:30.2,end:31.4,text:'Hello'}]);
  assert.throws(()=>e.parseLocalChunks({chunks:[{timestamp:[0,null],text:'Hello'}]}), /tim/i);
});
test('local worker contract runs real pipeline interface, restricts model IDs and offsets', async () => {
  const {executeInference}=await import('../src/inference-worker.js');
  const calls=[];
  const factory=async(task,model,options)=>{calls.push({task,model,options});return async(input,options)=>{calls.push({input,options});return task==='translation'?[{translation_text:'Hallo'}]:{chunks:[{timestamp:[0.2,1],text:'Hello'}]};};};
  assert.deepEqual(await executeInference({task:'asr',model:'Xenova/whisper-tiny',pcm:new Float32Array(16000),source:'en'},{pipelineFactory:factory}),{chunks:[{timestamp:[0.2,1],text:'Hello'}]});
  assert.equal(calls[1].options.return_timestamps,true);assert.equal(calls[0].options.device,'wasm');
  assert.deepEqual(await executeInference({task:'translate',model:'Xenova/m2m100_418M',texts:['Hello'],source:'en',target:'de'},{pipelineFactory:factory}),['Hallo']);
  await assert.rejects(executeInference({task:'asr',model:'evil/custom',pcm:new Float32Array(1)},{pipelineFactory:factory}),/model/i);
  await assert.rejects(executeInference({task:'translate',model:'Xenova/m2m100_418M',texts:['Hello'],source:'auto',target:'de'},{pipelineFactory:factory}),/source/i);
});
test('PCM chunk boundaries are sample-accurate and WAV is mono 16kHz', () => {
  const pcm=new Float32Array(16000*31+7); pcm[0]=1;
  const chunks=e.chunkPCM(pcm,30);
  assert.deepEqual(chunks.map(c=>[c.offset,c.pcm.length]),[[0,480000],[30,16007]]);
  const view=new DataView(e.encodeWav(pcm.subarray(0,2)));
  assert.equal(view.getUint32(24,true),16000); assert.equal(view.getInt16(44,true),32767);
});
test('small OPUS local models validate the language pair before any download',async()=>{
 const {executeInference}=await import('../src/inference-worker.js');let downloaded=false;
 const factory=async()=>{downloaded=true;return async()=>[{translation_text:'Bonjour le monde.'}];};
 await assert.rejects(executeInference({task:'translate',model:'Xenova/opus-mt-en-fr',texts:['Hello world.'],source:'de',target:'fr'},{pipelineFactory:factory}),/pair/i);
 assert.equal(downloaded,false);
 assert.deepEqual(await executeInference({task:'translate',model:'Xenova/opus-mt-en-fr',texts:['Hello world.'],source:'en',target:'fr'},{pipelineFactory:factory}),['Bonjour le monde.']);
});

test('English-only Whisper skips detection and multilingual task tokens, rejects mismatched speech', async () => {
  for (const size of ['tiny', 'base', 'small']) {
    const model = 'Xenova/whisper-' + size + '.en', pcm = new Float32Array(16000);
    let loads = 0;
    const pipelineFactory = async () => {
      loads++;
      return async (_, options) => { assert.deepEqual(options, {return_timestamps:true}); return {text:'Hello'}; };
    };
    const run = (task, source) => executeInference({model, task, pcm, source}, {pipelineFactory});
    await assert.rejects(run('asr', 'de'), /English|en\)/);
    assert.deepEqual(await run('detect', 'auto'), {scores:{en:1}});
    assert.equal(loads, 0);
    assert.equal((await run('asr', 'en-US')).text, 'Hello');
    assert.equal(loads, 1);
  }
});

test('OPUS group models pick the correct tokenizer prefix and validate direction before loading', async () => {
  const {localModelFor} = await import('../src/local-models.js');
  for (const [from, to, group, prefix] of [
    ['en','pt-BR','en-ROMANCE','>>pt_BR<< '], ['en','pt-PT','en-ROMANCE','>>pt_PT<< '],
    ['ca','en','ROMANCE-en',''], ['en','pl','en-mul','>>pol<< '], ['he','en','mul-en',''],
  ]) {
    const model = 'Xenova/opus-mt-' + group;
    assert.equal(localModelFor(from,to), model);
    let calls = 0;
    const pipelineFactory = async () => { calls++; return async text => [{translation_text:text}]; };
    const run = (source, target) => executeInference({task:'translate', model, source, target, texts:['Hello']}, {pipelineFactory});
    await assert.rejects(run(to, from), /language pair/);
    assert.equal(calls, 0);
    assert.deepEqual(await run(from, to), [prefix + 'Hello']);
  }
  assert.equal(localModelFor('de','en'), 'Xenova/opus-mt-de-en');
  assert.equal(localModelFor('en','ko'), 'Xenova/m2m100_418M');
});

test('Marian target is one vocabulary id, never text for the sentence tokenizer', async () => {
  const tokenizer = {
    convert_tokens_to_ids: tag => tag === '>>pt_BR<<' ? 731 : undefined,
    encode: text => { assert.equal(text, 'Good morning'); return [14, 23, 0]; },
    batch_decode: () => ['Bom dia'],
  };
  const model = {generate: async ({input_ids, attention_mask}) => {
    assert.deepEqual([...input_ids.data], [731n, 14n, 23n, 0n]);
    assert.deepEqual([...attention_mask.data], [1n, 1n, 1n, 1n]);
    assert.deepEqual(input_ids.dims, [1, 4]);
  }};
  const job = {task:'translate', model:'Xenova/opus-mt-en-ROMANCE', source:'en', target:'pt-BR', texts:['Good morning']};
  assert.deepEqual(await executeInference(job, {pipelineFactory: async () => ({model, tokenizer})}), ['Bom dia']);
});
