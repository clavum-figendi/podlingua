import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import {DOMParser} from '@xmldom/xmldom';
globalThis.DOMParser=DOMParser;

globalThis.window = new EventTarget();
globalThis.document = {hidden:false};
globalThis.requestAnimationFrame = fn => {queueMicrotask(fn);return 1;};
// A deterministic origin-wide exclusive lock implementation for this fixture.
const tails=new Map();
Object.defineProperty(globalThis.navigator,'locks',{configurable:true,value:{request(name,fn){
  const next=(tails.get(name)||Promise.resolve()).catch(()=>{}).then(fn);
  tails.set(name,next);return next.finally(()=>{if(tails.get(name)===next)tails.delete(name);});
}}});
const catalog=await import('../src/catalog.js');
const library=await import('../src/services/library.js');
const {reload,store}=await import('../src/services/store.js');
const backup=subscriptions=>new Blob([JSON.stringify({format:'podlingua',version:1,episodes:[],subscriptions,state:{settings:{defaultSpeed:1.5}}})]);

test('all backup subscription identifiers are validated before any imported write',async()=>{
  const first='https://restore.test/first';
  await assert.rejects(library.restoreBackup(backup([
    {id:first,url:first,title:'First'},
    {url:'https://restore.test/later',title:'Missing identifier'},
  ])),/identifier|subscription/i);
  assert.equal((await catalog.listSubscriptions()).some(f=>f.id===first),false);
});

test('a later persistence failure leaves old network authority disabled',async t=>{
  await catalog.setAppState({queue:['keep'],settings:{autoDownload:true,refreshMinutes:1,allowProxy:true,proxy:'https://proxy.test/?url={url}',defaultSpeed:1.75}});
  await reload();
  const put=IDBObjectStore.prototype.put;
  t.mock.method(IDBObjectStore.prototype,'put',function(value,...args){
    if(this.name==='subscriptions'&&value.title==='FAIL_RESTORE')throw new DOMException('fixture quota failure','QuotaExceededError');
    return put.call(this,value,...args);
  });
  await assert.rejects(library.restoreBackup(backup([
    {id:'https://restore.test/committed',url:'https://restore.test/committed',title:'Earlier commit'},
    {id:'https://restore.test/failure',url:'https://restore.test/failure',title:'FAIL_RESTORE'},
  ])),/fixture quota/);
  t.mock.restoreAll();
  assert.ok((await catalog.listSubscriptions()).some(f=>f.title==='Earlier commit'));
  const state=await catalog.getAppState();
  assert.equal(state.settings.autoDownload,false);
  assert.equal(state.settings.refreshMinutes,0);
  assert.equal(state.settings.allowProxy,false);
  assert.equal(state.settings.proxy,undefined);
  assert.equal(store.state.settings.autoDownload,false);
  assert.equal(state.settings.defaultSpeed,1.75);
  assert.deepEqual(state.queue,['keep']);
});

test('restore drains an active automatic refresh before imported records become visible',async t=>{
  for(const feed of await catalog.listSubscriptions())await catalog.deleteSubscription(feed.id);
  const old='https://restore.test/old',incoming='https://restore.test/new';
  await catalog.saveSubscription({id:old,url:old,title:'Old',lastRefresh:0});
  await catalog.setAppState({settings:{refreshMinutes:1,autoDownload:false,allowProxy:false}});
  await reload();
  let tick,release,started;
  const waiting=new Promise(resolve=>started=resolve),requests=[];
  t.mock.method(globalThis,'setInterval',fn=>{tick=fn;return 0;});
  t.mock.method(globalThis,'fetch',async url=>{
    requests.push(String(url));assert.equal(String(url),old);
    started();return new Promise(resolve=>release=()=>resolve(new Response('<rss><channel><title>Old</title></channel></rss>')));
  });
  library.startAutomation(error=>{throw error;});
  const running=tick();await waiting;
  let finished=false;
  const restoring=library.restoreBackup(backup([{id:incoming,url:incoming,title:'New'}])).then(()=>{finished=true;});
  try {
    await new Promise(resolve=>setTimeout(resolve,30));
    assert.equal(finished,false,'restore must wait for the already-authorized tick');
    assert.equal((await catalog.listSubscriptions()).some(f=>f.id===incoming),false);
  } finally {release();await running;await restoring;}
  await tick();await tick();
  assert.deepEqual(requests,[old],'old captured permissions must never reach imported feeds');
});
