import {readProviderJSON, providerError} from '../provider-http.js';

// "Sign in with OpenRouter": OAuth PKCE returns a key on the user's own OpenRouter account
// (free :free models or their credits). No client secret, backend or copy-paste.
const PENDING = 'podlingua-openrouter-pkce';
const AUTH = 'https://openrouter.ai/auth', EXCHANGE = 'https://openrouter.ai/api/v1/auth/keys';
const base64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Leaves the app for OpenRouter's consent page; `resume` is restored after the redirect. */
export async function startOpenRouterSignIn(resume = {}) {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  sessionStorage.setItem(PENDING, JSON.stringify({verifier, hash: location.hash, resume}));
  const url = new URL(AUTH);
  url.searchParams.set('callback_url', location.origin + location.pathname);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  location.assign(url.href);
}

/** Completes a pending sign-in on page load. Returns {key, resume} or null when none is pending. */
export async function completeOpenRouterSignIn() {
  const code = new URLSearchParams(location.search).get('code');
  let pending = null;
  try { pending = JSON.parse(sessionStorage.getItem(PENDING) || 'null'); } catch { /* Corrupt state: treat as none. */ }
  if (!code && !pending) return null;
  sessionStorage.removeItem(PENDING);
  history.replaceState(null, '', location.pathname + (pending?.hash || location.hash));
  if (!code) throw new Error('OpenRouter sign-in was cancelled.');
  if (!pending?.verifier || !/^[\w-]{1,512}$/.test(code)) throw new Error('OpenRouter sign-in could not be verified. Start it again from Podlingua.');
  const response = await fetch(EXCHANGE, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({code, code_verifier: pending.verifier, code_challenge_method: 'S256'}), credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store'});
  if (!response.ok) throw await providerError(response, 'OpenRouter');
  const {key} = await readProviderJSON(response, 64 * 1024);
  if (typeof key !== 'string' || !/^[\w-]{10,400}$/.test(key)) throw new Error('OpenRouter returned no usable key.');
  return {key, resume: pending.resume || {}};
}
