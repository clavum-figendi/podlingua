// Puter's "user-pays" AI: people sign in with a Puter account (free allowance, then their own credits)
// instead of creating API keys. The SDK is third-party code, so it is loaded only after the user picks
// Puter, never at startup; while loaded it runs with this site's privileges like any page script.
export const PUTER_SDK = 'https://js.puter.com/v2/';
let loading;
export function loadPuter() {
  if (globalThis.puter?.ai) return Promise.resolve(globalThis.puter);
  if (typeof document === 'undefined') return Promise.reject(new Error('Puter needs a browser window.'));
  return loading ??= new Promise((resolve, reject) => {
    const script = Object.assign(document.createElement('script'), {src: PUTER_SDK, async: true, referrerPolicy: 'no-referrer', crossOrigin: 'anonymous'});
    script.onload = () => globalThis.puter?.ai ? resolve(globalThis.puter) : reject(new Error('Puter did not start.'));
    script.onerror = () => { loading = undefined; script.remove(); reject(new Error('Could not load Puter. Check your connection or content blockers.')); };
    document.head.append(script);
  });
}
export const puterSignedIn = () => globalThis.puter?.auth?.isSignedIn?.() === true;
/** Must run inside a click: Puter opens a sign-in popup. Preload the SDK when Puter is selected so this stays within the gesture. */
export async function signInPuter() {
  const puter = await loadPuter();
  if (!puter.auth.isSignedIn()) await puter.auth.signIn();
  return puter.auth.isSignedIn();
}
/** Maps Puter failures onto the app's provider error codes without echoing provider text. */
export function puterError(error) {
  if (error?.name === 'AbortError') return error;
  const detail = error?.error ?? error ?? {};
  const code = String(detail.code ?? detail.status ?? '').toLowerCase(), message = String(detail.message ?? error?.message ?? '').toLowerCase();
  const text = `${code} ${message}`;
  if (/popup_blocked|auth_window_closed|not.?signed|unauthori[sz]ed|401/.test(text)) return Object.assign(new Error('Sign in with Puter first (Read along › Online › Puter).'), {code: 'PROVIDER_AUTH'});
  if (/insufficient|funds|credit|usage.?limit|allowance|402/.test(text)) return Object.assign(new Error('Your Puter allowance is used up. Add Puter credits, or finish on this device.'), {code: 'PROVIDER_QUOTA_EXHAUSTED'});
  if (/rate|429|too many/.test(text)) return Object.assign(new Error('Puter is rate limiting requests.'), {code: 'PROVIDER_RATE_LIMITED', status: 429, retryAfterSeconds: null});
  return Object.assign(new Error('Puter could not complete the request. Try again later or finish on this device.'), {code: 'PROVIDER_REQUEST_FAILED'});
}
