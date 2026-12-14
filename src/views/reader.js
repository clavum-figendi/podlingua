import {html, esc, on, clock, downloadBlob, pickFiles} from '../ui/dom.js';
import {icon} from '../ui/icons.js';
import {cover, iconBtn, ring, empty, segmented, toggle as switchControl} from '../ui/parts.js';
import {openSheet, closeSheet, toast} from '../ui/feedback.js';
import {coverOf, showTitle} from '../services/store.js';
import {prefs, savePrefs, engineConfig, providerOf, languageName} from '../services/prefs.js';
import {activeJob, failedJob, jobLabel} from '../services/jobs.js';
import {player, media, current as savedEpisode, seek, resume, setRate, setSleep, sleepRemaining, markLoop, clearLoop, setLoop, addBookmark, analyzeClarity, setClarity, next, pictureInPicture} from '../services/player.js';
import {lineIndexAt, lineToHear, stepLine} from '../study.js';
import {findWord, saveWord, removeWord, savedForms, wordsRevision} from '../services/words.js';
import {activeSegments, tokenize, exportTranscript} from '../core.js';
import {lookup, needsDeepLRelay} from '../engines.js';
import * as library from '../services/library.js';

// Only the reader sees drafts. Everything else continues to use the last
// completed episode until the background job has committed successfully.
function current() {
  const episode = savedEpisode(), preview = episode && activeJob(episode.id)?.preview;
  return preview ? {...episode, doc: preview} : episode;
}

const ui = {search: false, q: '', follow: true, scrubbing: false, lookup: null, lookupConsent: false, chapters: null, chaptersFor: ''};
// Line-by-line listening: `line` is the line being heard, `heard` the one just finished (for replay).
const study = {line: null, heard: null};
const unknown = lang => !lang || ['auto', 'unknown', 'und'].includes(lang);

/* ---------- Transcript markup (memoised; the expensive part) ---------- */
const words = (text, lang, side) => tokenize(text, lang).map(t => t.isWord ? `<span class="w" data-side="${side}">${esc(t.text)}</span>` : esc(t.text)).join('');
function sourceMarkup(s, lang) {
  if (!s.words?.length) return words(s.text, lang, 'src');
  let cursor = 0, out = '';
  for (const w of s.words) {
    const at = s.text.indexOf(w.text.trim(), cursor);
    if (at < 0) return words(s.text, lang, 'src');
    out += esc(s.text.slice(cursor, at)) + `<span class="w" data-side="src" data-s="${w.start}" data-e="${w.end}">${esc(w.text.trim())}</span>`;
    cursor = at + w.text.trim().length;
  }
  return out + esc(s.text.slice(cursor));
}
let memo = {key: ''};
/**
 * Content fingerprint of a transcript (FNV-1a over its text). The episode record is rewritten every few
 * seconds while playing (position), so its revision cannot key the rendered transcript: that would rebuild
 * thousands of lines, and drop highlights and revealed translations, on every pause.
 */
const signatures = new WeakMap();
function docSignature(doc) {
  let sig = signatures.get(doc);
  if (sig) return sig;
  let h = 0x811c9dc5;
  const mix = text => { for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193); h = Math.imul(h ^ 0x1f, 0x01000193); };
  for (const s of doc.segments) {
    mix(s.text); mix(s.translation ?? '\u0000'); mix(s.speaker ?? ''); mix(String(s.start)); mix(String(s.end));
    for (const w of s.words || []) { mix(w.text); mix(String(w.start)); mix(String(w.end)); }
  }
  sig = `${doc.segments.length}.${doc.language}.${doc.targetLanguage || ''}.${doc.translationProvider || ''}.${(h >>> 0).toString(36)}`;
  signatures.set(doc, sig);
  return sig;
}
function translationMarkup(s, doc) {
  return s.translation === undefined ? '' : `<span class="tr" lang="${esc(doc.targetLanguage)}" dir="auto">${words(s.translation, doc.targetLanguage, 'tr')}</span>`;
}

function lineMarkup(s, i, doc) {
  const r = prefs.reader;
  return `<p class="seg" data-i="${i}">${r.timestamps ? `<button type="button" class="ts" data-act="seek" data-at="${s.start}" tabindex="-1">${clock(s.start)}</button>` : ''}`
    + `${r.speakers && s.speaker ? `<span class="spk">${esc(s.speaker)}</span>` : ''}`
    + `<span class="src" lang="${esc(doc.language)}" dir="auto">${sourceMarkup(s, doc.language)}</span>${translationMarkup(s, doc)}</p>`;
}

function transcriptMarkup(e) {
  const doc = e.doc, r = prefs.reader;
  // A live job appends source lines or fills translations in order. Keep
  // the shell stable so focus, scroll and revealed answers survive each batch.
  const key = [e.id, doc.live?.id || docSignature(doc), doc.language, r.layout, r.timestamps, r.speakers].join('|');
  if (memo.key === key && (!doc.live || memo.doc === doc)) return memo;
  const provider = doc.translationProvider;
  const credit = provider === 'google' ? '<a class="credit" href="https://translate.google.com" target="_blank" rel="noopener"><img src="./credits/google-translate/color-regular.png" alt="powered by Google Translate" height="16"></a>' : '';
  memo = {key, doc, credit};
  return memo;
}

function liveStatus(e, job) {
  const doc = e.doc, live = doc.live;
  if (!live || !job) return '';
  const lines = doc.segments.length;
  const label = live.kind === 'translate' ? `${live.translated} of ${lines} lines translated`
    : `${lines} ${lines === 1 ? 'line' : 'lines'} · through ${clock(doc.segments.at(-1).end)}${live.translated ? ' · ' + live.translated + ' translated' : ''}`;
  return html`<div class="reader-live">
    ${ring(job.progress)}<span role="status">${jobLabel(job)} · ${label}</span>
    <button type="button" class="btn small ghost" data-act="job-cancel" data-id="${e.id}">Cancel</button>
  </div>`;
}

/* ---------- View ---------- */
function noTranscript(e) {
  const job = activeJob(e.id), failed = failedJob(e.id);
  if (job) return html`<div class="read-empty">${ring(job.status === 'running' ? job.progress : null)}<h2>${jobLabel(job)}…</h2><p class="muted">${job.message || 'You can keep listening meanwhile.'}</p><button type="button" class="btn ghost" data-act="job-cancel" data-id="${e.id}">Cancel</button></div>`;
  return html`<div class="read-empty">
    <span class="read-empty-art" aria-hidden="true">${icon('quote')}</span>
    <h2>Read along</h2>
    ${failed ? html`<p class="hint warn">${icon('alert')}${failed.error}</p>` : ''}
    <div class="action-col">
      <button type="button" class="btn primary big" data-act="process" data-id="${e.id}" data-kind="asr">${icon('wave')}Create transcript</button>
      <button type="button" class="btn ghost" data-act="reader-import" data-id="${e.id}">${icon('file')}Import transcript file</button>
    </div>
  </div>`;
}

function langBar(e) {
  const doc = e.doc, job = activeJob(e.id);
  return html`<div class="lang-bar">
    ${liveStatus(e, job)}
    <span class="lang-chip">${icon('wave')}${unknown(doc.language) ? 'Original' : languageName(doc.language)}</span>
    ${doc.targetLanguage ? html`<span class="lang-chip is-tr">${icon('translate')}${languageName(doc.targetLanguage)}</span>`
      : doc.live ? '' : job?.kind === 'translate' ? html`<span class="lang-chip">${ring(job.progress)}${jobLabel(job)}</span>`
        : html`<button type="button" class="btn small" data-act="process" data-id="${e.id}" data-kind="translate">${icon('translate')}Translate</button>`}
    <span class="grow"></span>
    <button type="button" class="chip study-chip ${prefs.reader.pauseLines ? 'on' : ''}" data-act="reader-pause-lines" aria-pressed="${String(prefs.reader.pauseLines)}" title="Pause after every line (L)">${icon('lines')}<span>Line by line</span></button>
    ${doc.targetLanguage ? html`<button type="button" class="chip study-chip ${prefs.reader.hideTranslation ? 'on' : ''}" data-act="reader-hide-translation" aria-pressed="${String(prefs.reader.hideTranslation)}" title="Hide translations until tapped (T)">${icon(prefs.reader.hideTranslation ? 'eyeOff' : 'eye')}<span>${prefs.reader.hideTranslation ? 'Translation hidden' : 'Hide translation'}</span></button>` : ''}
    ${ui.search ? html`<div class="reader-find">
      <label class="filter-field">${icon('search')}<input id="reader-q" type="search" value="${ui.q}" placeholder="Find in transcript" data-input="reader-q" aria-label="Find in transcript" aria-controls="transcript"></label>
      <span id="find-count" role="status"></span>
      ${iconBtn('up', 'Previous match (Shift+Enter)', 'find-prev')}
      ${iconBtn('down', 'Next match (Enter)', 'find-next')}
      ${iconBtn('close', 'Close search (Escape)', 'reader-search')}
    </div>` : ''}
  </div>`;
}

function chapterTicks(e) {
  const d = media.duration;
  if (!Number.isFinite(d) || !e.chapters?.length) return '';
  return html`${e.chapters.map(c => html`<i class="tick" style="left:${(c.start / d * 100).toFixed(2)}%"></i>`)}`;
}
function loopBand() {
  const {a, b} = player.loop, d = media.duration;
  if (a === null || !Number.isFinite(d)) return '';
  return html`<i class="loop-band" style="left:${(a / d * 100).toFixed(2)}%;width:${(((b ?? a) - a) / d * 100).toFixed(2)}%"></i>`;
}

function transport(e) {
  const sleeping = player.sleep.deadline ? clock(sleepRemaining() / 1000) : player.sleep.end ? 'End' : '';
  return html`<footer class="transport">
    ${!player.hasVideo ? html`<button type="button" class="player-size" data-act="reader-size" aria-expanded="${String(!ui.compact)}">${icon(ui.compact ? 'up' : 'down')}${ui.compact ? 'Expand player' : 'Minimize player'}</button>` : ''}
    <div class="scrub">
      <span class="time" id="t-now">${clock(media.currentTime)}</span>
      <div class="scrub-track">${chapterTicks(e)}${loopBand()}<input id="scrubber" type="range" min="0" max="${Number.isFinite(media.duration) ? media.duration : 0}" step="0.1" value="${media.currentTime}" data-input="scrub" aria-label="Position"></div>
      <span class="time" id="t-left">-${clock((media.duration || 0) - media.currentTime)}</span>
    </div>
    <div class="controls">
      <button type="button" class="chip" data-act="reader-speed" aria-label="${player.rate}× playback speed">${player.rate}×</button>
      ${e.doc && prefs.reader.pauseLines
        ? html`<button type="button" class="icon-btn big" data-act="reader-line" data-step="-1" aria-label="Previous line" title="Previous line (↑)">${icon('left')}</button>`
        : html`<button type="button" class="icon-btn big" data-act="skip" data-dir="-1" aria-label="Skip back">${icon('back')}</button>`}
      <button type="button" class="play-btn big" data-act="toggle" aria-label="${media.paused ? 'Play' : 'Pause'}" ${e.audio || e.audioUrl ? '' : 'disabled'}>${icon(media.paused ? 'play' : 'pause')}</button>
      ${e.doc && prefs.reader.pauseLines
        ? html`<button type="button" class="icon-btn big" data-act="reader-line" data-step="1" aria-label="Next line" title="Next line (↓)">${icon('right')}</button>`
        : html`<button type="button" class="icon-btn big" data-act="skip" data-dir="1" aria-label="Skip forward">${icon('forward')}</button>`}
      <button type="button" class="chip ${sleeping ? 'on' : ''}" data-act="reader-sleep" aria-label="Sleep timer ${sleeping}">${icon('timer')}${sleeping}</button>
    </div>
    <div class="controls secondary">
      ${e.doc ? iconBtn('replay', 'Replay this line (R)', 'reader-line', {step: 0}) : ''}
      ${iconBtn('bookmark', 'Bookmark this moment', 'reader-bookmark')}
      ${iconBtn('loop', player.loop.b !== null ? 'Clear loop' : player.loop.a !== null ? 'Set loop end' : 'Loop a passage', player.loop.b !== null ? 'reader-loop-clear' : 'reader-loop', {}, player.loop.a !== null ? 'on' : '')}
      ${iconBtn('volume', 'Clarity', 'reader-clarity', {}, player.clarity.skip || player.clarity.level ? 'on' : '')}
      ${iconBtn('chapters', 'Chapters', 'reader-chapters')}
      ${player.hasVideo ? html`${iconBtn('pip', 'Picture in picture', 'reader-pip')}${iconBtn('expand', 'Full screen', 'reader-fullscreen')}` : ''}
      ${iconBtn('next', 'Next in queue', 'reader-next')}
    </div>
  </footer>`;
}

function render() {
  const e = current();
  if (!e) return html`<div class="page">${empty('headphones', 'Nothing playing.', html`<a class="btn primary" href="#/library/new">${icon('library')}Open library</a>`)}</div>`;
  if (ui.episode !== e.id || !e.doc) {
    Object.assign(ui, {episode: e.id, search: false, q: '', follow: true});
    study.line = study.heard = null;
  }
  const t = markupOrEmpty(e);
  return html`<div class="reader ${e.doc?.live ? 'has-draft' : ''} layout-${prefs.reader.layout} ${prefs.reader.hideTranslation ? 'veil-tr' : ''}" style="--reader-size:${prefs.reader.size}px">
    <header class="reader-top">
      ${iconBtn('down', 'Close player', 'back', {}, 'reader-close')}
      <button type="button" class="reader-title" data-act="episode" data-id="${e.id}"><span class="kicker">${showTitle(e)}</span><span>${e.title}</span></button>
      ${e.doc ? iconBtn('search', 'Find', 'reader-search', {}, ui.search ? 'on' : '') : ''}
      ${e.doc ? iconBtn('text', 'Reading options', 'reader-options') : ''}
      ${iconBtn('sliders', 'Transcription and translation settings', 'process', {id:e.id, kind:savedEpisode()?.doc ? 'translate' : 'asr'})}
      ${iconBtn('more', 'More', 'reader-more')}
    </header>
    <div class="reader-grid ${ui.compact && !player.hasVideo ? 'compact-player' : ''}">
      <aside class="reader-side">
        <div class="art ${player.hasVideo ? 'video-slot' : ''}">${player.hasVideo ? '' : cover(coverOf(e), showTitle(e) || e.title, 'hero')}</div>
        ${player.error ? html`<p class="hint warn">${icon('alert')}${player.error}${e.audioUrl && !e.audio ? html` <button type="button" class="link" data-act="sheet-download" data-id="${e.id}">Download</button>` : ''}</p>` : ''}
        ${transport(e)}
      </aside>
      <section class="read-pane ${e.doc ? '' : 'empty-pane'}">
        ${e.doc ? langBar(e) : ''}
        ${t}
        ${e.doc && (e.audio || e.audioUrl) && !ui.follow && !ui.search ? html`<button type="button" class="follow-pill" data-act="reader-follow">${icon('down')}Back to now</button>` : ''}
        ${ui.lookup ? lookupBubble() : ''}
      </section>
    </div>
  </div>`;
}
function markupOrEmpty(e) {
  if (!e.doc) return noTranscript(e);
  // The patcher preserves this subtree by signature. Parse its contents only
  // on first mount or a real transcript change, never on transport updates.
  const {key} = transcriptMarkup(e);
  return html`<div id="transcript" class="transcript" data-sig="${key}" tabindex="0"></div>`;
}

const transcripts = new WeakMap();
function mountTranscript() {
  const box = document.querySelector('#transcript');
  if (!box) return;
  let state = transcripts.get(box);
  const {key, doc, credit} = memo;
  if (state?.key !== key) {
    const markup = doc.segments.map((s, i) => lineMarkup(s, i, doc)).join('');
    box.innerHTML = (markup || '<p class="muted center">No transcript lines.</p>') + credit;
    state = {key, rows: [...box.querySelectorAll('.seg')], active: [], query: '', hits: [], index: 0, translated: doc.live?.translated || 0};
    transcripts.set(box, state);
    lastSeg = -1;
  } else if (doc.live && (state.rows.length < doc.segments.length || state.translated < doc.live.translated)) {
    const oldLength = state.rows.length;
    for (let i = state.translated; i < Math.min(oldLength, doc.live.translated); i++) {
      state.rows[i].insertAdjacentHTML('beforeend', translationMarkup(doc.segments[i], doc));
    }
    if (oldLength < doc.segments.length) {
      const next = doc.segments.slice(oldLength).map((s, i) => lineMarkup(s, oldLength + i, doc)).join('');
      box.insertAdjacentHTML('beforeend', next);
      for (let i = oldLength; i < doc.segments.length; i++) state.rows.push(box.children[i]);
      delete box.dataset.marked;
    }
    state.translated = doc.live.translated;
    state.fields = null;
    if (state.query) state.query = null;
  }
  updateFind();
  if (ui.jump != null) {
    const row = transcripts.get(box).rows[ui.jump];
    ui.jump = null;
    if (row && !current().audio && !current().audioUrl) {
      row.classList.add('phrase-target');
      row.scrollIntoView({block: 'center', behavior: 'instant'});
    }
  }
}

function updateFind(step = 0) {
  const box = document.querySelector('#transcript'), state = transcripts.get(box), doc = current()?.doc;
  if (!state || !doc || ui.episode !== player.id || state.rows.length !== doc.segments.length) return;
  const query = ui.q.trim().toLocaleLowerCase(), changed = query !== state.query;
  if (changed || step) state.hits[state.index]?.classList.remove('find-current');
  if (changed) {
    state.query = query;
    const selected = state.hits[state.index];
    state.hits = [];
    if (!state.fields) box.querySelector('.phrase-target')?.classList.remove('phrase-target');
    // Build once on first search and reuse across keystrokes and position saves.
    state.fields ??= doc.segments.map(s => [s.text, s.translation, s.speaker]
      .filter(Boolean).map(value => value.toLocaleLowerCase()));
    state.rows.forEach((row, i) => {
      const hidden = !!query && !state.fields[i].some(value => value.includes(query));
      if (hidden !== row.hidden) row.hidden = hidden;
      if (query && !hidden) state.hits.push(row);
    });
    state.index = Math.max(0, state.hits.indexOf(selected));
    lastSeg = -1;
  }
  const count = state.hits.length;
  if (count && (changed || step)) {
    state.index = (state.index + step + count) % count;
    const row = state.hits[state.index];
    row.classList.add('find-current');
    row.scrollIntoView({block: 'center', behavior: 'instant'});
  }
  const status = document.querySelector('#find-count');
  if (!status) return;
  status.textContent = !query ? '' : count ? `${state.index + 1} of ${count}` : 'No matches';
  for (const button of document.querySelectorAll('.reader-find [data-act^="find-"]')) button.disabled = count < 2;
}

/* ---------- Live sync (no re-render on time updates) ---------- */
let lastSeg = -1;
function tick(m) {
  const scrub = document.querySelector('#scrubber');
  if (!scrub) return;
  if (!ui.scrubbing) { if (Number.isFinite(m.duration)) scrub.max = m.duration; scrub.value = m.currentTime; }
  document.querySelector('#t-now').textContent = clock(m.currentTime);
  document.querySelector('#t-left').textContent = '-' + clock((m.duration || 0) - m.currentTime);
  const episode = current(), doc = episode?.doc, box = document.querySelector('#transcript');
  if (!doc || !box || ui.episode !== player.id || (!episode.audio && !episode.audioUrl)) return;
  const t = m.currentTime, active = activeSegments(doc, t);
  autoPause(m, doc.segments, t);
  const state = transcripts.get(box);
  if (!state || state.rows.length !== doc.segments.length) return;
  for (const index of state.active) {
    if (active.includes(index)) continue;
    const row = state.rows[index];
    row.classList.remove('on');
    for (const w of row.querySelectorAll('.heard,.now')) w.classList.remove('heard', 'now');
  }
  for (const index of active) state.rows[index].classList.add('on');
  state.active = active;
  const i = active.at(-1) ?? -1, el = state.rows[i];
  if (!el) return;
  // Highlighter: words fill in as they are heard — exact with word timings, proportional otherwise.
  const s = doc.segments[i], wordEls = el.querySelectorAll(prefs.reader.layout === 'target' ? '.tr .w' : '.src .w'), timed = el.querySelectorAll('.src .w[data-s]');
  let heard = Math.ceil((s.end > s.start ? (t - s.start) / (s.end - s.start) : 1) * wordEls.length);
  if (timed.length && prefs.reader.layout !== 'target') {
    heard = 0;
    for (const w of timed) { const start = Number(w.dataset.s); w.classList.toggle('now', t >= start && t < Number(w.dataset.e)); if (t >= start) heard++; }
  }
  wordEls.forEach((w, n) => w.classList.toggle('heard', n < heard));
  if (i !== lastSeg) {
    lastSeg = i;
    if (!state.query && ui.follow && prefs.reader.follow) el.scrollIntoView({block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'});
  }
}

/** Line by line: pause when the line being heard ends, without clipping the start of the next one. */
function autoPause(m, segments, t) {
  if (!prefs.reader.pauseLines || m.paused || m.seeking || player.loop.b !== null) { if (m.paused || m.seeking) study.line = null; return; }
  if (study.line === null) { study.line = lineToHear(segments, t); study.heard = null; return; }
  const line = segments[study.line];
  if (!line || t < line.end) return;
  const heard = study.line, following = segments[heard + 1];
  study.line = null;
  m.pause();
  // seek() re-enters tick(); remember the finished line afterwards so Replay repeats it, not the next one.
  if (following && t > following.start) seek(following.start);
  study.heard = heard;
}
/** The line a study command refers to: the one just finished while still parked at its end, else the one at the playhead. */
function currentLine(doc) {
  const t = media.currentTime, heard = doc.segments[study.heard];
  if (heard && media.paused && t >= heard.end - 0.5 && t <= Math.max(heard.end + 0.6, (doc.segments[study.heard + 1]?.start ?? 0) + 0.05)) return study.heard;
  return lineIndexAt(doc.segments, t);
}
/** Marks saved words in the rendered transcript; a cheap DOM pass instead of rebuilding the markup. */
let marked = '';
function markSavedWords() {
  const box = document.querySelector('#transcript'), doc = current()?.doc;
  if (!box || !doc) return;
  const stamp = `${box.dataset.sig}|${wordsRevision()}`;
  if (stamp === marked && box.dataset.marked === stamp) return;
  const forms = savedForms(unknown(doc.language) ? prefs.source : doc.language);
  const selector = forms.size ? '.w[data-side="src"]' : '.w.saved';
  for (const w of box.querySelectorAll(selector)) w.classList.toggle('saved', forms.size > 0 && forms.has(w.textContent.toLocaleLowerCase()));
  marked = box.dataset.marked = stamp;
}

function stopFollowing() {
  if (!ui.follow || ui.search) return;
  ui.follow = false;
  window.dispatchEvent(new Event('podlingua:render'));
}
for (const type of ['wheel', 'touchmove']) document.addEventListener(type, e => { if (e.target.closest?.('#transcript')) stopFollowing(); }, {passive: true});

/* ---------- Word lookup ---------- */
const lookupConsentToken = () => JSON.stringify(prefs.translation);
function lookupBubble() {
  const l = ui.lookup, p = providerOf('translation');
  const needsConsent = ui.lookupConsent !== lookupConsentToken();
  const relayRequired = p.id === 'deepl' && needsDeepLRelay(prefs.translation.endpoint);
  const saved = l.target && findWord(l.word, l.source, l.target);
  const edition = String(l.target || 'en').split('-')[0];
  const dictionary = /^[a-z]{2,3}$/.test(edition) ? `https://${edition}.wiktionary.org/wiki/${encodeURIComponent(l.word.toLocaleLowerCase())}` : '';
  return html`<div class="bubble" style="top:${l.top}px;left:${l.left}px" role="dialog" aria-label="Look up ${l.word}">
    <div class="bubble-head"><strong lang="${l.source}">${l.word}</strong>${iconBtn('close', 'Close', 'lookup-close')}</div>
    <p class="muted small">${languageName(l.source)} → ${languageName(l.target)}</p>
    ${needsConsent ? html`<p class="small">${relayRequired ? "Sends words and your DeepL API key through Podlingua's Cloudflare relay to DeepL for this session. The relay does not store them. Your DeepL API allowance applies." : p.id === 'local' ? 'Uses the on-device translator (model downloads once).' : `Sends the word to ${p.name}.`}</p><button type="button" class="btn primary small" data-act="lookup-allow">${icon('translate')}Translate</button>`
      : l.result === null ? html`<p>${ring(null)}</p>` : html`<p class="bubble-result ${l.failed ? 'muted small' : ''}" lang="${l.failed ? '' : l.target}">${l.result}</p>${p.id === 'google' ? html`<small>Google Translate</small>` : ''}`}
    <div class="bubble-actions">
      ${l.target ? html`<button type="button" class="btn small ${saved ? 'on' : 'primary'}" data-act="lookup-save" aria-pressed="${String(Boolean(saved))}">${icon(saved ? 'starFill' : 'star')}${saved ? 'Saved' : 'Save word'}</button>` : ''}
      ${'speechSynthesis' in globalThis ? iconBtn('volume', `Hear “${l.word}”`, 'lookup-speak') : ''}
      ${l.at !== null ? iconBtn('play', 'Play from here', 'seek', {at: l.at}) : ''}
    </div>
    <small class="fineprint">Machine translation. ${dictionary ? html`<a href="${dictionary}" target="_blank" rel="noopener noreferrer">Look up in Wiktionary</a>` : ''}</small>
  </div>`;
}
let lookupController = null;
async function runLookup() {
  const l = ui.lookup;
  if (!l || ui.lookupConsent !== lookupConsentToken()) return;
  lookupController?.abort();
  lookupController = new AbortController();
  const signal = lookupController.signal;
  try {
    const config = engineConfig('translation', {source: l.source, target: l.target, allowDownload: true, allowTranslationRelay: providerOf('translation').id === 'deepl' && needsDeepLRelay(prefs.translation.endpoint), allowCloud: providerOf('translation').id !== 'local'});
    const value = await lookup(l.word, l.source, l.target, config, {signal});
    if (ui.lookup === l) l.result = value;
  } catch (error) { if (ui.lookup === l && !signal.aborted) { l.result = error.message; l.failed = true; } }
  window.dispatchEvent(new Event('podlingua:render'));
}
/** Closes the bubble and, if looking the word up paused playback, carries on listening. */
function closeLookup() {
  const l = ui.lookup;
  if (!l) return;
  ui.lookup = null; lookupController?.abort(); globalThis.speechSynthesis?.cancel();
  if (l.resume && media.paused) resume();
  window.dispatchEvent(new Event('podlingua:render'));
}
document.addEventListener('click', e => {
  const veiled = prefs.reader.hideTranslation && e.target.closest?.('#transcript .seg:not(.shown) .tr');
  if (veiled) { veiled.closest('.seg').classList.add('shown'); return; }
  const w = e.target.closest?.('#transcript .w');
  if (!w) { if (ui.lookup && !e.target.closest('.bubble')) closeLookup(); return; }
  const doc = current()?.doc, seg = w.closest('.seg'), pane = document.querySelector('.read-pane');
  if (!doc || !pane) return;
  const s = doc.segments[Number(seg.dataset.i)], fromSource = w.dataset.side === 'src';
  const source = fromSource ? (unknown(doc.language) ? prefs.source : doc.language) : doc.targetLanguage;
  // Reverse lookups need the spoken language; with "Detect" and no detected language there is none to translate into.
  const target = fromSource ? doc.targetLanguage || prefs.target : (unknown(doc.language) ? (unknown(prefs.source) ? '' : prefs.source) : doc.language);
  const rect = w.getBoundingClientRect(), box = pane.getBoundingClientRect();
  // Looking a word up pauses the audio so nothing is missed; closing the bubble resumes it.
  const wasPlaying = !media.paused || Boolean(ui.lookup?.resume);
  if (!media.paused) media.pause();
  ui.lookup = {word: w.textContent.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '') || w.textContent, source: unknown(source) ? '' : source, target, result: null, failed: false, resume: wasPlaying,
    at: w.dataset.s ? Number(w.dataset.s) : s.start, context: fromSource ? s.text : s.translation || '', contextTranslation: fromSource ? s.translation || '' : s.text,
    top: rect.bottom - box.top + pane.scrollTop + 8, left: Math.max(8, Math.min(box.width - Math.min(300, box.width - 16) - 8, rect.left - box.left - 20))};
  if (!target) { ui.lookup.result = 'Choose the spoken language (Settings › Languages) to look up translated words.'; ui.lookup.failed = true; }
  window.dispatchEvent(new Event('podlingua:render'));
  if (target) runLookup();
});

/** Speaks text with the browser's built-in voices (no network service of ours involved). */
export function speak(text, lang) {
  const synth = globalThis.speechSynthesis;
  if (!synth || !text) return;
  synth.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  if (lang) utterance.lang = lang;
  utterance.rate = 0.9;
  synth.speak(utterance);
}
/** Previous (-1), replay (0) or next (+1) line, then keep playing from there. */
function goToLine(step) {
  const doc = current()?.doc;
  if (!doc?.segments.length) return;
  const i = stepLine(doc.segments, currentLine(doc), step, media.currentTime);
  study.line = study.heard = null; ui.follow = true; lastSeg = -1;
  seek(doc.segments[i].start);
  if (media.currentSrc) resume();
}
/** Loops the line being heard, or clears the loop. */
function toggleLineLoop() {
  const doc = current()?.doc;
  if (player.loop.b !== null) { clearLoop(); toast('Loop off'); return; }
  const line = doc?.segments[Math.max(0, currentLine(doc))];
  if (!line) return;
  study.line = study.heard = null;
  setLoop(line.start, line.end);
  if (media.currentSrc) resume();
  toast('Looping this line');
}
const shortcutsSheet = () => html`${closeBtn}<h2 class="sheet-title">${icon('info')}Keyboard shortcuts</h2>
  <dl class="keys">${[['Space', 'Play or pause'], ['← →', 'Skip back or forward'], ['↑ ↓', 'Previous or next line'], ['R', 'Replay this line'], ['L', 'Pause after every line'], ['O', 'Loop this line'], ['T', 'Hide or show translations'], ['F', 'Find in transcript'], ['Enter / Shift+Enter', 'Next / previous match'], ['Esc', 'Close search'], ['B', 'Bookmark this moment'], ['[ ]', 'Slower or faster'], ['?', 'This list']].map(([k, d]) => html`<div><dt><kbd>${k}</kbd></dt><dd>${d}</dd></div>`)}</dl>`;
document.addEventListener('keydown', e => {
  if (e.target.id === 'reader-q' && !e.isComposing && !e.defaultPrevented) {
    if (e.key === 'Escape') document.querySelector('.reader-top [data-act="reader-search"]').click();
    else if (e.key === 'Enter') updateFind(e.shiftKey ? -1 : 1);
    else return;
    e.preventDefault();
    return;
  }
  if (!document.body.classList.contains('route-play') || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || document.querySelector('dialog[open]') || e.target.closest('input,textarea,select,[contenteditable]')) return;
  const doc = current()?.doc, key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const act = name => document.querySelector(`[data-act="${name}"]`)?.click();
  if (key === 'Escape' && ui.lookup) closeLookup();
  else if (key === '?') openSheet(shortcutsSheet);
  else if (key === '[' || key === ']') {
    const at = SPEEDS.indexOf(player.rate), from = at < 0 ? SPEEDS.indexOf(1) : at;
    const to = SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, from + (key === ']' ? 1 : -1)))];
    setRate(to); toast(`Speed ${to}×`);
  }
  else if (key === 'b' && player.id) act('reader-bookmark');
  else if (!doc) return;
  else if (key === 'ArrowUp') goToLine(-1);
  else if (key === 'ArrowDown') goToLine(1);
  else if (key === 'r') goToLine(0);
  else if (key === 'l') act('reader-pause-lines');
  else if (key === 'o') toggleLineLoop();
  else if (key === 't' && doc.targetLanguage) act('reader-hide-translation');
  else if (key === 'f') act('reader-search');
  else return;
  e.preventDefault();
});

/* ---------- Small sheets ---------- */
const closeBtn = html`<button type="button" class="icon-btn sheet-close" data-act="sheet-close" aria-label="Close">${icon('close')}</button>`;
const SPEEDS = [0.5, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const speedSheet = () => html`${closeBtn}<h2 class="sheet-title">${icon('speed')}Speed</h2><div class="chips wrap">${SPEEDS.map(s => html`<button type="button" class="chip ${player.rate === s ? 'on' : ''}" data-act="set-speed" data-v="${s}">${s}×</button>`)}</div><p class="fineprint">Saved for this show.</p>`;
const sleepSheet = () => html`${closeBtn}<h2 class="sheet-title">${icon('timer')}Sleep timer</h2><div class="chips wrap">${[5, 10, 15, 30, 45, 60].map(m => html`<button type="button" class="chip" data-act="set-sleep" data-v="${m}">${m} min</button>`)}<button type="button" class="chip ${player.sleep.end ? 'on' : ''}" data-act="set-sleep" data-v="end">End of episode</button>${player.sleep.deadline || player.sleep.end ? html`<button type="button" class="chip" data-act="set-sleep" data-v="0">${icon('close')}Off</button>` : ''}</div>`;
const optionsSheet = () => {
  const r = prefs.reader;
  return html`${closeBtn}<h2 class="sheet-title">${icon('text')}Reading</h2>
    ${segmented('reader-layout', r.layout, [['stacked', 'Stacked', 'rows'], ['columns', 'Side by side', 'columns'], ['source', 'Original', 'wave'], ['target', 'Translation', 'translate']])}
    <label class="range-row">${icon('text')}<span class="sr">Text size</span><input type="range" min="15" max="32" step="1" value="${r.size}" data-input="reader-size" aria-label="Text size"><span>${r.size}</span></label>
    ${switchControl('reader-follow-pref', r.follow, 'Follow the audio')}
    ${switchControl('reader-timestamps', r.timestamps, 'Timestamps')}
    ${switchControl('reader-speakers', r.speakers, 'Speakers')}`;
};
const claritySheet = () => {
  const c = player.clarity;
  return html`${closeBtn}<h2 class="sheet-title">${icon('volume')}Clarity</h2>
    ${c.status === 'ready' ? html`${switchControl('clarity-skip', c.skip, 'Skip silences', `${c.ranges.length} found`)}${switchControl('clarity-level', c.level, 'Boost quiet speech', `Up to ${c.gain.toFixed(1)}×`)}`
      : html`<p class="muted">Analyzes the saved audio on this device. The original file is never changed.</p><button type="button" class="btn primary wide" data-act="clarity-analyze" ${c.status === 'analyzing' ? 'disabled' : ''}>${c.status === 'analyzing' ? ring(null) : icon('zap')}Analyze</button>`}`;
};
const chaptersSheet = () => html`${closeBtn}<h2 class="sheet-title">${icon('chapters')}Chapters</h2>
  ${ui.chapters === null ? html`<p>${ring(null)}</p>` : ui.chapters.length ? html`<ol class="chapter-list">${ui.chapters.map(c => html`<li><button type="button" class="link" data-act="seek" data-at="${c.start}" data-close="1"><span>${clock(c.start)}</span>${c.title || 'Chapter'}</button></li>`)}</ol>` : html`<p class="muted">No chapters for this episode.</p>`}`;
const moreSheet = () => {
  const e = savedEpisode();
  return html`${closeBtn}<h2 class="sheet-title">${e.title}</h2><div class="menu">
    <button type="button" data-act="episode" data-id="${e.id}">${icon('info')}Episode details</button>
    <button type="button" data-act="sheet-share" data-id="${e.id}">${icon('share')}Share</button>
    ${e.doc ? html`<button type="button" data-act="process" data-id="${e.id}" data-kind="translate">${icon('translate')}${e.doc.targetLanguage ? 'Translate again' : 'Translate'}</button>
      <button type="button" data-act="process" data-id="${e.id}" data-kind="asr">${icon('wave')}Transcribe again</button>
      ${['json', 'srt', 'vtt', 'text'].map(f => html`<button type="button" data-act="reader-export" data-format="${f}">${icon('download')}Export ${f === 'text' ? 'text' : f.toUpperCase()}</button>`)}` : ''}
    <button type="button" data-act="reader-import" data-id="${e.id}">${icon('file')}Import transcript file</button>
    <button type="button" data-act="sheet-bookmarks" data-id="${e.id}">${icon('bookmark')}Bookmarks</button>
    <button type="button" class="hide-touch" data-act="reader-shortcuts">${icon('info')}Keyboard shortcuts</button>
  </div>`;
};

on('click', {
  seek(el) { if (ui.lookup) ui.lookup.resume = false; study.line = study.heard = null; seek(Number(el.dataset.at)); if (media.paused && media.currentSrc) media.play().catch(() => {}); ui.follow = true; lastSeg = -1; if (el.dataset.close) closeSheet(); },
  'reader-search': () => {
    ui.search = !ui.search;
    if (!ui.search) ui.q = '';
    window.dispatchEvent(new Event('podlingua:render'));
    requestAnimationFrame(() => document.querySelector(ui.search ? '#reader-q' : '.reader-top [data-act="reader-search"]')?.focus());
  },
  'find-prev': () => updateFind(-1),
  'find-next': () => updateFind(1),
  'reader-follow': () => { ui.follow = true; lastSeg = -1; window.dispatchEvent(new Event('podlingua:render')); tick(media); },
  'reader-size': () => {
    ui.compact = !ui.compact;
    window.dispatchEvent(new Event('podlingua:render'));
    lastSeg = -1;
    tick(media);
  },
  'reader-options': () => openSheet(optionsSheet),
  'reader-more': () => openSheet(moreSheet),
  'reader-shortcuts': () => openSheet(shortcutsSheet),
  'reader-speed': () => openSheet(speedSheet),
  'reader-sleep': () => openSheet(sleepSheet),
  'reader-clarity': () => openSheet(claritySheet),
  async 'reader-chapters'() { const e = current(); if (ui.chaptersFor !== e.id) { ui.chapters = null; ui.chaptersFor = e.id; } openSheet(chaptersSheet); try { ui.chapters = await library.loadChapters(e.id); } catch (error) { ui.chapters = []; throw error; } finally { window.dispatchEvent(new Event('podlingua:render')); } },
  'set-speed': el => { setRate(Number(el.dataset.v)); closeSheet(); },
  'set-sleep': el => { setSleep(el.dataset.v === 'end' ? 'end' : Number(el.dataset.v)); closeSheet(); },
  async 'reader-bookmark'() { const at = await addBookmark(); toast(`Bookmarked ${clock(at)}`); },
  'reader-loop': () => { markLoop(); toast(player.loop.b !== null ? `Looping ${clock(player.loop.a)}–${clock(player.loop.b)}` : 'Loop start set. Tap again at the end.'); },
  'reader-loop-clear': () => clearLoop(),
  'clarity-analyze': () => analyzeClarity(),
  'reader-pip': () => pictureInPicture(),
  'reader-fullscreen': () => media.requestFullscreen(),
  async 'reader-next'() { if (!await next()) toast('Queue is empty'); },
  'reader-export': el => { const e = savedEpisode(), f = el.dataset.format; downloadBlob(new Blob([exportTranscript(e.doc, f)], {type: f === 'json' ? 'application/json' : 'text/plain;charset=utf-8'}), `${e.title}.${f === 'text' ? 'txt' : f}`); closeSheet(); },
  async 'reader-import'(el) { const [file] = await pickFiles({accept: '.json,.srt,.vtt'}); if (!file) return; await library.importTranscript(file, el.dataset.id); closeSheet(); toast('Transcript added'); },
  'lookup-close': () => closeLookup(),
  async 'lookup-save'() {
    const l = ui.lookup, e = current();
    if (!l) return;
    const saved = findWord(l.word, l.source, l.target);
    if (saved) { await removeWord(saved.id); toast(`Removed “${l.word}”`); }
    else {
      await saveWord({word: l.word, source: l.source, target: l.target, translation: l.failed || l.result === null ? '' : l.result, context: l.context, contextTranslation: l.contextTranslation, episodeId: e.id, episodeTitle: e.title, at: l.at});
      toast(`Saved “${l.word}”`, {action: {label: 'Words', run: () => { location.hash = '#/words'; }}});
    }
    window.dispatchEvent(new Event('podlingua:render'));
  },
  'lookup-speak': () => speak(ui.lookup.word, ui.lookup.source),
  'reader-pause-lines': () => { savePrefs({reader: {pauseLines: !prefs.reader.pauseLines}}); study.line = study.heard = null; toast(prefs.reader.pauseLines ? 'Line by line: playback pauses after each line' : 'Line by line off'); },
  'reader-hide-translation': () => { savePrefs({reader: {hideTranslation: !prefs.reader.hideTranslation}}); for (const el of document.querySelectorAll('#transcript .seg.shown')) el.classList.remove('shown'); },
  'reader-line': el => goToLine(Number(el.dataset.step)),
  'lookup-allow': () => { ui.lookupConsent = lookupConsentToken(); window.dispatchEvent(new Event('podlingua:render')); runLookup(); },
});
on('input', {
  scrub: el => { ui.scrubbing = true; seek(Number(el.value)); clearTimeout(ui.scrubTimer); ui.scrubTimer = setTimeout(() => { ui.scrubbing = false; }, 300); },
  'reader-q': el => { ui.q = el.value; updateFind(); if (!ui.q.trim()) tick(media); },
  'reader-size': el => savePrefs({reader: {size: Number(el.value)}}),
});
on('change', {
  'reader-layout': el => savePrefs({reader: {layout: el.value}}),
  'reader-follow-pref': el => savePrefs({reader: {follow: el.checked}}),
  'reader-timestamps': el => savePrefs({reader: {timestamps: el.checked}}),
  'reader-speakers': el => savePrefs({reader: {speakers: el.checked}}),
  'clarity-skip': el => setClarity({skip: el.checked}),
  'clarity-level': el => setClarity({level: el.checked}),
});

export default {
  render, tick, title: () => current()?.title || 'Player',
  mounted() { mountTranscript(); tick(media); markSavedWords(); },
  enter(mode, line) {
    ui.jump = mode === 'line' ? Number(line) : null;
    ui.follow = true;
    lastSeg = -1;
    study.line = study.heard = null;
  },
  leave() { memo = {key: ''}; ui.search = false; ui.q = ''; if (ui.lookup) { ui.lookup.resume = false; closeLookup(); } },
};
