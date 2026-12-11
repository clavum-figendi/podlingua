import {html, on, go, downloadBlob} from '../ui/dom.js';
import {icon} from '../ui/icons.js';
import {iconBtn, empty} from '../ui/parts.js';
import {openSheet, closeSheet, toast, ask} from '../ui/feedback.js';
import {store} from '../services/store.js';
import {languageName} from '../services/prefs.js';
import {words, removeWord, reviewWord, saveWord, clearWords} from '../services/words.js';
import {dueWords, nextReviewLabel, isDue, isLearned, exportWords, INTERVAL_DAYS} from '../vocabulary.js';
import {playRange} from '../services/player.js';
import {speak} from './reader.js';

const ui = {q: '', pair: '', session: null};
const pairOf = w => `${w.source}-${w.target}`;
const pairLabel = pair => { const [s, t] = pair.split(/-(?=[a-z]{2,3}(?:-|$))/i); return `${languageName(s)} → ${languageName(t)}`; };
const visible = () => {
  const q = ui.q.trim().toLocaleLowerCase();
  return words.filter(w => (!ui.pair || pairOf(w) === ui.pair) && (!q || `${w.word} ${w.translation} ${w.context}`.toLocaleLowerCase().includes(q)));
};
/** Sentence with the saved word emphasised. */
function inContext(w) {
  const at = w.context.toLocaleLowerCase().indexOf(w.word.toLocaleLowerCase());
  return at < 0 ? w.context : html`${w.context.slice(0, at)}<mark>${w.context.slice(at, at + w.word.length)}</mark>${w.context.slice(at + w.word.length)}`;
}
const strength = w => html`<span class="strength" title="Review level ${w.box} of ${INTERVAL_DAYS.length}" aria-hidden="true">${INTERVAL_DAYS.map((_, i) => html`<i class="${i < w.box ? 'on' : ''}"></i>`)}</span>`;

function row(w) {
  const due = isDue(w), hasEpisode = store.byId.has(w.episodeId);
  return html`<article class="word" data-key="${w.id}">
    <div class="word-main">
      <p class="word-head"><strong lang="${w.source}">${w.word}</strong>${w.translation ? html`<span class="word-tr" lang="${w.target}">${w.translation}</span>` : html`<button type="button" class="link small" data-act="word-edit" data-id="${w.id}">Add meaning</button>`}</p>
      ${w.context ? html`<p class="word-context" lang="${w.source}">${inContext(w)}</p>` : ''}
      <p class="word-meta">${strength(w)}<span class="${due ? 'due' : ''}">${nextReviewLabel(w)}</span>${w.episodeTitle ? html`<span class="clip">${w.episodeTitle}</span>` : ''}</p>
    </div>
    <span class="word-tail">
      ${'speechSynthesis' in globalThis ? iconBtn('volume', `Hear “${w.word}”`, 'word-speak', {id: w.id}) : ''}
      ${hasEpisode ? iconBtn('replay', 'Hear it in the episode', 'word-play', {id: w.id}) : ''}
      ${iconBtn('more', `More for “${w.word}”`, 'word-menu', {id: w.id})}
    </span>
  </article>`;
}

function list() {
  if (!words.length) return html`<div class="page">${empty('words', 'Tap any word while you read along, then choose “Save word”. Saved words come back here for review.', html`<a class="btn primary" href="#/home">${icon('headphones')}Start listening</a>`)}</div>`;
  const pairs = [...new Set(words.map(pairOf))], shown = visible(), due = dueWords(shown, Date.now(), Infinity).length, learned = shown.filter(isLearned).length;
  return html`<div class="page">
    <header class="page-head"><h1>Words</h1>
      <div class="head-tools">
        <label class="filter-field">${icon('search')}<input type="search" value="${ui.q}" placeholder="Find a word" data-input="words-q" aria-label="Find a word"></label>
        ${iconBtn('more', 'Export and more', 'words-menu')}
      </div>
    </header>
    <section class="review-card ${due ? '' : 'calm'}">
      <div><span class="kicker">${shown.length} saved · ${learned} learned</span>
        <h2>${due ? `${due} ${due === 1 ? 'word' : 'words'} to review` : 'All caught up'}</h2>
        ${due ? '' : html`<p class="muted">${shown.length ? `Next review ${nextReviewLabel([...shown].sort((a, b) => a.due - b.due)[0])}.` : ''}</p>`}</div>
      ${due ? html`<button type="button" class="btn primary big" data-act="words-review">${icon('play')}Review</button>` : html`<button type="button" class="btn" data-act="words-review" data-all="1">${icon('refresh')}Practise anyway</button>`}
    </section>
    ${pairs.length > 1 ? html`<div class="chips wrap" role="group" aria-label="Languages"><button type="button" class="chip ${ui.pair ? '' : 'on'}" data-act="words-pair" data-pair="">All</button>${pairs.map(p => html`<button type="button" class="chip ${ui.pair === p ? 'on' : ''}" data-act="words-pair" data-pair="${p}">${pairLabel(p)}</button>`)}</div>` : ''}
    <div class="word-list">${shown.length ? shown.slice(0, 500).map(row) : html`<p class="muted center">Nothing matches “${ui.q}”.</p>`}</div>
    ${shown.length > 500 ? html`<p class="fineprint center">Showing the 500 most recent of ${shown.length}. Search to find older words.</p>` : ''}
  </div>`;
}

/* ---------- Review session ---------- */
function startSession(all) {
  const pool = visible(), cards = all ? [...pool].sort((a, b) => a.due - b.due).slice(0, 20) : dueWords(pool, Date.now(), 30);
  if (!cards.length) return toast('Nothing to review yet');
  ui.session = {ids: cards.map(c => c.id), at: 0, shown: false, again: 0, known: 0};
  go('words/review');
}
function review() {
  const s = ui.session;
  if (!s) return list();
  const done = s.at >= s.ids.length, w = !done && words.find(x => x.id === s.ids[s.at]);
  if (done || !w) return html`<div class="page review-page">
    <div class="review-done">${icon('check')}<h1>Session complete</h1>
      <p class="muted">${s.known} remembered${s.again ? ` · ${s.again} to see again soon` : ''}</p>
      <div class="action-row center"><a class="btn primary" href="#/words">${icon('words')}Back to words</a><a class="btn" href="#/home">${icon('headphones')}Listen</a></div>
    </div></div>`;
  const hasEpisode = store.byId.has(w.episodeId);
  return html`<div class="page review-page">
    <header class="review-top">${iconBtn('close', 'End review', 'go', {to: 'words'})}<span class="review-progress" role="progressbar" aria-label="Review progress" aria-valuemin="0" aria-valuemax="${s.ids.length}" aria-valuenow="${s.at}"><i style="width:${(s.at / s.ids.length * 100).toFixed(1)}%"></i></span><span class="muted small">${s.at + 1} / ${s.ids.length}</span></header>
    <article class="flashcard" data-key="${w.id}">
      <span class="kicker">${languageName(w.source)}</span>
      <h2 lang="${w.source}">${w.word}</h2>
      ${w.context ? html`<p class="flash-context" lang="${w.source}">${inContext(w)}</p>` : ''}
      <div class="flash-tools">
        ${'speechSynthesis' in globalThis ? html`<button type="button" class="chip" data-act="word-speak" data-id="${w.id}">${icon('volume')}Hear word</button>` : ''}
        ${hasEpisode ? html`<button type="button" class="chip" data-act="word-play" data-id="${w.id}">${icon('replay')}Hear in episode</button>` : ''}
      </div>
      ${s.shown ? html`<div class="flash-answer"><p class="flash-tr" lang="${w.target}">${w.translation || '—'}</p>${w.contextTranslation ? html`<p class="muted" lang="${w.target}">${w.contextTranslation}</p>` : ''}</div>` : ''}
    </article>
    ${s.shown
      ? html`<div class="grades"><button type="button" class="btn grade again" data-act="review-grade" data-grade="again"><strong>Again</strong><small>10 min</small></button>
          <button type="button" class="btn grade good" data-act="review-grade" data-grade="good"><strong>Good</strong><small>${INTERVAL_DAYS[Math.min(INTERVAL_DAYS.length - 1, w.box)]} d</small></button>
          <button type="button" class="btn grade easy" data-act="review-grade" data-grade="easy"><strong>Easy</strong><small>${INTERVAL_DAYS[Math.min(INTERVAL_DAYS.length - 1, w.box + 1)]} d</small></button></div>`
      : html`<button type="button" class="btn primary big wide" data-act="review-show">Show meaning</button>`}
    <p class="fineprint center hide-touch">Space shows the meaning · 1 Again · 2 Good · 3 Easy</p>
  </div>`;
}
async function grade(value) {
  const s = ui.session;
  if (!s?.shown) return;
  await reviewWord(s.ids[s.at], value);
  if (value === 'again') s.again++; else s.known++;
  s.at++; s.shown = false;
  window.dispatchEvent(new Event('podlingua:render'));
}
document.addEventListener('keydown', e => {
  const s = ui.session;
  if (!s || !location.hash.startsWith('#/words/review') || s.at >= s.ids.length || e.altKey || e.ctrlKey || e.metaKey || document.querySelector('dialog[open]')) return;
  if (!s.shown && (e.key === ' ' || e.key === 'Enter')) { s.shown = true; window.dispatchEvent(new Event('podlingua:render')); }
  else if (s.shown && ['1', '2', '3'].includes(e.key)) grade(['again', 'good', 'easy'][Number(e.key) - 1]);
  else if (s.shown && (e.key === ' ' || e.key === 'Enter')) grade('good');
  else return;
  e.preventDefault(); e.stopImmediatePropagation();
}, true);

/* ---------- Sheets ---------- */
const closeBtn = html`<button type="button" class="icon-btn sheet-close" data-act="sheet-close" aria-label="Close">${icon('close')}</button>`;
const menuSheet = () => html`${closeBtn}<h2 class="sheet-title">${icon('words')}Words</h2><div class="menu">
  <button type="button" data-act="words-export" data-format="anki">${icon('download')}Export for Anki (text file)</button>
  <button type="button" data-act="words-export" data-format="csv">${icon('download')}Export spreadsheet (CSV)</button>
  <button type="button" class="danger" data-act="words-clear">${icon('trash')}Delete all words</button>
</div><p class="fineprint">Anki: File › Import, then pick the exported file. Words are also part of the library backup in Settings.</p>`;
let editing = '';
const wordSheet = () => {
  const w = words.find(x => x.id === editing);
  if (!w) return html`${closeBtn}<p class="muted">This word was removed.</p>`;
  return html`${closeBtn}<h2 class="sheet-title" lang="${w.source}">${w.word}</h2>
    <form data-submit="word-save" class="stack">
      <label class="field"><span>Meaning</span><input name="translation" value="${w.translation}" maxlength="500" lang="${w.target}" autocomplete="off"></label>
      <label class="field"><span>Example sentence</span><textarea name="context" rows="3" maxlength="1000" lang="${w.source}">${w.context}</textarea></label>
      <div class="row-end"><button type="button" class="btn ghost danger" data-act="word-remove" data-id="${w.id}">${icon('trash')}Delete</button><button type="submit" class="btn primary">${icon('check')}Save</button></div>
    </form>
    <p class="fineprint">${pairLabel(pairOf(w))} · saved ${new Date(w.createdAt).toLocaleDateString()} · reviewed ${w.reviews}×</p>`;
};

on('click', {
  'words-review': el => startSession(Boolean(el.dataset.all)),
  'words-pair': el => { ui.pair = el.dataset.pair; window.dispatchEvent(new Event('podlingua:render')); },
  'words-menu': () => openSheet(menuSheet),
  'words-export': el => {
    const rows = visible(), anki = el.dataset.format === 'anki';
    downloadBlob(new Blob([exportWords(rows, el.dataset.format)], {type: anki ? 'text/plain;charset=utf-8' : 'text/csv;charset=utf-8'}), `podlingua-words-${new Date().toISOString().slice(0, 10)}.${anki ? 'txt' : 'csv'}`);
    closeSheet(); toast(`Exported ${rows.length} ${rows.length === 1 ? 'word' : 'words'}`);
  },
  async 'words-clear'() {
    if (!await ask('Delete all saved words?', {detail: `${words.length} words and their review progress are removed from this browser.`, confirm: 'Delete all', danger: true})) return;
    await clearWords(); closeSheet(); toast('Words deleted');
  },
  'word-menu': el => { editing = el.dataset.id; openSheet(wordSheet); },
  'word-edit': el => { editing = el.dataset.id; openSheet(wordSheet); },
  async 'word-remove'(el) { const w = words.find(x => x.id === el.dataset.id); await removeWord(el.dataset.id); closeSheet(); if (w) toast(`Removed “${w.word}”`, {action: {label: 'Undo', run: () => saveWord(w)}}); },
  'word-speak': el => { const w = words.find(x => x.id === el.dataset.id); if (w) speak(w.word, w.source); },
  async 'word-play'(el) {
    const w = words.find(x => x.id === el.dataset.id), e = w && store.byId.get(w.episodeId);
    if (!e) return;
    const line = e.doc?.segments.find(s => w.at >= s.start - 0.01 && w.at < s.end) || e.doc?.segments.find(s => s.text === w.context);
    await playRange(e.id, line ? line.start : Math.max(0, w.at - 1), line ? line.end : w.at + 6);
  },
  'review-show': () => { ui.session.shown = true; window.dispatchEvent(new Event('podlingua:render')); },
  'review-grade': el => grade(el.dataset.grade),
});
on('input', {'words-q': el => { ui.q = el.value; window.dispatchEvent(new Event('podlingua:render')); }});
on('submit', {
  async 'word-save'(form) {
    const w = words.find(x => x.id === editing), data = new FormData(form);
    if (!w) return;
    await saveWord({...w, translation: String(data.get('translation') || ''), context: String(data.get('context') || '')});
    closeSheet(); toast('Saved');
  },
});

export default {
  render: (mode) => mode === 'review' ? review() : list(),
  title: mode => mode === 'review' ? 'Review' : 'Words',
  leave() { ui.session = null; },
};
