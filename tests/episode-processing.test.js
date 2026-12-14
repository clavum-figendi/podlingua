import test from 'node:test';
import assert from 'node:assert/strict';
import {episodeBudget, checkAudioBudget, wavBytes} from '../src/audio-budget.js';
import {localModelFor, nllbCode, supportsOpus, LOCAL_MODEL_BY_ID} from '../src/local-models.js';
import {executeInference} from '../src/inference-worker.js';
import {storable} from '../src/services/job-store.js';

test('episode allowance covers GAG584 including WAV headers, with no change to input-only providers', () => {
  const episode = {duration:3968,audio:{size:62000000}};
  const budget = episodeBudget(episode,'groq',100);
  assert.deepEqual(budget,{estimate:122,suggested:130,over:true,decoded:true});
  for (const provider of ['local','deepgram']) assert.equal(episodeBudget(episode,provider,100).over,false);
  assert.equal(episodeBudget(episode,'puter',100).over,true);
  assert.equal(episodeBudget({},'openai',100,122).suggested,130);
  const bytes = wavBytes(3968);
  assert.ok(bytes > 3968 * 32000);
  assert.throws(() => checkAudioBudget(bytes,100*1048576), e => e.code === 'AUDIO_BUDGET' && e.requiredMB === 122);
  assert.doesNotThrow(() => checkAudioBudget(bytes,130*1048576));
  assert.throws(() => checkAudioBudget(bytes,100*1048576,true), /Earlier chunks/);
  assert.equal(storable({requiredMB:122}).requiredMB,122);
});

test('Germanic, Baltic and mBART-50 translation protocols use the correct language tokens', async () => {
  const calls = [];
  const pipelineFactory = async (_,id) => async (text,opts) => {
    calls.push([id,text,opts.src_lang,opts.tgt_lang]);
    return [{translation_text:'test'}];
  };
  const run = (model,source,target) => executeInference({task:'translate',texts:['Hi'],model,source,target},{pipelineFactory});
  const gem = 'Xenova/opus-mt-gem-gem', gmw = 'Xenova/opus-mt-gmw-gmw', baltic = 'Xenova/opus-mt-bat-en';
  const mbart = 'Xenova/mbart-large-50-many-to-many-mmt';
  assert.equal(localModelFor('de','sv'),gem);
  assert.equal(localModelFor('de','nl'),gmw);
  assert.equal(supportsOpus(LOCAL_MODEL_BY_ID.get(gmw),'de','sv'),false);
  await run(gem,'de','sv');
  await run(gmw,'nl','de');
  await run(baltic,'lv','en');
  await run(mbart,'de-DE','pt-BR');
  await assert.rejects(run(mbart,'de','zh-TW'),/language pair/);
  assert.deepEqual(calls,[[gem,'>>swe<< Hi',undefined,undefined],[gmw,'>>deu<< Hi',undefined,undefined],
    [baltic,'Hi',undefined,undefined],[mbart,'Hi','de_DE','pt_XX']]);
  assert.equal(nllbCode('ur'),'urd_Arab');
});

test('full-size Whisper models request available q8 graphs and pass through the spoken language', async () => {
  for (const version of ['v2','v3']) {
    const model = 'Xenova/whisper-large-' + version;
    const pipelineFactory = async (task,id,opts) => {
      assert.equal(id,model);
      assert.equal(opts.dtype,'q8');
      return async (_,args) => args;
    };
    const result = await executeInference({task:'asr',model,pcm:new Float32Array(16000),source:'de-DE'},{pipelineFactory});
    assert.deepEqual(result,{task:'transcribe',return_timestamps:true,language:'de'});
  }
});
