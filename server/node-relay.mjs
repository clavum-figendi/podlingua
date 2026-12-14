import {createServer} from 'node:http';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {pathToFileURL} from 'node:url';
import {portableRelay} from './portable-relay.mjs';

export function relayServer(options) {
  const serve = portableRelay(options);
  return createServer(async (req, res) => {
    const controller = new AbortController();
    res.once('close', () => { if (!res.writableFinished) controller.abort(); });
    try {
      const request = new Request('http://localhost' + req.url, {
        signal: controller.signal, method: req.method, headers: req.headers,
        ...(req.method === 'POST' ? {body: Readable.toWeb(req), duplex:'half'} : {}),
      });
      const response = await serve(request);
      if (controller.signal.aborted) return response.body?.cancel();
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) await pipeline(Readable.fromWeb(response.body), res);
      else res.end();
    } catch {
      if (res.headersSent) res.destroy();
      else if (!res.destroyed) res.writeHead(500).end();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  relayServer({feedHosts: (process.env.FEED_HOSTS || '').split(',')})
    .listen(Number(process.env.PORT || 8787), process.env.HOST || '127.0.0.1');
}
