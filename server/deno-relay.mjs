import {portableRelay} from './portable-relay.mjs';

const feedHosts = (Deno.env.get('FEED_HOSTS') || '').split(',');
Deno.serve({
  hostname: Deno.env.get('HOST') || '127.0.0.1',
  port: Number(Deno.env.get('PORT') || 8788),
}, portableRelay({feedHosts}));
