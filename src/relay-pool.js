// Podcast addresses only. AI requests and private feeds never use this pool.
export const RELAY_ORIGIN = 'https://podlingua-audio.clavum-figendi.workers.dev';
const key = 'podlingua.podcast-relays.v1';

export function parseRelays(value) {
  const origins = new Set();
  for (const line of value.split(/\s+/).filter(Boolean)) {
    let u;
    try { u = new URL(line); } catch { throw new Error('Enter one complete relay address per line.'); }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    if ((u.protocol !== 'https:' && !(loopback && u.protocol === 'http:')) ||
        u.username || u.password || u.pathname !== '/' || u.search || u.hash)
      throw new Error('Use a bare HTTPS origin or HTTP on localhost, without a path or credentials.');
    origins.add(u.origin);
  }
  if (origins.size > 4) throw new Error('Choose at most four podcast relays.');
  return [...origins];
}

export function relayOrigins() {
  let saved;
  try { saved = globalThis.localStorage?.getItem(key); } catch { /* storage unavailable */ }
  return saved ? parseRelays(saved) : [RELAY_ORIGIN];
}

let cursor = 0;
export function saveRelays(value) {
  const origins = parseRelays(value);
  if (origins.length) localStorage.setItem(key, origins.join('\n'));
  else localStorage.removeItem(key);
  cursor = 0;
}

export function relayLabel() {
  return relayOrigins().map(origin => origin === RELAY_ORIGIN ? 'Podlingua Cloudflare' : new URL(origin).host).join(', ');
}

// Rotate only within the explicitly selected pool. A publisher error (502)
// is final. Never retry after receiving a successful stream or on cancellation.
export async function sendPodcastRequest(endpoint, url, signal, fetchFn = fetch) {
  const standard = [RELAY_ORIGIN + '/fetch', RELAY_ORIGIN + '/text'].includes(endpoint);
  const routes = standard ? relayOrigins().map(origin => origin + new URL(endpoint).pathname) : [endpoint];
  const start = routes.length > 1 ? cursor++ % routes.length : 0;
  for (let i = 0; i < routes.length; i++) {
    signal?.throwIfAborted();
    const last = i === routes.length - 1;
    // Bound the wait for headers from an offline server. Leave a successful
    // body under the original caller's deadline, including large audio files.
    const attempt = !last && AbortSignal.any ? new AbortController() : null;
    const timer = attempt && setTimeout(() => attempt.abort(new DOMException('Relay timed out', 'TimeoutError')), 9000);
    let response;
    try {
      response = await fetchFn(routes[(start + i) % routes.length], {
        method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({url}),
        signal:attempt ? AbortSignal.any(signal ? [signal, attempt.signal] : [attempt.signal]) : signal,
        credentials:'omit', referrerPolicy:'no-referrer', redirect:'error', cache:'no-store',
      });
    } catch (error) {
      if (last || signal?.aborted || (error.name === 'AbortError' && !attempt?.signal.aborted)) throw error;
      continue;
    } finally { clearTimeout(timer); }
    if (last || ![429, 503, 504].includes(response.status)) return response;
    await response.body?.cancel().catch(() => {});
  }
}
