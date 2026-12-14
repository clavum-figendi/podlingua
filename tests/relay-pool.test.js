import test from 'node:test';
import assert from 'node:assert/strict';
import {parseRelays, saveRelays, sendPodcastRequest} from '../src/relay-pool.js';
import {fetchRelayText, TEXT_RELAY_ENDPOINT} from '../src/relay-client.js';
import {relayServer} from '../server/node-relay.mjs';

const feed = 'https://example.podigee.io/feed/mp3';

test('relay configuration accepts distinct origins and restricts plain HTTP to loopback', () => {
  assert.deepEqual(parseRelays('https://one.test/ https://ONE.test http://localhost:8787'), ['https://one.test','http://localhost:8787']);
  for (const bad of ['http://one.test', 'https://user@one.test', 'https://one.test/path', 'https://one.test?a=b',
    'https://a https://b https://c https://d https://e']) assert.throws(() => parseRelays(bad));
});

test('failover stays in the selected pool, stops on publisher failure or cancellation', async t => {
  let saved;
  const original = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:()=>saved,setItem:(_,v)=>{saved=v;}}});
  t.after(() => { if (original) Object.defineProperty(globalThis,'localStorage',original); else delete globalThis.localStorage; });
  saveRelays('https://a.test https://b.test');
  const calls = [];
  const send = (status, signal) => sendPodcastRequest(TEXT_RELAY_ENDPOINT, feed, signal, async url => {
    calls.push(url);
    return new Response('',{status});
  });
  await send(429);
  await send(502);
  await assert.rejects(send(503, AbortSignal.abort()), {name:'AbortError'});
  assert.deepEqual(calls, ['https://a.test/text','https://b.test/text','https://b.test/text']);
});

test('shared feed reads allow individual cancellation and enforce a streaming byte limit', async () => {
  const controller = new AbortController();
  let calls = 0;
  const fetchFn = async (_, {signal}) => {
    calls++;
    await Promise.resolve();
    signal.throwIfAborted();
    return new Response('<rss/>');
  };
  const one = fetchRelayText(feed,{fetchFn,signal:controller.signal});
  const two = fetchRelayText(feed,{fetchFn});
  const three = fetchRelayText(feed,{fetchFn});
  controller.abort();
  await assert.rejects(one, {name:'AbortError'});
  for (const response of await Promise.all([two,three])) assert.equal(await response.text(),'<rss/>');
  assert.equal(calls,1);
  await assert.rejects(fetchRelayText(feed,{fetchFn,maxBytes:3}), /size limit/);
});

test('Node relay serves feeds and audio with separate budgets and checks redirect hosts', async t => {
  let time = 0, calls = 0;
  const server = relayServer({now:()=>time, fetcher: async url => {
    calls++;
    if (String(url).endsWith('/redirect')) return Response.redirect('https://unknown.example.net/file');
    if (String(url).endsWith('.mp3')) return new Response('ID3',{headers:{'content-type':'audio/mpeg'}});
    return new Response('<rss><channel/></rss>',{headers:{'content-type':'application/rss+xml'}});
  }});
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  const post = async (path,url) => {
    const res = await fetch('http://127.0.0.1:' + server.address().port + path,{method:'POST',
      headers:{Origin:'https://clavum-figendi.github.io','content-type':'application/json'},body:JSON.stringify({url})});
    return [res.status,await res.text()];
  };
  assert.equal((await post('/text',feed + '/redirect'))[0],502);
  assert.equal(calls,1);
  const audio = () => post('/fetch','https://audio.podigee-cdn.net/file.mp3');
  for (let i=0;i<6;i++) assert.deepEqual(await audio(),[200,'ID3']);
  assert.equal((await audio())[0],429);
  assert.deepEqual(await post('/text',feed),[200,'<rss><channel/></rss>']);
  time += 60000;
  assert.equal((await audio())[0],200);
});
