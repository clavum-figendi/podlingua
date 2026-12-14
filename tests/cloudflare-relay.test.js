import test from 'node:test';import assert from 'node:assert/strict';import {handle} from '../server/cloudflare-relay.mjs';
const origin='https://clavum-figendi.github.io';
test('worker rejects foreign origin, oversized audio and excessive redirects',async()=>{const foreign=new Request('https://relay.test/fetch',{method:'POST',headers:{Origin:'https://evil.test'}});assert.equal((await handle(foreign)).status,403);assert.equal((await handle(req(),{},async()=>new Response('a',{headers:{'Content-Type':'audio/mpeg','Content-Length':String(201*1024*1024)}}))).status,502);let hops=0;assert.equal((await handle(req(),{},async()=>{hops++;return new Response(null,{status:302,headers:{Location:'https://audio.podigee-cdn.net/next.mp3'}});})).status,502);assert.equal(hops,6);});
test('worker rate limit denies before fetching and CORS preflight allows no credentials',async()=>{let calls=0;const r=await handle(req(),{RATE_LIMITER:{limit:async()=>({success:false})}},()=>{calls++;});assert.equal(r.status,429);assert.equal(calls,0);const p=await handle(new Request('https://relay.test/fetch',{method:'OPTIONS',headers:{Origin:origin,'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'content-type'}}));assert.equal(p.status,204);assert.equal(p.headers.get('Access-Control-Allow-Credentials'),null);});const req=(url='https://audio.podigee-cdn.net/test.mp3')=>new Request('https://relay.test/fetch',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({url})});
test('worker streams allowlisted audio, omits caller secrets and rejects forbidden redirects',async()=>{let calls=0;const fetcher=async(url,options)=>{calls++;assert.equal(options.redirect,'manual');assert.equal(options.headers.Authorization,undefined);return new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'audio/mpeg','Content-Length':'3'}});};const out=await handle(req(),{},fetcher);assert.equal(out.status,200);assert.equal((await out.arrayBuffer()).byteLength,3);assert.equal(out.headers.get('Access-Control-Allow-Origin'),origin);assert.equal(calls,1);assert.equal((await handle(req('https://127.0.0.1/x.mp3'),{},fetcher)).status,400);assert.equal(calls,1);assert.equal((await handle(req(),{},async()=>new Response(null,{status:302,headers:{Location:'https://evil.test/x.mp3'}}))).status,502);});

const textReq=url=>new Request('https://relay.test/text',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({url})});
const limiter={TEXT_RATE_LIMITER:{limit:async()=>({success:true})}};
test('relay accepts podcast CDNs and tracking prefixes by exact host or subdomain only',async()=>{
  const {relayAudioURL}=await import('../server/cloudflare-relay.mjs');
  for(const ok of ['https://traffic.megaphone.fm/ABC.mp3','https://dts.podtrac.com/redirect.mp3/x.com/a.mp3','https://anchor.fm/s/1/podcast/play/2/https%3A%2F%2Fx.m4a','https://ondemand.npr.org/a.mp3','https://op3.dev/e/www.buzzsprout.com/1/ep.mp3','https://prfx.byspotify.com/e/play.podtrac.com/npr-1/a.mp3'])assert.equal(relayAudioURL(ok),ok);
  for(const bad of ['https://megaphone.fm.evil.test/a.mp3','https://evilmegaphone.fm/a.mp3','http://traffic.megaphone.fm/a.mp3','https://traffic.megaphone.fm:8443/a.mp3','https://op3.dev.evil.test/e/a.mp3','https://notbyspotify.com/a.mp3'])assert.throws(()=>relayAudioURL(bad));
});
test('text relay returns feeds and transcripts, refuses other content, private hosts and token URLs',async()=>{
  let seen;const fetcher=async(url,options)=>{seen=options;return new Response('﻿  <?xml version="1.0"?><rss/>',{headers:{'Content-Type':'text/html; charset=utf-8'}});};
  const out=await handle(textReq('https://feeds.example.org/show.xml'),limiter,fetcher);
  assert.equal(out.status,200);assert.equal(out.headers.get('Content-Type'),'application/xml; charset=utf-8');assert.match(await out.text(),/<rss\/>/);
  assert.equal(seen.redirect,'manual');assert.equal(seen.headers.Cookie,undefined);
  assert.equal((await handle(textReq('https://feeds.example.org/page'),limiter,async()=>new Response('<html>hi</html>'))).status,502);
  assert.equal((await handle(textReq('https://feeds.example.org/t.vtt'),limiter,async()=>new Response('WEBVTT\n\n00:00.000 --> 00:01.000\nHi'))).headers.get('Content-Type').split(';')[0],'text/vtt');
  for(const bad of ['https://localhost/feed','https://10.0.0.1/feed','https://intranet/feed','https://feeds.example.org/f?token=abc'])assert.equal((await handle(textReq(bad),limiter,fetcher)).status,400);
  assert.equal((await handle(textReq('https://feeds.example.org/f'),limiter,async()=>new Response(null,{status:302,headers:{Location:'https://127.0.0.1/x'}}))).status,502);
  assert.equal((await handle(textReq('https://feeds.example.org/f'),{},fetcher)).status,503,'missing limiter fails closed');
  assert.equal((await handle(textReq('https://feeds.example.org/f'),{TEXT_RATE_LIMITER:{limit:async()=>({success:false})}},fetcher)).status,429);
  // A 20 MB feed (simplecast/art19) fits; only bodies above the 32 MiB cap are refused, and say why.
  const feed20=new Uint8Array(20*1024*1024);feed20.set(new TextEncoder().encode('<rss>'));
  const bigFeed=await handle(textReq('https://feeds.example.org/20mb.xml'),limiter,async()=>new Response(feed20));
  assert.equal(bigFeed.status,200,'20 MiB feed is within the cap');
  const big=new Uint8Array(32*1024*1024+1);big.set(new TextEncoder().encode('<rss>'));
  const over=await handle(textReq('https://feeds.example.org/big.xml'),limiter,async()=>new Response(big));
  assert.equal(over.status,502);
  assert.equal((await over.json()).error,'text_unavailable_text_size','oversize is reported as a size refusal, not a server error');
  const declared=await handle(textReq('https://feeds.example.org/declared.xml'),limiter,async()=>new Response('<rss/>',{headers:{'Content-Length':String(40*1024*1024)}}));
  assert.equal((await declared.json()).error,'text_unavailable_text_size','declared oversize is refused before reading the body');
});

test('validated Podigee handoff is limited to the original episode and removes targeting parameters', async () => {
  const original = 'https://audio.podigee-cdn.net/4321-m-abcd.mp3?source=feed';
  const media = 'https://adswizz.podigee-cdn.net/media/podcast_123_episode_4321_example.mp3?awCollectionId=svo_123&awEpisodeId=4321&source=feed&v=42';
  for (const [first, expected] of [[media + '&aw_0_1st.age=x', media], [media.replaceAll('4321','7654'), undefined], [media.replace('adswizz.', 'other.'), undefined]]) {
    let calls = 0;
    const out = await handle(req(original), {}, async () => Response.redirect(++calls === 1 ? first : 'https://other.example/file.mp3'));
    assert.equal(out.status, 502);
    const data = await out.json();
    assert.equal(data.error, 'audio_unavailable_url');
    assert.equal(data.alternate, expected);
    assert.equal(calls, 2);
  }
});

test('audio streaming accepts chunked media, rejects incomplete bodies and reports format errors', async () => {
  const audio = length => new Response('ID3', {headers:{'content-type':'audio/mpeg', ...(length ? {'content-length':length} : {})}});
  const ok = await handle(req(), {}, async () => audio());
  assert.equal(ok.headers.has('content-length'), false);
  assert.equal(await ok.text(), 'ID3');
  const short = await handle(req(), {}, async () => audio('7'));
  await assert.rejects(short.arrayBuffer(), /interrupted/);
  const html = await handle(req(), {}, async () => new Response('<html>'));
  assert.equal((await html.json()).error, 'audio_unavailable_media_format');
});
