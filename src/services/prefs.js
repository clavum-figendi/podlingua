import {asrProviders, translationProviders, OPUS_PAIRS, localModelFor, defaultRequestInterval} from '../engines.js';
import {getProviderInfo} from '../provider-info.js';

// Non-secret preferences persist in localStorage. Cloud-transfer consent never leaves memory; API keys
// stay in memory unless the user ticks "Remember on this device" for that exact service and endpoint.
const KEY = 'podlingua-prefs-v2';
const primary = tag => String(tag || '').toLowerCase().split('-')[0];
const browserLanguage = primary(globalThis.navigator?.language) || 'en';
export const LANGUAGES = ['en', 'fr', 'de', 'es', 'it', 'pt', 'nl', 'sv', 'da', 'no', 'fi', 'pl', 'cs', 'ro', 'hu', 'el', 'tr', 'ru', 'uk', 'ar', 'he', 'fa', 'hi', 'bn', 'zh', 'ja', 'ko', 'vi', 'th', 'id', 'ms', 'ca', 'es-ES', 'es-US', 'pt-PT', 'pt-BR', 'zh-CN', 'zh-TW', 'lt', 'lv', 'et', 'sl', 'bg', 'hr', 'sk'];
export {OPUS_PAIRS};
export const LOCAL_MODELS = [
  {kind: 'asr', id: 'Xenova/whisper-tiny', name: 'Whisper Tiny', note: 'Fastest'},
  {kind: 'asr', id: 'Xenova/whisper-base', name: 'Whisper Base', note: 'More accurate · more memory'},
  ...Object.entries(OPUS_PAIRS).map(([pair, id]) => ({kind: 'translation', id, name: `OPUS ${pair.replace('-', ' → ')}`, note: '~110 MB'})),
  {kind: 'translation', id: 'Xenova/m2m100_418M', name: 'M2M100', note: '100 languages · ~630 MB'},
];
export const AUTO_MODEL = 'auto';

const defaults = () => ({
  asr: {provider: 'local', model: 'Xenova/whisper-tiny', endpoint: '', region: ''},
  translation: {provider: 'local', model: AUTO_MODEL, endpoint: '', region: ''},
  asrPresets: {}, translationPresets: {}, modelPreferenceVersion: 1,
  source: 'auto', target: browserLanguage,
  maxUploadMB: 100, timeoutSeconds: 900, diarization: true, speakerPreferenceVersion: 1, offlineOnly: false, allowDownload: false,
  reader: {layout: 'stacked', size: 20, timestamps: true, speakers: true, follow: true, pauseLines: false, hideTranslation: false},
  onboarded: false,
});

function load() {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) || '{}'), base = defaults();
    // Adopt the newly requested default for legacy v2 records, whose false was
    // written even without a user choice. Subsequent opt-outs retain version 1.
    if(stored.speakerPreferenceVersion !== 1){stored.diarization = true; stored.speakerPreferenceVersion = 1;}
    if(stored.modelPreferenceVersion !== 1) {
      const oldDefaults = {groq: 'llama-3.3-70b-versatile', fireworks: 'accounts/fireworks/models/llama-v3p3-70b-instruct', together: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', gemini: 'gemini-2.5-flash'};
      for(const value of [stored.translation, ...Object.entries(stored.translationPresets || {}).map(([provider, value]) => ({...value, provider}))]) {
        if(!value)continue;
        if(Object.hasOwn(oldDefaults,value.provider) && value.model === oldDefaults[value.provider])value.model = '';
        if(value.provider === 'together' && value.endpoint === 'https://api.together.xyz/v1/chat/completions')value.endpoint = 'https://api.together.ai/v1/chat/completions';
        if(value !== stored.translation)stored.translationPresets[value.provider] = value;
      }
      stored.modelPreferenceVersion = 1;
    }
    return {...base, ...stored, asr: {...base.asr, ...stored.asr}, translation: {...base.translation, ...stored.translation}, reader: {...base.reader, ...stored.reader}};
  } catch { return defaults(); }
}

export const prefs = load();
const secrets = {asr: new Map(), translation: new Map()};
const secretScope = (kind, config = prefs[kind]) => JSON.stringify([config.provider, config.endpoint || '']);
const providerOptions = value => Object.fromEntries(['provider','model','endpoint','region','maxOutputTokens','batchCharacters','requestIntervalMs'].filter(key => value[key] !== undefined).map(key => [key,value[key]]));
const session = {allowCloud: false};
const listeners = new Set();
export const onPrefs = fn => (listeners.add(fn), () => listeners.delete(fn));

export function savePrefs(patch = {}) {
  for (const [key, value] of Object.entries(patch)) {
    prefs[key] = value && typeof value === 'object' && !Array.isArray(value) ? {...prefs[key], ...value} : value;
  }
  try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch { /* Private mode: settings stay for this session. */ }
  for (const fn of listeners) fn(prefs);
}

export const providers = kind => kind === 'asr' ? asrProviders : translationProviders;
export const providerOf = kind => providers(kind).find(p => p.id === prefs[kind].provider) || providers(kind)[0];
export function setProvider(kind, id) {
  const p = providers(kind).find(x => x.id === id);
  if (!p) throw new Error('Unknown provider.');
  const snapshots = {...prefs[`${kind}Presets`], [prefs[kind].provider]: providerOptions(prefs[kind])};
  const selected = {model: id === 'local' && kind === 'translation' ? AUTO_MODEL : p.model, endpoint: p.endpoint, region: '', maxOutputTokens: 2048, batchCharacters: 6000, requestIntervalMs: defaultRequestInterval(id), ...providerOptions(snapshots[id] || {}), provider: id};
  // Replace rather than merge provider-specific fields from the previous service.
  prefs[kind] = selected;
  savePrefs({[`${kind}Presets`]: snapshots, [kind]: selected});
}
const KEYS = 'podlingua-keys-v1';
/**
 * GitHub Pages serves every project of an account from one origin (name.github.io), and browser storage
 * is per origin: any other app published there can read it. Keys are therefore never remembered on such
 * an address; on its own domain the app offers "Remember on this device" again.
 */
export const isSharedOrigin = hostname => /\.github\.io$/i.test(String(hostname || ''));
export const keysRememberable = !isSharedOrigin(globalThis.location?.hostname);
const remembered = (() => { try { const v = JSON.parse(localStorage.getItem(KEYS) || '{}'); return {asr: {...v.asr}, translation: {...v.translation}}; } catch { return {asr: {}, translation: {}}; } })();
for (const kind of ['asr', 'translation']) for (const [scope, key] of Object.entries(remembered[kind])) if (typeof key === 'string') secrets[kind].set(scope, key);
/** True once when keys saved earlier on a shared address were removed from storage (they stay usable until reload). */
export const rememberedKeysRemoved = !keysRememberable && Object.keys(remembered.asr).length + Object.keys(remembered.translation).length > 0;
if (!keysRememberable) { remembered.asr = {}; remembered.translation = {}; try { localStorage.removeItem(KEYS); } catch { /* Nothing stored or storage unavailable. */ } }
const storeKeys = () => { try { localStorage.setItem(KEYS, JSON.stringify(remembered)); } catch { /* Storage unavailable: keys stay session-only. */ } };
export const getKey = (kind, config) => secrets[kind].get(secretScope(kind, config)) || '';
export const keyRemembered = kind => Object.hasOwn(remembered[kind], secretScope(kind));
export const setKey = (kind, value) => {
  const scope = secretScope(kind), key = String(value || '');
  secrets[kind].set(scope, key);
  if (Object.hasOwn(remembered[kind], scope)) { if (key) remembered[kind][scope] = key; else delete remembered[kind][scope]; storeKeys(); }
  for(const fn of listeners)fn(prefs);
};
/** Opt-in persistence for the current service's key (plain browser storage for this site, never in backups or exports). */
export function rememberKey(kind, on) {
  if (on && !keysRememberable) return;
  const scope = secretScope(kind), key = getKey(kind);
  if (on && key) remembered[kind][scope] = key; else delete remembered[kind][scope];
  storeKeys();
  for(const fn of listeners)fn(prefs);
}
export const cloudAllowed = () => session.allowCloud;
export const allowCloud = value => { session.allowCloud = value === true; };

/** Picks the smallest on-device translation model able to serve the language pair. */
export function resolveLocalTranslationModel(source, target, chosen = prefs.translation.model) {
  if (chosen && chosen !== AUTO_MODEL) return chosen;
  return localModelFor(source, target);
}

export function engineConfig(kind, overrides = {}) {
  const p = prefs[kind], source = overrides.source ?? prefs.source, target = overrides.target ?? prefs.target;
  const autoModel = p.provider === 'local' && kind === 'translation' && (p.model || AUTO_MODEL) === AUTO_MODEL;
  const model = p.provider === 'local' && kind === 'translation' ? resolveLocalTranslationModel(source, target) : p.model;
  const config = {
    provider: p.provider, model, endpoint: p.endpoint, region: p.region, key: getKey(kind), source, target,
    maxOutputTokens: p.maxOutputTokens, batchCharacters: p.batchCharacters, requestIntervalMs: p.requestIntervalMs,
    allowCloud: session.allowCloud, allowDownload: prefs.allowDownload, offlineOnly: prefs.offlineOnly,
    maxUploadMB: prefs.maxUploadMB, timeoutSeconds: prefs.timeoutSeconds, diarization: prefs.diarization, autoModel, ...Object.fromEntries(Object.entries(overrides).filter(([,value]) => value !== undefined)),
  };
  const info = getProviderInfo(kind, config.provider);
  config.diarization = kind === 'asr' && info?.integration === 'integrated' && info?.diarization === true && config.diarization === true;
  return config;
}

const names = (() => { try { return new Intl.DisplayNames([globalThis.navigator?.language || 'en'], {type: 'language'}); } catch { return null; } })();
export const languageName = code => !code || code === 'auto' ? 'Detect' : names?.of(code) || code;
