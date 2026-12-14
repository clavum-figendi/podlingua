import test from 'node:test';
import assert from 'node:assert/strict';
import {previewDocument, startLiveTranslation} from '../src/services/live.js';
import {storable} from '../src/services/job-store.js';

test('a retranslation never mixes target languages or stores draft rows in job history', () => {
  const job = {id:'draft',kind:'translate'};
  const doc = {segments:[{text:'eins',translation:'one'},{text:'zwei',translation:'two'}]};
  job.preview = previewDocument(job,doc,['un'],'fr','local');
  assert.equal(job.preview.segments[1].translation,undefined);
  const more = previewDocument(job,doc,['un','deux'],'fr','local');
  assert.equal(more.segments[0],job.preview.segments[0]);
  assert.equal(doc.segments[1].translation,'two');
  assert.equal(storable(job).preview,undefined);
});

test('speculative translation skips missing packs and never starts for hosted services', async t => {
  let creates = 0;
  globalThis.Translator = {availability:async ()=>'downloadable',create(){creates++;}};
  t.after(() => {delete globalThis.Translator;});
  const config = {provider:'local',autoModel:true,source:'de',target:'en'};
  assert.equal(startLiveTranslation({...config,provider:'groq'}),undefined);
  const live = startLiveTranslation(config,()=>{});
  live.push({segments:[{text:'Hallo'}]});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(live.stop(),undefined);
  assert.equal(creates,0);
});
