// Chrome's built-in Translator / LanguageDetector APIs: on-device, keyless, and
// managed by the browser (small language packs instead of app-downloaded models).
// Main-thread only: the APIs are not exposed to workers.
const UNKNOWN = new Set(['', 'auto', 'unknown', 'und']);
export const unknownLanguage = code => UNKNOWN.has(String(code ?? '').toLowerCase());

/** Maps app language tags to the BCP 47 tags the built-in Translator expects. */
export function builtinTag(code) {
  const tag = String(code || '').toLowerCase();
  if (tag === 'zh-tw') return 'zh-Hant';
  return tag.split('-')[0];
}

const api = name => globalThis[name] && typeof globalThis[name].availability === 'function' ? globalThis[name] : null;
const activated = () => globalThis.navigator?.userActivation?.isActive === true;

/** True when the built-in translator can run this pair now, or can fetch it under the current user activation. */
export async function builtinTranslatorUsable(source, target) {
  const Translator = api('Translator');
  if (!Translator || unknownLanguage(source) || unknownLanguage(target)) return false;
  try {
    const state = await Translator.availability({sourceLanguage: builtinTag(source), targetLanguage: builtinTag(target)});
    return state === 'available' || ((state === 'downloadable' || state === 'downloading') && activated());
  } catch { return false; }
}

/** Starts a language-pack download inside a click handler so a later background job finds it ready. */
export function prewarmBuiltinTranslator(source, target) {
  const Translator = api('Translator');
  if (!Translator || unknownLanguage(source) || unknownLanguage(target) || !activated()) return;
  Translator.create({sourceLanguage: builtinTag(source), targetLanguage: builtinTag(target)}).then(t => t.destroy?.(), () => {});
}

const progressMonitor = onProgress => monitor => monitor.addEventListener('downloadprogress', e => onProgress?.({status: 'Downloading language pack', progress: Math.round((e.loaded ?? 0) * 100)}));

export async function createBuiltinTranslator(source, target, {signal, onProgress} = {}) {
  const Translator = api('Translator');
  if (!Translator) throw new Error('This browser has no built-in translator.');
  return Translator.create({sourceLanguage: builtinTag(source), targetLanguage: builtinTag(target), signal, monitor: progressMonitor(onProgress)});
}

// Synchronous hint for UI gating: true once the browser reports a ready language detector.
let textDetectionReady = false;
api('LanguageDetector')?.availability().then(state => { textDetectionReady = state === 'available'; }, () => {});
export const textDetectionAvailable = () => textDetectionReady;

/** Detects the dominant language of a text sample; returns '' when unavailable or unsure. */
export async function detectTextLanguage(text, {signal, minConfidence = 0.6} = {}) {
  const LanguageDetector = api('LanguageDetector');
  if (!LanguageDetector || !String(text || '').trim()) return '';
  let detector;
  try {
    const state = await LanguageDetector.availability();
    if (state === 'unavailable' || (state !== 'available' && !activated())) return '';
    detector = await LanguageDetector.create({signal});
    const [best] = await detector.detect(String(text).slice(0, 4000), {signal});
    return best && best.confidence >= minConfidence && !unknownLanguage(best.detectedLanguage) ? best.detectedLanguage : '';
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    return '';
  } finally { detector?.destroy?.(); }
}
