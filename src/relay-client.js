import {relayAudioURL, relayTextURL} from '../server/cloudflare-relay.mjs';
// Browser side of the Podlingua Cloudflare relay. URL policy is shared with the Worker itself.
import {RELAY_ORIGIN, relayOrigins, sendPodcastRequest} from './relay-pool.js';
export {RELAY_ORIGIN};
export const AUDIO_RELAY_ENDPOINT = RELAY_ORIGIN + '/fetch', TEXT_RELAY_ENDPOINT = RELAY_ORIGIN + '/text';
const allowed = (check, value) => { try { check(value); return true; } catch { return false; } };
export const supportsAudioRelay = value => allowed(relayAudioURL, value);
export const supportsTextRelay = value => allowed(relayTextURL, value);
export const relayRequest = sendPodcastRequest;

const pending = new Map();
// One network read for overlapping feed previews, subscriptions and refreshes.
// Each caller has a separate body and may cancel without breaking the others.
export async function fetchRelayText(url, {signal, fetchFn = fetch, endpoint = TEXT_RELAY_ENDPOINT, maxBytes = 32 * 1024 * 1024} = {}) {
  if (!supportsTextRelay(url)) throw Object.assign(new Error('This address cannot use the Podlingua relay (private, local or tokenized link).'), {code: 'RELAY_UNSUPPORTED'});
  signal?.throwIfAborted();
  const key = JSON.stringify([relayOrigins(), endpoint, url, maxBytes]);
  let task = pending.get(key);
  if (!task || task.fetchFn !== fetchFn || task.controller.signal.aborted) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException('Relay timed out', 'TimeoutError')), 45000);
    task = {controller, fetchFn, users: 0};
    task.result = readText(url, controller.signal, fetchFn, endpoint, maxBytes).finally(() => {
      clearTimeout(timer);
      if (pending.get(key) === task) pending.delete(key);
    });
    pending.set(key, task);
  }
  task.users++;
  let abort;
  try {
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal?.addEventListener('abort', abort, {once:true});
    });
    const {bytes, type} = await Promise.race([task.result, cancelled]);
    return new Response(bytes, {headers:{'content-type':type}});
  } finally {
    signal?.removeEventListener('abort', abort);
    if (!--task.users && pending.get(key) === task) task.controller.abort();
  }
}

async function readText(url, signal, fetchFn, endpoint, maxBytes) {
  let response;
  try { response = await relayRequest(endpoint, url, signal, fetchFn); }
  catch (error) { if (signal?.aborted) throw error; throw new Error('Could not reach the Podlingua relay. Check your connection and try again later.'); }
  if (response.status === 429) throw new Error('The Podlingua relay is busy. Wait a minute and try again.');
  if (response.status === 404) throw new Error('The Podlingua relay does not fetch feeds yet. Import the feed file or use your own proxy.');
  if (!response.ok) {
    const {error = ''} = await response.json().catch(() => ({}));
    if (/text_size/.test(error)) throw new Error('That feed or transcript is larger than the relay’s 32 MB limit. Import it as a file instead.');
    throw new Error(/text_format/.test(error) ? 'That address did not return a podcast feed or transcript.' : `The podcast server refused the relay (${/text_(\d{3})/.exec(error)?.[1] || 'HTTP ' + response.status}).`);
  }
  const reader = response.body?.getReader(), chunks = [];
  let size = 0;
  try {
    if (Number(response.headers.get('content-length')) > maxBytes) throw new Error('Response exceeds the size limit.');
    if (!reader) throw new Error('The relay returned no data.');
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error('Response exceeds the size limit.');
      chunks.push(value);
    }
    return {bytes: new Blob(chunks), type: response.headers.get('content-type') || 'application/xml'};
  } finally { await reader?.cancel().catch(() => {}); }
}
