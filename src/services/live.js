import {builtinTag, createBuiltinTranslator, unknownLanguage} from '../browser-ai.js';

// A temporary reader document. Keep it off the episode record, exports, backups
// and the job checkpoint. Word data can be shared since segments are immutable.
export function previewDocument(job, doc, translations = [], target, provider) {
  const count = translations.length;
  const previous = job.preview;
  const segments = previous ? previous.segments.slice() : [];
  // Incoming source checkpoints grow monotonically. Reuse every finished
  // row and clear old translations during a retranslation to avoid mixed text.
  for (let i = segments.length; i < doc.segments.length; i++) {
    const row = doc.segments[i];
    segments.push(row.translation === undefined ? row : {...row, translation: undefined});
  }
  for (let i = previous?.live.translated || 0; i < count; i++) {
    segments[i] = {...segments[i], translation: translations[i]};
  }
  return {...doc, segments, targetLanguage: target, translationProvider: provider,
    live: {id: job.id, kind: job.kind, translated: count}};
}

// Opportunistically translate speech while the next chunk is transcribed.
// Only an already available browser language pack is eligible. Never spin up
// a second neural worker, request an extra download or send partial text online.
export function startLiveTranslation(config, onLines) {
  if (config?.provider !== 'local' || !(config.autoModel || config.model === 'browser') ||
      !globalThis.Translator?.availability) return;
  const controller = new AbortController(), {signal} = controller;
  const target = config.target, translations = [];
  let latest, source, busy = false, translator, failed = false;
  async function drain() {
    busy = true;
    try {
      if (!translator) {
        const state = await globalThis.Translator.availability({sourceLanguage: builtinTag(source), targetLanguage: builtinTag(target)});
        if (state !== 'available' || signal.aborted) { failed = true; return; }
        translator = await createBuiltinTranslator(source, target, {signal});
        if (signal.aborted) { translator.destroy?.(); return; }
      }
      while (!signal.aborted && translations.length < latest.segments.length) {
        const text = latest.segments[translations.length].text;
        if (text.length > 4000) { failed = true; break; }
        const value = text.trim() ? await translator.translate(text, {signal}) : text;
        if (signal.aborted || typeof value !== 'string') return;
        translations.push(value);
        if (translations.length === 1 || translations.length % 4 === 0 || translations.length === latest.segments.length)
          onLines(latest, translations, target);
      }
    } catch { failed = true; } finally { busy = false; }
  }
  return {
    push(doc) {
      if (failed || signal.aborted || !doc.segments.length) return;
      source ??= unknownLanguage(config.source) ? doc.language : config.source;
      if (unknownLanguage(source)) { source = undefined; return; }
      latest = doc;
      if (!busy) void drain();
    },
    stop() {
      controller.abort();
      try { translator?.destroy?.(); } catch { /* The browser may already have closed the session. */ }
      if (translations.length) return {source, target, translations, texts:latest.segments.slice(0, translations.length).map(s => s.text)};
    },
  };
}
