// Podlingua podcast relay (Cloudflare Worker, cf-4). Deploy as worker.mjs with cloudflare-metadata.json.
// POST /fetch {url}: public audio from known podcast hosting/tracking hosts (exact host or subdomain).
// POST /text  {url}: a feed, transcript or chapters file from any public HTTPS host, accepted only
//                    when the body is XML, JSON, WebVTT or SRT. No cookies, keys or caller headers
//                    are forwarded; redirects are revalidated hop by hop; nothing is stored.
const ORIGIN = 'https://clavum-figendi.github.io', MAX = 200 * 1024 * 1024, MAX_TEXT = 32 * 1024 * 1024, VERSION = 'cf-4';
// Podcast hosting CDNs, tracking/measurement redirectors and public broadcasters' audio hosts.
export const AUDIO_HOSTS = [
  'podigee-cdn.net', 'libsyn.com', 'libsynpro.com', 'megaphone.fm', 'simplecastaudio.com', 'simplecast.com', 'buzzsprout.com',
  'spreaker.com', 'acast.com', 'podbean.com', 'anchor.fm', 'd3ctxlq1ktw2nl.cloudfront.net', 'art19.com', 'omnycontent.com', 'omny.fm',
  'captivate.fm', 'transistor.fm', 'ausha.co', 'audioboom.com', 'blubrry.com', 'blubrry.net', 'sndcdn.com', 'redcircle.com', 'iono.fm',
  'castos.com', 'fireside.fm', 'rss.com', 'podomatic.com', 'pinecast.com', 'whooshkaa.com', 'zencastr.com', 'podcloud.fr', 'castbox.fm',
  'podtrac.com', 'pdst.fm', 'chrt.fm', 'chtbl.com', 'pscrb.fm', 'mgln.ai', 'arttrk.com', 'claritaspod.com', 'swap.fm', 'adswizz.com',
  'podscribe.com', 'pfx.vpixl.com', 'injector.simplecastaudio.com', 'dts.podtrac.com', 'tracking.feedpress.it', 'feedpress.me',
  'op3.dev', 'byspotify.com',
  'npr.org', 'bbci.co.uk', 'bbc.co.uk', 'radiofrance.fr', 'radiofrance-podcast.net', 'srf.ch', 'rts.ch', 'rsi.ch', 'wdr.de', 'br.de',
  'ndr.de', 'swr.de', 'hr.de', 'mdr.de', 'deutschlandradio.de', 'ardmediathek.de', 'orf.at', 'cbc.ca', 'abc.net.au', 'rnz.co.nz',
  'rtve.es', 'rai.it', 'nporadio.nl', 'dr.dk', 'nrk.no', 'sverigesradio.se', 'yle.fi', 'rte.ie',
];
const PRIVATE_HOST = /^(localhost|.*\.local|.*\.internal|.*\.lan|.*\.home\.arpa)$/i;
const IP_LITERAL = /^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:.]+\])$/i;
function publicHttps(value) {
  if (typeof value !== 'string' || value.length > 8000 || /[\s\\#]/.test(value)) throw Error('url');
  const u = new URL(value);
  if (u.protocol !== 'https:' || u.username || u.password || u.hash || (u.port && u.port !== '443') || !u.hostname.includes('.') || PRIVATE_HOST.test(u.hostname) || IP_LITERAL.test(u.hostname)) throw Error('url');
  return u;
}
const hostMatches = (host, list) => list.some(h => host === h || host.endsWith('.' + h));
/** Validates an audio URL the relay may fetch; shared with the browser client. */
export function relayAudioURL(value) { const u = publicHttps(value); if (!hostMatches(u.hostname.toLowerCase(), AUDIO_HOSTS)) throw Error('url'); return u.href; }
/** Validates a feed/transcript URL; tokens in the query are refused so private subscriptions never transit the relay. */
export function relayTextURL(value) { const u = publicHttps(value); if ([...u.searchParams.keys()].some(k => /token|key|auth|secret|password|signature|sig$/i.test(k))) throw Error('url'); return u.href; }

// Podigee's feed endpoint redirects to its CORS-enabled media host. Some
// downstream ad redirects are unavailable to Workers. Only return the public
// media path for the same episode, without ad targeting or arbitrary parameters.
export function podigeeMediaURL(enclosure, destination) {
  try {
    const original = publicHttps(enclosure), media = publicHttps(destination);
    if (original.hostname !== 'audio.podigee-cdn.net' || media.hostname !== 'adswizz.podigee-cdn.net') return;
    const id = /^\/(\d+)-[a-z]-[a-f0-9]+\.mp3$/i.exec(original.pathname)?.[1];
    if (!id || !/^\/media\/[a-z0-9_-]+\.mp3$/i.test(media.pathname) || !media.pathname.includes('_episode_' + id + '_')) return;
    const collection = media.searchParams.get('awCollectionId'), version = media.searchParams.get('v');
    if (media.searchParams.get('awEpisodeId') !== id || !/^svo_[a-z0-9]+$/i.test(collection || '') || !/^\d+$/.test(version || '')) return;
    media.search = new URLSearchParams({awCollectionId: collection, awEpisodeId: id, source: 'feed', v: version});
    return media.href;
  } catch { return; }
}

const headers = {'Access-Control-Allow-Origin': ORIGIN, 'Vary': 'Origin', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'};
const reply = (status, error, alternate) => new Response(JSON.stringify({error, alternate}), {status, headers: {...headers, 'Content-Type': 'application/json'}});
async function body(request) {
  const reader = request.body?.getReader(); if (!reader) throw Error('body');
  let size = 0; const chunks = [];
  try {
    for (;;) { const {done, value} = await reader.read(); if (done) break; size += value.byteLength; if (size > 8192) throw Error('body'); chunks.push(value); }
    const bytes = new Uint8Array(size); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return JSON.parse(new TextDecoder().decode(bytes));
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
/** Recognizes feed/transcript formats from the first bytes (after a BOM and whitespace). */
export function textKind(bytes) {
  const head = new TextDecoder().decode(bytes.subarray(0, 1024)).replace(/^﻿/, '').trimStart();
  if (/^<(\?xml|rss|feed|rdf:RDF|opml)\b/i.test(head)) return 'application/xml';
  if (/^[[{]/.test(head)) return 'application/json';
  if (/^WEBVTT/.test(head)) return 'text/vtt';
  if (/^\d+\r?\n\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s+-->/.test(head)) return 'application/x-subrip';
  return '';
}
async function follow(url, validate, accept, fetcher, signal, onFirstRedirect) {
  for (let hops = 0; hops <= 5; hops++) {
    const upstream = await fetcher(url, {method: 'GET', redirect: 'manual', headers: {Accept: accept, 'Accept-Encoding': 'identity', 'User-Agent': 'Podlingua-relay/2 (+https://github.com/clavum-figendi/podlingua)'}, signal});
    if (![301, 302, 303, 307, 308].includes(upstream.status)) return upstream;
    const location = upstream.headers.get('Location'); await upstream.body?.cancel();
    if (hops === 5 || !location) throw Error('redirect');
    url = validate(new URL(location, url).href);
    if (!hops) onFirstRedirect?.(url);
  }
  throw Error('redirect');
}
async function audio(url, fetcher, control, clean) {
  let alternate, upstream;
  try {
    upstream = await follow(url, relayAudioURL, 'audio/*,video/mp4;q=0.5', fetcher, control.signal,
      next => { alternate = podigeeMediaURL(url, next); });
  } catch (error) {
    if (alternate && ['url', 'redirect'].includes(error.message)) error.alternate = alternate;
    throw error;
  }
  const type = upstream.headers.get('Content-Type') || '', raw = upstream.headers.get('Content-Length'), length = Number(raw);
  let failure;
  if (upstream.status !== 200) failure = 'media_' + upstream.status;
  else if (!/^(audio\/|video\/mp4(?:;|$))/i.test(type)) failure = 'media_format';
  else if (!upstream.body || (raw !== null && (!/^\d+$/.test(raw) || !Number.isSafeInteger(length) || length < 1 || length > MAX))) failure = 'media_size';
  if (failure) { await upstream.body?.cancel().catch(() => {}); throw Error(failure); }
  const reader = upstream.body.getReader(); let total = 0;
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const {done, value} = await reader.read();
        if (done) { if (!total || (raw !== null && total !== length)) throw Error('length'); clean(); controller.close(); return; }
        total += value.byteLength; if (total > (raw === null ? MAX : length)) throw Error('size'); controller.enqueue(value);
      } catch { clean(); control.abort(); await reader.cancel().catch(() => {}); controller.error(Error('Audio transfer interrupted')); }
    },
    async cancel() { clean(); control.abort(); await reader.cancel().catch(() => {}); },
  });
  return new Response(stream, {headers: {...headers, 'Content-Type': type, ...(raw === null ? {} : {'Content-Length': String(length)})}});
}
async function text(url, fetcher, control) {
  const upstream = await follow(url, relayTextURL, 'application/rss+xml,application/atom+xml,application/xml,text/xml,application/json,text/vtt,*/*;q=0.1', fetcher, control.signal);
  if (upstream.status !== 200 || !upstream.body) { await upstream.body?.cancel().catch(() => {}); throw Error('text_' + upstream.status); }
  // A declared length over the cap is a size refusal, not a server error: report text_size so the client can say so.
  if (Number(upstream.headers.get('Content-Length')) > MAX_TEXT) { await upstream.body.cancel().catch(() => {}); throw Error('text_size'); }
  const reader = upstream.body.getReader(), chunks = []; let total = 0;
  try { for (;;) { const {done, value} = await reader.read(); if (done) break; total += value.byteLength; if (total > MAX_TEXT) throw Error('text_size'); chunks.push(value); } }
  finally { await reader.cancel().catch(() => {}); }
  const bytes = new Uint8Array(total); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const kind = textKind(bytes);
  if (!kind) throw Error('text_format');
  const charset = /charset=([\w-]+)/i.exec(upstream.headers.get('Content-Type') || '')?.[1];
  return new Response(bytes, {headers: {...headers, 'Content-Type': kind + (charset ? `; charset=${charset}` : ''), 'Content-Length': String(total)}});
}
const ROUTES = {'/fetch': {validate: relayAudioURL, limiter: 'RATE_LIMITER', required: false, run: audio, deadline: 240000, reason: 'audio_unavailable_'},
  '/text': {validate: relayTextURL, limiter: 'TEXT_RATE_LIMITER', required: true, run: text, deadline: 30000, reason: 'text_unavailable_'}};

export async function handle(request, env = {}, fetcher = fetch) {
  const path = new URL(request.url).pathname;
  if (path === '/health' && request.method === 'GET') return new Response(JSON.stringify({ok: true, version: VERSION, maxBytes: MAX, maxTextBytes: MAX_TEXT, routes: Object.keys(ROUTES)}), {headers: {...headers, 'Content-Type': 'application/json'}});
  const route = ROUTES[path];
  if (!route) return reply(404, 'not_found');
  if (request.headers.get('Origin') !== ORIGIN) return reply(403, 'origin_denied');
  if (request.method === 'OPTIONS') {
    const requested = (request.headers.get('Access-Control-Request-Headers') || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
    if (request.headers.get('Access-Control-Request-Method') !== 'POST' || requested.some(h => h !== 'content-type')) return reply(403, 'preflight_denied');
    return new Response(null, {status: 204, headers: {...headers, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type'}});
  }
  if (request.method !== 'POST') return reply(405, 'method_denied');
  if (!/^application\/json(?:;.*)?$/i.test(request.headers.get('Content-Type') || '')) return reply(415, 'content_type');
  if (Number(request.headers.get('Content-Length')) > 8192) return reply(413, 'body_limit');
  let url;
  try { const data = await body(request); if (!data || Object.keys(data).length !== 1) throw Error('body'); url = route.validate(data.url); } catch { return reply(400, 'invalid_request'); }
  const limiter = env[route.limiter];
  if (!limiter && route.required) return reply(503, 'limiter_unavailable');
  if (limiter) { const result = await limiter.limit({key: request.headers.get('CF-Connecting-IP') || 'unknown'}); if (!result.success) return reply(429, 'rate_limit'); }
  const control = new AbortController(), abort = () => control.abort(); request.signal?.addEventListener('abort', abort, {once: true});
  const timer = setTimeout(abort, route.deadline), clean = () => { clearTimeout(timer); request.signal?.removeEventListener('abort', abort); };
  try {
    const response = await route.run(url, fetcher, control, clean);
    if (route.run === text) clean();
    return response;
  } catch (error) {
    clean(); control.abort();
    const reason = /^(url|redirect|media_(\d{3}|format|size)|text_(\d{3}|size|format))$/.test(error.message) ? error.message : 'network';
    return reply(502, route.reason + reason, route.run === audio && error.alternate ? podigeeMediaURL(url, error.alternate) : undefined);
  }
}
export default {fetch(request, env) { return handle(request, env); }};
