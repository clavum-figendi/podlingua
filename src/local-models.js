// The on-device models Podlingua can download and run, in one place: the worker's allow-list,
// the settings library and the model pickers are all derived from this registry.
const base = code => String(code ?? '').toLowerCase().split('-')[0];

/** Weight formats per device for Whisper checkpoints (encoder precision matters most for accuracy; the decoder tolerates 4-bit). */
const WHISPER_SMALL_GPU = {f16: {encoder_model: 'fp16', decoder_model_merged: 'fp16'}, plain: {encoder_model: 'fp32', decoder_model_merged: 'q4'}};
const WHISPER_LARGE_GPU = {f16: {encoder_model: 'fp16', decoder_model_merged: 'q4'}, plain: {encoder_model: 'q4', decoder_model_merged: 'q4'}};
const whisper = (id, name, note, gpu = WHISPER_SMALL_GPU) => ({kind: 'asr', runner: 'whisper', id, name, note, gpu, license: 'MIT'});

export const COHERE_NANO = 'rjwittams/cohere-transcribe-2-nano-onnx-q4';
export const M2M100 = 'Xenova/m2m100_418M';
export const NLLB = 'Xenova/nllb-200-distilled-600M';

// Single-direction OPUS-MT conversions published as Xenova/opus-mt-<source>-<target>.
const OPUS_TARGETS = {
  en: 'fr de es it nl ru uk zh ar hi vi id sv da fi cs ro hu af',
  fr: 'en de es ru ro', de: 'en fr es', es: 'en fr de it ru', it: 'en fr es', ru: 'en fr es uk', uk: 'en ru',
  nl: 'en fr', da: 'en de', fi: 'en de', no: 'de', ro: 'fr',
  zh: 'en', ja: 'en', ko: 'en', ar: 'en', hi: 'en', vi: 'en', th: 'en', id: 'en', tr: 'en', pl: 'en', cs: 'en', sv: 'en', hu: 'en', et: 'en', af: 'en',
};
/** 'en-fr' → model id, for every supported direction. */
export const OPUS_PAIRS = Object.fromEntries(Object.entries(OPUS_TARGETS).flatMap(([source, targets]) => targets.split(' ').map(target => [`${source}-${target}`, `Xenova/opus-mt-${source}-${target}`])));
// Licences read from the upstream Helsinki-NLP model cards; other directions are not individually verified.
const OPUS_LICENSES = {'en-fr': 'Apache-2.0', 'fr-en': 'Apache-2.0', 'de-en': 'Apache-2.0', 'en-zh': 'Apache-2.0', 'en-ar': 'Apache-2.0', 'en-de': 'CC-BY-4.0'};
// Multi-variant targets need a sentence-initial token naming the variety.
const OPUS_VARIANT = {zh: target => /-(tw|hk|mo)$|hant/i.test(target) ? '>>cmn_Hant<< ' : '>>cmn_Hans<< ', ar: () => '>>ara<< '};
// Shared Marian checkpoints. Only list directions with known source support
// and a corresponding target token in the reverse model's tokenizer.
const romance = {fr: 'fr', es: 'es', it: 'it', pt: 'pt', ro: 'ro', ca: 'ca'};
const multilingual = {
  fr: 'fra', de: 'deu', es: 'spa', it: 'ita', pt: 'por', nl: 'nld', sv: 'swe', da: 'dan', no: 'nob', fi: 'fin', pl: 'pol',
  cs: 'ces', ro: 'ron', hu: 'hun', el: 'ell', tr: 'tur', ru: 'rus', uk: 'ukr', ar: 'ara', he: 'heb', fa: 'pes', hi: 'hin',
  bn: 'ben', zh: 'cmn_Hans', ja: 'jpn', vi: 'vie', th: 'tha', id: 'ind', ms: 'zlm_Latn', ca: 'cat', lt: 'lit', lv: 'lav',
  et: 'est', sl: 'slv', bg: 'bul', hr: 'hrv', af: 'afr',
};
const groups = [['ROMANCE', 'Romance languages', romance], ['mul', 'Multilingual', multilingual]]
  .flatMap(([group, name, codes]) => [true, false].map(fromEnglish => ({
    kind: 'translation', runner: 'opus', license: 'Apache-2.0', codes, fromEnglish,
    id: 'Xenova/opus-mt-' + (fromEnglish ? 'en-' + group : group + '-en'),
    name: 'OPUS ' + (fromEnglish ? 'English → ' + name : name + ' → English'),
    note: Object.keys(codes).join(', '),
  })));

// These models translate directly between members of the same family.
const west = {en:'eng', de:'deu', nl:'nld', af:'afr', yi:'yid', lb:'ltz'};
const germanic = {...west, da:'dan', sv:'swe', no:'nob', is:'isl'};
groups.push(
  ...[['gmw-gmw','West Germanic',west], ['gem-gem','Germanic',germanic]].map(([suffix,name,codes]) => ({
    kind:'translation', runner:'opus', id:'Xenova/opus-mt-' + suffix, name:'OPUS ' + name,
    codes, manyToMany:true, note:Object.keys(codes).join(', '), license:'Apache-2.0',
  })),
  {kind:'translation', runner:'opus', id:'Xenova/opus-mt-bat-en', name:'OPUS Baltic → English',
    codes:{lt:'lit',lv:'lav'}, fromEnglish:false, note:'Lithuanian and Latvian', license:'Apache-2.0'},
);

export function supportsOpus(spec, source, target) {
  const from = base(source), to = base(target);
  if (spec.manyToMany) return from !== to && Object.hasOwn(spec.codes, from) && Object.hasOwn(spec.codes, to);
  if (spec.pair) return from === spec.pair[0] && to === spec.pair[1];
  return spec.fromEnglish ? from === 'en' && Object.hasOwn(spec.codes, to)
    : to === 'en' && Object.hasOwn(spec.codes, from);
}

/** Text prefix an OPUS model needs for this target (empty for a fixed target). */
export function opusPrefix(model, target) {
  const spec = LOCAL_MODEL_BY_ID.get(model);
  if (spec?.fromEnglish || spec?.manyToMany) {
    const code = base(target);
    let token = spec.codes[code];
    if (spec.codes === romance && /^pt-(br|pt)$/i.test(target)) token = 'pt_' + target.slice(-2).toUpperCase();
    if (code === 'zh' && /-(tw|hk|mo)$|hant/i.test(target)) token = 'cmn_Hant';
    return `>>${token}<< `;
  }
  return model.startsWith('Xenova/opus-mt-en-') ? OPUS_VARIANT[base(target)]?.(String(target)) ?? '' : '';
}

// mBART-50 uses exact tokenizer identifiers, including XX for some languages.
const mbartTags = Object.fromEntries(('ar_AR cs_CZ de_DE en_XX es_XX et_EE fi_FI fr_XX gu_IN hi_IN it_IT ja_XX kk_KZ ko_KR lt_LT lv_LV my_MM ne_NP nl_XX ro_RO ru_RU si_LK tr_TR vi_VN zh_CN af_ZA az_AZ bn_IN fa_IR he_IL hr_HR id_ID ka_GE km_KH mk_MK ml_IN mn_MN mr_IN pl_PL ps_AF pt_XX sv_SE sw_KE ta_IN te_IN th_TH tl_XX uk_UA ur_PK xh_ZA gl_ES sl_SI')
  .split(' ').map(tag => [tag.slice(0,2),tag]));
export const mbartCode = value => /^zh-(tw|hk|mo)$|hant/i.test(value) ? undefined : mbartTags[base(value)];
const FLORES = {
  az:'azj_Latn', cy:'cym_Latn', gl:'glg_Latn', gu:'guj_Gujr', is:'isl_Latn', ka:'kat_Geor', kk:'kaz_Cyrl',
  km:'khm_Khmr', lb:'ltz_Latn', mk:'mkd_Cyrl', ml:'mal_Mlym', mn:'khk_Cyrl', mr:'mar_Deva', my:'mya_Mymr',
  ne:'npi_Deva', pa:'pan_Guru', ps:'pbt_Arab', si:'sin_Sinh', sr:'srp_Cyrl', sw:'swh_Latn', ta:'tam_Taml',
  tl:'tgl_Latn', ur:'urd_Arab', yi:'ydd_Hebr',
  en: 'eng_Latn', fr: 'fra_Latn', de: 'deu_Latn', es: 'spa_Latn', it: 'ita_Latn', pt: 'por_Latn', nl: 'nld_Latn', sv: 'swe_Latn', da: 'dan_Latn', no: 'nob_Latn',
  fi: 'fin_Latn', pl: 'pol_Latn', cs: 'ces_Latn', ro: 'ron_Latn', hu: 'hun_Latn', el: 'ell_Grek', tr: 'tur_Latn', ru: 'rus_Cyrl', uk: 'ukr_Cyrl', ar: 'arb_Arab',
  he: 'heb_Hebr', fa: 'pes_Arab', hi: 'hin_Deva', bn: 'ben_Beng', zh: 'zho_Hans', ja: 'jpn_Jpan', ko: 'kor_Hang', vi: 'vie_Latn', th: 'tha_Thai', id: 'ind_Latn',
  ms: 'zsm_Latn', ca: 'cat_Latn', lt: 'lit_Latn', lv: 'lvs_Latn', et: 'est_Latn', sl: 'slv_Latn', bg: 'bul_Cyrl', hr: 'hrv_Latn', sk: 'slk_Latn', af: 'afr_Latn',
};
/** FLORES-200 code NLLB expects for an app language code; undefined when the language is not mapped. */
export const nllbCode = code => /^zh-(tw|hk|mo)$|hant/i.test(String(code)) ? 'zho_Hant' : FLORES[base(code)];

export const LOCAL_MODELS = [
  whisper('Xenova/whisper-tiny', 'Whisper Tiny', 'Fastest'),
  whisper('Xenova/whisper-base', 'Whisper Base', 'More accurate · more memory'),
  whisper('onnx-community/whisper-small', 'Whisper Small', 'Clearly better on accents and noise · ~250–490 MB'),
  whisper('Xenova/whisper-medium', 'Whisper Medium', 'Multilingual · high memory use · GPU recommended', WHISPER_LARGE_GPU),
  {...whisper('onnx-community/distil-small.en', 'Distil-Whisper Small.en', 'English only · compact 166M parameter model'),
    languages: ['en'], upstream: 'https://huggingface.co/distil-whisper/distil-small.en'},
  ...['Tiny', 'Base', 'Small'].map(size => ({
    ...whisper(`Xenova/whisper-${size.toLowerCase()}.en`, `Whisper ${size}.en`, 'English only · skips language detection'),
    languages: ['en'],
  })),
  ...['v2','v3'].map(version => whisper('Xenova/whisper-large-' + version, 'Whisper Large ' + version,
    'Multilingual · very high memory · desktop recommended', {f16:'q8',plain:'q8'})),
  whisper('onnx-community/whisper-large-v3-turbo', 'Whisper Large v3 Turbo', 'Best accuracy · 0.8–1.6 GB · needs a GPU to be usable', WHISPER_LARGE_GPU),
  {kind: 'asr', runner: 'cohere', id: COHERE_NANO, name: 'Cohere Transcribe 2 Nano', note: 'Experimental · word-level timing · 14 languages · ~300 MB', license: 'Apache-2.0',
    languages: ['ar', 'de', 'el', 'en', 'es', 'fr', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'vi', 'zh']},
  ...groups,
  ...Object.entries(OPUS_PAIRS).map(([pair, id]) => ({kind: 'translation', runner: 'opus', id, pair: pair.split('-'), name: `OPUS ${pair.replace('-', ' → ')}`, note: '~110 MB', license: OPUS_LICENSES[pair] ?? 'Not verified by Podlingua: see the Helsinki-NLP model card'})),
  {kind:'translation', runner:'mbart', id:'Xenova/mbart-large-50-many-to-many-mmt', name:'mBART-50',
    note:'Many-to-many translation · high memory', license:'Not verified · check upstream terms'},
  {kind: 'translation', runner: 'm2m', id: M2M100, name: 'M2M100', note: '100 languages · ~630 MB', license: 'MIT'},
  {kind: 'translation', runner: 'nllb', id: NLLB, name: 'NLLB-200', note: '200 languages · ~900 MB · non-commercial licence', license: 'CC-BY-NC-4.0'},
];
export const LOCAL_MODEL_BY_ID = new Map(LOCAL_MODELS.map(model => [model.id, model]));

/** Prefer a dedicated pair, then a compatible group, then M2M100. */
export const localModelFor = (source, target) => OPUS_PAIRS[`${base(source)}-${base(target)}`]
  || groups.find(spec => supportsOpus(spec, source, target))?.id || M2M100;
