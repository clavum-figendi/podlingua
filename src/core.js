const MAX_TEXT = 10 * 1024 * 1024;
const optionalText = (value, limit = MAX_TEXT) => {
  if (value == null) return undefined;
  if (typeof value !== 'string' || value.length > limit) throw new Error('Invalid or oversized transcript text');
  return value;
};
const time = value => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('Invalid transcript timestamp');
  return value;
};
export function normalizeDocument(input) {
  if (!input || !Array.isArray(input.segments) || input.segments.length > 100000) throw new Error('Expected a bounded transcript segments array');
  let previous = -1;
  const segments = input.segments.map(s => {
    const start = time(s.start ?? s.startTime ?? (s.startMs == null ? undefined : s.startMs / 1000));
    const end = time(s.end ?? s.endTime ?? (s.endMs == null ? undefined : s.endMs / 1000));
    if (end < start || start < previous) throw new Error('Transcript segments must be chronological; overlaps are allowed');
    previous = start;
    const result = {start, end, text: optionalText(s.text ?? s.body) ?? ''};
    for (const field of ['speaker', 'translation']) {
      const v = optionalText(s[field], field === 'speaker' ? 128 : MAX_TEXT);
      if (v != null) result[field] = v;
    }
    if (s.words != null) {
      if (!Array.isArray(s.words) || s.words.length > 10000) throw new Error('Too many transcript words');
      let lastWord = -1;
      result.words = s.words.map(w => {
        const a = time(w.start ?? (w.startMs == null ? undefined : w.startMs / 1000));
        const b = time(w.end ?? (w.endMs == null ? undefined : w.endMs / 1000));
        if (b < a || a < lastWord) throw new Error('Invalid word timestamp order');
        lastWord = a;
        return {start:a,end:b,text:optionalText(w.text) ?? ''};
      });
    }
    return result;
  });
  const result = {language:optionalText(input.language,64) ?? 'auto',provider:optionalText(input.provider,128) ?? 'import',segments};
  for (const field of ['targetLanguage','translationProvider','model','translationModel','title','id']) {
    const value = optionalText(input[field],field === 'title' ? 1024 : 128);
    if (value != null) result[field] = value;
  }
  return result;
}
const subtitleTime = raw => {
  const parts = raw.replace(',', '.').split(':');
  if (parts.length < 2 || parts.length > 3 || !parts.every(p => /^\d+(?:\.\d+)?$/.test(p))) throw new Error('Invalid subtitle timestamp');
  const nums = parts.map(Number);
  if (nums.at(-1) >= 60 || (parts.length === 3 && nums[1] >= 60)) throw new Error('Invalid subtitle timestamp');
  return nums.reduce((acc,n) => acc * 60 + n,0);
};
/** Groups timed words into readable lines: break on speaker change, sentence end before a pause, long pauses or length. */
export function wordsToSegments(words, offset = 0) {
  const segments = [];
  let current = null;
  for (const word of words || []) {
    const text = String(word.text ?? word.word ?? '').trim();
    if (!text || !Number.isFinite(word.start) || !Number.isFinite(word.end) || word.end < word.start) continue;
    const speaker = word.speaker === undefined || word.speaker === null ? undefined : String(word.speaker).replace(/^spk:/, '');
    const start = word.start + offset, end = word.end + offset, gap = current ? start - current.end : 0;
    if (current && (speaker !== current.speaker || gap > 1.2 || (/[.!?…。！？]["»”']?$/.test(current.text) && (gap > 0.25 || current.words.length >= 3)) || current.end - current.start > 20 || current.words.length >= 45)) { segments.push(current); current = null; }
    const timedWord = {start, end, text};
    if (!current) current = {...timedWord, words: [timedWord], ...(speaker !== undefined ? {speaker} : {})};
    else { current.text += ' ' + text; current.end = Math.max(current.end, end); current.words.push(timedWord); }
  }
  if (current) segments.push(current);
  return segments;
}
/**
 * Some publisher transcripts (Podcasting 2.0 JSON) carry one word or fragment per segment: reading and
 * translating those line by line is useless, so they are regrouped into sentences that keep word timings.
 */
export function regroupFragments(doc) {
  const segments = doc.segments;
  if (segments.length < 8 || segments.some(s => s.translation || s.words)) return doc;
  const words = segments.reduce((n, s) => n + (s.text.trim() ? s.text.trim().split(/\s+/).length : 0), 0);
  if (words / segments.length >= 2.5) return doc;
  return {...doc, segments: wordsToSegments(segments.map(s => ({start: s.start, end: s.end, text: s.text, speaker: s.speaker})))};
}
/**
 * Finds a phrase in the spoken text or translation of every transcript. Returns at most `limit` lines,
 * newest episodes first, each with the position of the match inside its text for emphasis.
 */
export function searchTranscripts(episodes, query, limit = 30) {
  const q = String(query || '').trim().toLocaleLowerCase(), hits = [];
  if (q.length < 3) return hits;
  for (const e of episodes) {
    if (!e.doc?.segments) continue;
    for (const [line, s] of e.doc.segments.entries()) {
      let side = 'text', at = s.text.toLocaleLowerCase().indexOf(q);
      if (at < 0 && s.translation) { side = 'translation'; at = s.translation.toLocaleLowerCase().indexOf(q); }
      if (at < 0) continue;
      hits.push({id: e.id, line, title: e.title, start: s.start, text: s.text, translation: s.translation || '', side, at, length: q.length});
      if (hits.length >= limit) return hits;
    }
  }
  return hits;
}
export function parseTranscript(text, filename = '') {
  if (typeof text !== 'string' || text.length > 50 * 1024 * 1024) throw new Error('Transcript exceeds 50 MB text limit');
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n?/g,'\n').trim();
  if (/\.json$/i.test(filename) || clean.startsWith('{')) return regroupFragments(normalizeDocument(JSON.parse(clean)));
  const isVtt = clean.startsWith('WEBVTT');
  const blocks = clean.split(/\n\s*\n/);
  const segments = [];
  for (const block of blocks) {
    if (/^(WEBVTT|NOTE(?:\s|$)|STYLE(?:\s|$)|REGION(?:\s|$))/.test(block)) continue;
    const lines = block.split('\n');
    const index = lines.findIndex(line=>line.includes('-->'));
    if (index < 0) throw new Error('Expected SRT or WebVTT timed cues');
    const match = lines[index].match(/^\s*(\d[\d:.,]*)\s+-->\s+(\d[\d:.,]*)(?:\s+.*)?$/);
    if (!match) throw new Error('Invalid subtitle cue');
    let body = lines.slice(index + 1).join('\n');
    let speaker;
    if (isVtt) {
      const voice = body.match(/^<v(?:\.[^ >]+)?\s+([^>]+)>/);
      if (voice) speaker = voice[1];
      body = body.replace(/<[^>]*>/g,'').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&nbsp;/g,' ').replace(/&amp;/g,'&');
    }
    segments.push({start:subtitleTime(match[1]),end:subtitleTime(match[2]),text:body,...(speaker ? {speaker} : {})});
  }
  if (!segments.length) throw new Error('No timed transcript segments found');
  return regroupFragments(normalizeDocument({language:'auto',provider:'import',segments}));
}
const stamp = (seconds, separator) => {
  const ms = Math.round(seconds * 1000);
  const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60;
  return [h,m,s].map(n=>String(n).padStart(2,'0')).join(':') + separator + String(ms % 1000).padStart(3,'0');
};
export function exportTranscript(input, format = 'json') {
  const doc = normalizeDocument(input);
  if (format === 'json') return JSON.stringify(doc,null,2);
  if (format === 'text' || format === 'txt') return doc.segments.map(s=>`[${stamp(s.start,'.')}] ${s.speaker ? s.speaker+': ' : ''}${s.text}${s.translation ? '\n'+s.translation : ''}`).join('\n\n');
  if (!['srt','vtt'].includes(format)) throw new Error('Unsupported export format');
  const cues = doc.segments.map((s,i)=>`${i+1}\n${stamp(s.start,format === 'srt' ? ',' : '.')} --> ${stamp(s.end,format === 'srt' ? ',' : '.')}\n${s.speaker ? s.speaker+': ' : ''}${s.text.replace(/\n\s*\n/g,'\n')}${s.translation ? '\n'+s.translation.replace(/\n\s*\n/g,'\n') : ''}`).join('\n\n');
  return (format === 'vtt' ? 'WEBVTT\n\n' : '') + cues + '\n';
}
// Transcript arrays are replaced on edits. Prefix maxima let us skip expired
// cues even when multiple speakers overlap or the playhead moves backwards.
const endIndexes = new WeakMap();
export function activeSegments(doc, position) {
  if (!Number.isFinite(position) || position < 0) return [];
  const {segments} = doc;
  let ends = endIndexes.get(segments);
  if (!ends || ends.length !== segments.length) {
    ends = new Float64Array(segments.length);
    let max = 0;
    for (let i = 0; i < segments.length; i++) ends[i] = max = Math.max(max, segments[i].end);
    endIndexes.set(segments, ends);
  }
  let lo = 0, hi = ends.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ends[mid] <= position) lo = mid + 1;
    else hi = mid;
  }
  const active = [];
  for (let i = lo; i < segments.length; i++) {
    const s = doc.segments[i];
    if (s.start > position) break;
    if (position < s.end) active.push(i);
  }
  return active;
}
const segmenters = new Map();
export function tokenize(text, language = 'auto') {
  let locale;
  try { locale = language === 'auto' ? undefined : Intl.getCanonicalLocales(language)[0]; } catch { locale = undefined; }
  let segmenter = segmenters.get(locale);
  if (!segmenter) {
    segmenter = new Intl.Segmenter(locale, {granularity: 'word'});
    if (segmenters.size >= 8) segmenters.clear();
    segmenters.set(locale, segmenter);
  }
  return [...segmenter.segment(text)].map(s=>({text:s.segment,isWord:s.isWordLike,index:s.index}));
}
