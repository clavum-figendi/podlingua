# Restricted audio relay

## Run a personal podcast relay

Choose one of these standalone servers from the repository root. Neither requires npm dependencies or a Cloudflare account.

```sh
# Node 22 or newer
node server/node-relay.mjs
# Deno 2
deno run --allow-env=PORT,HOST,FEED_HOSTS --allow-net server/deno-relay.mjs
```

Open **Settings → Advanced → Podcast relays** in the published app. Replace the default with `http://127.0.0.1:8787` for Node or `http://127.0.0.1:8788` for Deno. Choose **Apply servers**, then confirm. Local network access may require browser permission. Use a trusted HTTPS origin on other devices. The address must serve the routes at its root. Verify with `curl http://127.0.0.1:8787/health`. The version identifies the shared protocol.

- Both default to loopback. Override `HOST` and `PORT` as needed. Only the app origin `https://clavum-figendi.github.io` is accepted for browser requests. Origin checks are not authentication. Keep these personal servers private, restrict outbound access to public networks and set bandwidth limits before exposing a service.
- Each process shares a one-minute budget of six audio and thirty text requests among all clients. Restarting resets the counters. Audio streams up to 200 MiB. Text is bounded to 32 MiB. The host list in `portable-relay.mjs` restricts feeds and redirects. Add exact trusted feed hostnames with `FEED_HOSTS=feeds.example.com,transcripts.example.com`. Audio still uses the shared podcast audio list.
- Up to four trusted origins rotate per request. Only network failures, HTTP 429, 503 and 504 allow another server to be tried. The app never silently adds the default to a custom list. Clearing it via **Use default** restores Cloudflare. Each selected operator can see the podcast URL and content. AI services, including the separate DeepL relay, are unchanged.

## Worker source update (cf-4)

The Worker requires a separate deployment. Publishing GitHub Pages only updates the browser client. After uploading cf-4, check that `/health` reports `cf-4` and both routes. Keep the existing limiter bindings.

- A rejected redirect downstream of Podigee may include an optional `alternate` in the 502 JSON. Both ends require the exact Podigee host, the same numeric episode ID in the feed URL, path and query, and a public MP3 path. Only collection, episode, source and version parameters remain. The browser tries it once, without credentials or redirects and within the original byte limit. The cf-3 fallback for GAG584 matches the exact public feed enclosure.
- Audio may stream without a declared length. The Worker counts actual bytes, aborts above 200 MiB, and rejects empty and truncated bodies. Errors distinguish media size, format, upstream status, and redirect failures.
- The client keeps rate limits, network failures and unsupported links distinct. Automatic relay fallback skips configured proxies, session-authenticated URLs and token-like query parameters.

## Current deployment: Cloudflare Workers (cf-3, deployed 2026-12-07)

Source: `cloudflare-relay.mjs`. Endpoint origin: `https://podlingua-audio.clavum-figendi.workers.dev`. This runs in the dedicated Podlingua account (Workers Free), not a personal server. The frontend remains on GitHub Pages.

**cf-3 is live.** It widens the relay from two Podigee hosts to podcasts in general, adds `/text`, and closes the two gaps found while verifying cf-2. Verified after deploy: `GET /health` reports `{"version":"cf-3","maxBytes":209715200,"maxTextBytes":33554432,"routes":["/fetch","/text"]}`; settings show both rate limiters, `compatibility_date` 2026-11-17, sampled observability with query redaction and `logpush` off; the uploaded module digest is checked against the committed source before the upload, and no account upgrade or billing change was made.

cf-3 changes against cf-2:
- `AUDIO_HOSTS` gains `op3.dev` (Podcasting 2.0 prefix) and `byspotify.com` (covers the `prfx.byspotify.com` hop in NPR/Spotify chains). A live NPR chain that failed with `audio_unavailable_url` under cf-2 now resolves.
- `/text` accepts bodies up to **32 MiB**, matching the app's own feed parser budget, so large Simplecast/Art19 feeds (~20 MB) no longer fail.
- An oversize body now reports `text_size` (`502 text_unavailable_text_size`) instead of reusing the upstream status code, so a size refusal is distinguishable from a server error. The client says the feed exceeds the relay's 32 MB limit and offers file import.

Live checks after deploy, from the real Pages origin and a plain client: Buzzsprout and NPR feeds via `/text`, a Buzzsprout MP3 via `/fetch` (200, `audio/mpeg`, real `ID3` frames, streamed), the full NPR redirect chain (swap.fm → byspotify → podtrac → simplecastaudio), foreign `Origin` 403, preflight 204, `GET` 405, tokenized URL and private address 400, non-allowlisted audio host 400.

Original cf-3 deployment: upload the module as `worker.mjs` with `cloudflare-metadata.json` via the Workers multipart API (same Worker name, so the URL is unchanged). The metadata now binds **two** rate limiters: `RATE_LIMITER` (audio, 6 requests per IP per 60 s) and `TEXT_RATE_LIMITER` (feeds/transcripts, 30 per IP per 60 s, namespace `1002`). `/text` fails closed (HTTP 503) when its limiter binding is missing. Check `GET /health`: it must report `"version":"cf-3"` and both routes.

- `POST /fetch {url}` — audio. Host must equal or be a subdomain of an entry in `AUDIO_HOSTS` (major podcast CDNs such as Libsyn, Megaphone, Simplecast, Buzzsprout, Spreaker, Acast, Podbean, Anchor/Spotify, Art19, Omny, Captivate, Transistor, Ausha, Audioboom, Blubrry, SoundCloud; measurement redirectors such as Podtrac, pdst.fm, Chartable, Podscribe, Claritas, ART19 tracking; and public broadcasters). Every redirect hop is revalidated against the same list. HTTPS on port 443 only, no IP literals or local names, `audio/*` or `video/mp4`, declared `Content-Length` ≤ 200 MiB, streamed byte counting, 240-second deadline.
- `POST /text {url}` — a feed, transcript or chapters file from **any** public HTTPS host. Query parameters that look like secrets (`token`, `key`, `auth`, `secret`, `password`, `signature`, `sig`) are refused so private subscriptions never transit the relay; IP literals, `localhost` and single-label/`.local`/`.internal`/`.lan` names are refused; redirects are revalidated. The body is buffered (≤ 32 MiB) and accepted only if it sniffs as XML (RSS/Atom/RDF/OPML), JSON, WebVTT or SRT — HTML and anything else get `502 text_unavailable_text_format`, oversize `502 text_unavailable_text_size`. 30-second deadline.

Both routes: exact Pages `Origin`, POST with an 8 KiB JSON body `{url}`, no caller headers, cookies or credentials forwarded (`redirect: manual`, fixed `Accept` and identifying `User-Agent`). Nothing is stored; sampled infrastructure traces with query-string redaction only. The browser uses the relay only after the user turns on *Use the Podlingua relay for blocked podcasts* (Settings, the one-tap **Use relay** button on a blocked feed, or the audio help sheet), never for URLs with session credentials, proxied requests or tokenized links. URL policy (`relayAudioURL`, `relayTextURL`) is exported from the Worker module and imported by the app, so client and server cannot drift.

Abuse notes: `/text` is the broadest surface (any public host), but responses must be feed/transcript formats and are size-, time- and rate-limited; `/fetch` stays allowlisted. Extend `AUDIO_HOSTS` deliberately (exact registrable domains, no wildcards like `cloudfront.net`).

Verification: `tests/cloudflare-relay.test.js` (policy, sniffing, limiter fail-closed, redirects, size limits) and `tests/missing-features.spec.js` (blocked feed + recording through the relay in the UI). Live: `node scripts/relay-live-smoke.mjs` after redeploying.

## DeepL translation relay

`cloudflare-translation.mjs` is a **separate** Worker named `podlingua-translation` in the same dedicated Podlingua account. Upload it as `worker.mjs` with `cloudflare-translation-metadata.json`; enable only the production workers.dev URL. No account upgrade, paid add-on or personal-server connection is needed. Do not put a shared provider key into a Worker secret: callers supply their own session-only DeepL key.

`POST /deepl/free` and `/deepl/pro` call only `https://api-free.deepl.com/v2/translate` and `https://api.deepl.com/v2/translate`, respectively. Requests require the exact Pages Origin, JSON and a DeepL Authorization header. Origin is not authentication; the caller's DeepL key authenticates upstream. The CORS preflight allows only POST, Content-Type and Authorization; no cookies are forwarded. Redirects are never followed and no caller-selected destination, model, URL or arbitrary provider payload is accepted.

Bounds: 100 KiB streamed request limit, at most eight texts of 4,000 characters each, fixed source/target-language fields, 256 KiB streamed response limit, and a 60-second request/upstream deadline. A mandatory Cloudflare rate limiter admits at most 60 requests per IP per minute on a distributed/best-effort basis. Missing/failing limiter bindings fail closed. Worker platform limits and the user's own DeepL allowance remain separate; these are not provider-side billing caps. Rejections are not automatically retried.

Only validated translation strings are returned. Provider error bodies, cookies and private headers are discarded; a bounded Retry-After header is exposed for quota errors. No application code logs or stores keys, transcript bodies or provider responses. Sampled infrastructure traces remain enabled, query strings are redacted and invocation logs are disabled. Cloudflare and DeepL necessarily process the transfer. The UI discloses this and requires per-operation permission (or an explicit batch/word-lookup session confirmation). Test credentials are fixtures only; real account access, supported languages and remaining allowance must be checked by the user.

Run `node scripts/translation-relay-live-smoke.mjs` to verify browser CORS from the actual Pages origin, relay health and upstream authentication rejection using an intentionally invalid dummy key. It uses no real credential and performs no billable translation. The local Node/Playwright suites separately verify successful translation with explicit response fixtures; do not describe those fixtures as live account validation.

## Retired Node deployment — historical reference only

The Paloma relay was stopped and disabled, and its Funnel path removed. The app has no Paloma endpoint. The remaining sections document the **retired** `audio-relay.mjs`, not the active Cloudflare implementation or authorization to redeploy on personal infrastructure.

The web app remains on GitHub Pages. A separate optional, explicitly authorized relay retrieves public recordings from `audio.podigee-cdn.net` and `adswizz.podigee-cdn.net` when those servers do not permit browser CORS. It is not an arbitrary proxy, an inference endpoint, or an access-control bypass. No provider keys or user cookies are accepted or forwarded.

## Run

Requires Node.js with the standard-library APIs exercised by the test suite (deployment uses Node 26). Set `PODLINGUA_RELAY_STATE` to an absolute JSON ledger path outside this repository, then run `node server/audio-relay.mjs`. It binds **127.0.0.1:8791 only**. Put an HTTPS reverse proxy in front of just this service. The deployed endpoint uses an additional `/podlingua-audio` path on an existing Tailscale Funnel; the root handler and private dashboard are unchanged.

Endpoints: `GET /health`, `POST /fetch` with JSON `{ "url": "https://…" }`, and OPTIONS preflight. Prefixed `/podlingua-audio/health` and `/podlingua-audio/fetch` are also accepted. The request Origin must exactly match `https://clavum-figendi.github.io`. Origin is browser hygiene, **not authentication**: anonymous clients can spoof it, so downstream policy and quotas are mandatory.

## Bounds and privacy

- Exact two-host allowlist, HTTPS port 443, media filenames only; at most five redirects, revalidated at every hop.
- DNS resolves to public IPv4 addresses and is pinned for each connection; private, loopback, link-local, reserved and tailnet IP ranges are denied.
- 8 KiB request limit, 100 MiB maximum recording, two concurrent requests, 240-second total deadline, 60 hourly admissions, 1 GiB shared daily reservation budget.
- Reservations persist across restart and are not refunded on cancellation/failure. Unknown-size recordings reserve the full per-file limit. This can exhaust the allowance earlier than actual transferred bytes.
- Audio is streamed with backpressure and is not written to server disk. The ledger stores only aggregate allowance/timestamps, never recording URLs or audio. The app sends the URL in a POST body, not an ingress query string. The server and Tailscale still carry the request/recording; do not describe this optional route as wholly on-device.
- No automatic relay fallback or retries. Clicking **Use relay and get audio** authorizes one operation, not future transfers. Transcription/model-download consent is separate.
- No pay-as-you-go cloud deployment or paid inference API was added. The relay uses the existing host and HTTPS ingress; its bandwidth and availability remain bounded.

## Operations

On a device connected to this tailnet, MagicDNS resolves the relay hostname to a tailnet address. Chromium can require the site's **local-network access** permission; denying it blocks the request before the server sees it. Do not disable browser security. An Internet client uses the public Funnel addresses and needs no local-network permission. The live smoke can use `RELAY_PUBLIC_IP` with a current public DNS answer to exercise that public route from a tailnet test host, without disabling TLS or CORS. Both the public route and the permission-granted tailnet route were checked.

Deployment service: `systemctl --user status podlingua-audio-relay.service`. State: `/home/hermes/.local/state/podlingua-audio-relay/budget.json`. Only expose port 8791 via the dedicated Funnel path; do not expose the dashboard or arbitrary localhost destinations.

Graceful shutdown removes the lifetime `.lock`. After an abrupt crash, startup deliberately fails closed rather than risking concurrent quota writers. Before removing a stale `.lock` or `.tmp`, stop the service and verify **no relay process remains**, preserve the ledger and `.initialized` marker, inspect the state, then restart. Never delete/reset the budget to hide failed transfers. Missing/corrupt state and backwards system-clock changes fail closed.

Rollback: remove only the `/podlingua-audio` Funnel handler and stop/disable `podlingua-audio-relay.service`; preserve the existing `/` handler and the quota ledger. The frontend's manual-save and user-configured-proxy alternatives remain available.

`tests/audio-relay.test.js` exercises policy, redirect/DNS pinning, streaming, cancellation, timeout and durable quotas without real external traffic. Live validation separately retrieved the user's actual Podigee episode through the relay (66,782,323 bytes on that request; dynamic advertising can change size), and ffprobe identified 3302.5306 seconds of audio.
