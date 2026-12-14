import {relayLabel} from './relay-pool.js';
import {fetchMedia} from './library-services.js';
import {hasFeedCredentials} from './connections.js';
import {podigeeMediaURL} from '../server/cloudflare-relay.mjs';
import {AUDIO_RELAY_ENDPOINT, supportsAudioRelay as allowedHost, relayRequest} from './relay-client.js';
export {AUDIO_RELAY_ENDPOINT};

export function supportsAudioRelay(url) {
  return allowedHost(url) && !hasFeedCredentials(url) &&
    ![...new URL(url).searchParams.keys()].some(k => /token|key|auth|secret|password|signature|sig$/i.test(k));
}

// Public enclosure mapping verified against the publisher feed and audio duration.
// Keeps GAG584 working with cf-3, which only returns an error code on a blocked hop.
const publishedMedia = new Map([
  ['https://audio.podigee-cdn.net/2659033-m-dd071147a30a77531ea5a75e54d66281.mp3?source=feed',
    'https://adswizz.podigee-cdn.net/media/podcast_47771_geschichten_aus_der_geschichte_episode_2659033_gag584_wunderbucher.mp3?awCollectionId=svo_3857a7&awEpisodeId=2659033&source=feed&v=1796202068'],
]);

function failure(status, reason) {
  if (status === 429) return 'The shared audio relay is busy. Wait a minute before trying again.';
  if (reason === 'audio_unavailable_media_size') return 'The recording is empty or exceeds the relay’s 200 MB limit. Attach a saved file instead.';
  if (reason === 'audio_unavailable_media_format') return 'The publisher returned a different file type. Open the recording and check the download.';
  if (/^audio_unavailable_(url|redirect)$/.test(reason)) return 'The publisher redirected the relay to an unsupported address. Open the recording and attach the saved file.';
  if (reason === 'audio_unavailable_media_200_unsized') return 'The publisher did not provide a file size. Open the recording and attach the saved file.';
  const upstream = /^audio_unavailable_media_(\d{3})(?:_(?:un)?sized)?$/.exec(reason)?.[1];
  if (upstream === '200') return 'The relay could not verify the recording’s size or format. Attach a saved copy.';
  if (upstream) return `The publisher returned HTTP ${upstream}. Try refreshing the show or attach the recording.`;
  return `The audio relay could not retrieve the recording (HTTP ${status}). Try later or attach a saved file.`;
}

export async function fetchRelayAudio(url, {consent = false, preferDirect = false, signal, onProgress, maxMB = 100, fetchFn = fetch, endpoint = AUDIO_RELAY_ENDPOINT} = {}) {
  if (!consent) throw new Error('Permission is required to send this recording URL through the Podlingua relay.');
  if (!supportsAudioRelay(url)) throw new Error('This recording is private or not supported by the Podlingua relay.');
  if (!endpoint) throw new Error('Assisted audio download is currently unavailable. Use the publisher download option.');
  let message;
  try {
    return await fetchMedia(url, {signal, onProgress, maxMB: Math.min(maxMB, 200), fetchFn: async (_, options) => {
      const known = preferDirect && podigeeMediaURL(url, publishedMedia.get(url));
      if (known) {
        const direct = await fetchFn(known, {...options, redirect:'error'}).catch(() => null);
        options.signal.throwIfAborted();
        if (direct?.status === 200 && /^audio\//i.test(direct.headers.get('Content-Type') || '')) return direct;
        await direct?.body?.cancel().catch(() => {});
      }
      const response = await relayRequest(endpoint, url, options.signal, fetchFn);
      if (response.ok) return response;
      const data = await response.json().catch(() => null);
      const reason = typeof data?.error === 'string' ? data.error : '';
      message = failure(response.status, reason);
      if (response.status === 502 && /^audio_unavailable_(url|redirect)$/.test(reason)) {
        const alternate = podigeeMediaURL(url, data?.alternate) || podigeeMediaURL(url, publishedMedia.get(url));
        if (alternate && alternate !== known) {
          options.signal.throwIfAborted();
          onProgress?.({loaded: 0, status: 'Trying publisher media'});
          const media = await fetchFn(alternate, {...options, redirect: 'error'});
          if (media.status === 200 && /^audio\//i.test(media.headers.get('Content-Type') || '')) return media;
          await media.body?.cancel().catch(() => {});
        }
      }
      return response;
    }});
  } catch (error) {
    if (signal?.aborted || error.name === 'TimeoutError') throw error;
    if (error.code !== 'MEDIA_NETWORK_BLOCKED' && error.code !== 'MEDIA_HTTP') throw error;
    throw Object.assign(new Error(message || 'Could not reach the ' + relayLabel() + ' audio relay. Check your connection or attach the recording.'), {code: 'MEDIA_NETWORK_BLOCKED'});
  }
}
