// Puter's "user-pays" AI: people sign in with a Puter account (free allowance, then their own credits)
// instead of creating API keys. The SDK is third-party code, so it is loaded only after the user picks
// Puter, never at startup; while loaded it runs with this site's privileges like any page script.
export const PUTER_SDK = 'https://js.puter.com/v2/';
let loading;
export function loadPuter() {
  if (globalThis.puter?.ai) return Promise.resolve(globalThis.puter);
  if (typeof document === 'undefined') return Promise.reject(new Error('Puter needs a browser window.'));
  return loading ??= new Promise((resolve, reject) => {
    // Loaded exactly as Puter documents it: a plain script tag. (A crossorigin attribute would make the
    // browser refuse the script unless Puter's CDN answered with CORS headers.)
    const script = Object.assign(document.createElement('script'), {src: PUTER_SDK, async: true});
    const fail = message => { loading = undefined; script.remove(); reject(Object.assign(new Error(message), {code: 'PUTER_UNAVAILABLE'})); };
    script.onload = () => globalThis.puter?.ai && globalThis.puter?.auth ? resolve(globalThis.puter) : fail('Puter loaded but did not start. Try again in a moment.');
    script.onerror = () => fail('Could not load Puter. Check your connection, or allow js.puter.com in your content blocker.');
    document.head.append(script);
  });
}
export const puterLoaded = () => Boolean(globalThis.puter?.auth);
export const puterSignedIn = () => { try { return globalThis.puter?.auth?.isSignedIn?.() === true; } catch { return false; } };
/**
 * Opens Puter's sign-in window. Browsers only allow that window directly inside a click, so this never
 * waits for anything first: when the SDK is not ready yet it starts loading it and asks for a second press.
 */
export function signInPuter() {
  const puter = globalThis.puter;
  if (!puter?.auth) return loadPuter().then(() => { throw Object.assign(new Error('Puter is ready now. Press “Sign in with Puter” once more.'), {code: 'PUTER_LOADING'}); });
  if (puterSignedIn()) return Promise.resolve(true);
  let attempt;
  try { attempt = Promise.resolve(puter.auth.signIn()); } catch (error) { attempt = Promise.reject(error); }
  return attempt.then(() => puterSignedIn(), error => { throw puterError(error); });
}
export function signOutPuter() { try { globalThis.puter?.auth?.signOut?.(); } catch { /* Already signed out. */ } }
const AUTH_MESSAGES = {
  popup_blocked: 'Your browser blocked Puter’s sign-in window. Allow pop-ups for this site, then press “Sign in with Puter” again.',
  auth_window_closed: 'Puter sign-in was closed before it finished. Press “Sign in with Puter” to try again.',
  unsupported_origin: 'Puter cannot sign in from this address. Open Podlingua from its normal web address.',
  not_available_in_app: 'This page is already running inside Puter; no sign-in is needed.',
  phone_verification_required: 'Puter asks you to verify a phone number on your Puter account before using its AI services.',
  card_verification_required: 'Puter asks you to verify a payment card on your Puter account before using its AI services.',
};
/**
 * Maps Puter failures onto the app's provider error codes without echoing provider text. Puter rejects
 * with plain objects, not Errors: {error: 'popup_blocked', msg} from sign-in, {error: {code, message}} or
 * {code, message} from AI calls.
 */
export function puterError(error) {
  if (error instanceof Error && (error.name === 'AbortError' || error.code?.startsWith?.('PROVIDER_') || error.code?.startsWith?.('PUTER_'))) return error;
  const inner = typeof error === 'string' ? error : error?.error;
  const code = String((typeof inner === 'string' ? inner : inner?.code ?? inner?.status) ?? error?.code ?? error?.status ?? '').toLowerCase();
  const message = String((typeof inner === 'object' ? inner?.message : '') || error?.msg || error?.message || '').toLowerCase();
  const text = `${code} ${message}`;
  if (AUTH_MESSAGES[code]) return Object.assign(new Error(AUTH_MESSAGES[code]), {code: 'PROVIDER_AUTH', reason: code});
  if (/token|not.?signed|unauthori[sz]ed|forbidden|401|403|auth/.test(text)) return Object.assign(new Error('Puter did not accept the sign-in. Sign in with Puter again (Read along › Online › Puter).'), {code: 'PROVIDER_AUTH'});
  if (/insufficient|funds|credit|usage.?limit|allowance|quota|402/.test(text)) return Object.assign(new Error('Your Puter allowance is used up. Add Puter credits, or finish on this device.'), {code: 'PROVIDER_QUOTA_EXHAUSTED'});
  if (/rate|429|too many/.test(text)) return Object.assign(new Error('Puter is rate limiting requests.'), {code: 'PROVIDER_RATE_LIMITED', status: 429, retryAfterSeconds: null});
  return Object.assign(new Error('Puter could not complete the request. Try again later or finish on this device.'), {code: 'PROVIDER_REQUEST_FAILED'});
}
