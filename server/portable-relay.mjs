// Portable Fetch handler shared by the Node and Deno entry points. No Cloudflare
// calls or bindings. The shared protocol still enforces the Pages origin, byte
// limits, request schema, deadlines, per-hop validation and response formats.
import {handle, AUDIO_HOSTS} from './cloudflare-relay.mjs';

const podcastHosts = [...AUDIO_HOSTS, 'podigee.io', 'feeds.feedburner.com', 'feeds.buzzsprout.com',
  'feeds.transistor.fm', 'feeds.simplecast.com', 'feeds.npr.org', 'rss.art19.com', 'feeds.megaphone.fm'];

function budget(max, now) {
  let reset = 0, remaining = 0;
  return {limit() {
    const time = now();
    if (time >= reset) { reset = time + 60000; remaining = max; }
    return {success: remaining-- > 0};
  }};
}

export function portableRelay({fetcher = fetch, now = Date.now, feedHosts = []} = {}) {
  const limits = {RATE_LIMITER: budget(6, now), TEXT_RATE_LIMITER: budget(30, now)};
  const extra = new Set(feedHosts.map(host => host.trim().toLowerCase()).filter(Boolean));
  return request => handle(request, limits, (url, init) => {
    // Unlike Workers, a self-hosted process may have private network access.
    // Restrict every text hop to podcast services or an operator-approved host.
    const host = new URL(url).hostname;
    if (!extra.has(host) && !podcastHosts.some(h => host === h || host.endsWith('.' + h))) throw Error('url');
    return fetcher(url, {...init, credentials: 'omit'});
  });
}
