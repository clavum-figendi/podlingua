import {relayAudioURL, relayTextURL} from '../server/cloudflare-relay.mjs';
// Browser side of the Podlingua Cloudflare relay. URL policy is shared with the Worker itself.
export const RELAY_ORIGIN = 'https://podlingua-audio.clavum-figendi.workers.dev';
export const AUDIO_RELAY_ENDPOINT = RELAY_ORIGIN + '/fetch', TEXT_RELAY_ENDPOINT = RELAY_ORIGIN + '/text';
const allowed = (check, value) => { try { check(value); return true; } catch { return false; } };
export const supportsAudioRelay = value => allowed(relayAudioURL, value);
export const supportsTextRelay = value => allowed(relayTextURL, value);
export const relayRequest = (endpoint, url, signal, fetchFn = fetch) => fetchFn(endpoint, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({url}), signal, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store'});

/** Fetches a feed, transcript or chapters file through the relay; resolves to a buffered Response. */
export async function fetchRelayText(url, {signal, fetchFn = fetch, endpoint = TEXT_RELAY_ENDPOINT, maxBytes = 32 * 1024 * 1024} = {}) {
  if (!supportsTextRelay(url)) throw Object.assign(new Error('This address cannot use the Podlingua relay (private, local or tokenized link).'), {code: 'RELAY_UNSUPPORTED'});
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
  if (Number(response.headers.get('content-length')) > maxBytes) throw new Error('Response exceeds the size limit.');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxBytes) throw new Error('Response exceeds the size limit.');
  return new Response(bytes, {status: 200, headers: {'content-type': response.headers.get('content-type') || 'application/xml'}});
}
