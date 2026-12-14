import test from 'node:test';import assert from 'node:assert/strict';import {fetchRelayAudio,supportsAudioRelay,AUDIO_RELAY_ENDPOINT} from '../src/audio-relay-client.js';
test('relay network errors identify Cloudflare without retrying',async()=>{let calls=0;await assert.rejects(()=>fetchRelayAudio('https://audio.podigee-cdn.net/test.mp3',{consent:true,endpoint:'https://relay.example.test/fetch',fetchFn:async()=>{calls++;throw new TypeError('Failed to fetch');}}),/Cloudflare audio relay/);assert.equal(calls,1);});
test('relay is explicit, narrowly supported and never sends keys or follows redirects',async()=>{let calls=0;const url='https://audio.podigee-cdn.net/test.mp3?source=feed',fetchFn=async(endpoint,options)=>{calls++;assert.equal(endpoint,'https://relay.example.test/fetch');assert.equal(options.method,'POST');assert.equal(options.credentials,'omit');assert.equal(options.redirect,'error');assert.deepEqual(options.headers,{'Content-Type':'application/json'});assert.deepEqual(JSON.parse(options.body),{url});return new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'audio/mpeg','Content-Length':'3'}});};await assert.rejects(()=>fetchRelayAudio(url,{fetchFn}),/permission/i);assert.equal(calls,0);assert.equal(supportsAudioRelay('https://audio.podigee-cdn.net.evil.test/x.mp3'),false);await assert.rejects(()=>fetchRelayAudio('https://other.test/x.mp3',{consent:true,fetchFn}),/supported/i);assert.equal(calls,0);const audio=await fetchRelayAudio(url,{consent:true,fetchFn,endpoint:'https://relay.example.test/fetch'});assert.equal(audio.size,3);assert.equal(calls,1);});

const gag = 'https://audio.podigee-cdn.net/2659033-m-dd071147a30a77531ea5a75e54d66281.mp3?source=feed';
const unavailable = (error, alternate) => Response.json({error, alternate}, {status: 502});
test('cf-3 GAG584 redirect failure recovers directly from the same publisher and episode', async () => {
  const requests = [];
  const audio = await fetchRelayAudio(gag, {consent: true, fetchFn: async (url, options) => {
    requests.push(url);
    if (url === AUDIO_RELAY_ENDPOINT) return unavailable('audio_unavailable_url');
    assert.equal(new URL(url).hostname, 'adswizz.podigee-cdn.net');
    assert.equal(new URL(url).searchParams.get('awEpisodeId'), '2659033');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.referrerPolicy, 'no-referrer');
    return new Response('ID3', {headers: {'content-type': 'audio/mpeg'}});
  }});
  assert.equal(requests.length, 2);
  assert.equal(await audio.text(), 'ID3');
});

test('relay reports safe failure reasons and never tries an unrelated or private destination', async () => {
  const original = gag.replace('2659033', '2659034');
  for (const [code, expected] of [['url', /unsupported address/], ['media_403_sized', /HTTP 403/], ['media_200_unsized', /file size/], ['media_size', /200 MB/], ['network', /502/]]) {
    let calls = 0;
    await assert.rejects(fetchRelayAudio(original, {consent: true, fetchFn: async () => {
      calls++;
      return unavailable('audio_unavailable_' + code, 'https://example.com/wrong.mp3');
    }}), e => expected.test(e.message) && e.code === 'MEDIA_NETWORK_BLOCKED');
    assert.equal(calls, 1);
  }
  assert.equal(supportsAudioRelay(gag + '&token=private'), false);
});

test('fallback preserves cancellation, media validation and the user download budget', async () => {
  const controller = new AbortController();
  const options = {consent: true, signal: controller.signal, maxMB: 1};
  await assert.rejects(fetchRelayAudio(gag, {...options, fetchFn: async url => url === AUDIO_RELAY_ENDPOINT
    ? unavailable('audio_unavailable_url') : new Response('ID3', {headers: {'content-type':'audio/mpeg', 'content-length':'2097152'}})}), /budget/);
  await assert.rejects(fetchRelayAudio(gag, {...options, fetchFn: async url => url === AUDIO_RELAY_ENDPOINT
    ? unavailable('audio_unavailable_url') : new Response('<html>', {headers: {'content-type':'text/html'}})}), /unsupported address/);
  let calls = 0;
  await assert.rejects(fetchRelayAudio(gag, {...options, fetchFn: async () => {
    calls++;
    controller.abort();
    return unavailable('audio_unavailable_url');
  }}), {name:'AbortError'});
  assert.equal(calls, 1);
});

test('automatic GAG584 recovery skips relay traffic when the publisher CDN works', async () => {
  const calls = [];
  const audio = await fetchRelayAudio(gag,{consent:true,preferDirect:true,fetchFn:async url => {
    calls.push(new URL(url).hostname);
    return new Response('ID3',{headers:{'content-type':'audio/mpeg'}});
  }});
  assert.equal(await audio.text(),'ID3');
  assert.deepEqual(calls,['adswizz.podigee-cdn.net']);
});
