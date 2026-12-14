import {previewDocument, startLiveTranslation} from './live.js';
import {transcribe, translate} from '../engines.js';
import {normalizeDocument} from '../core.js';
import {getEpisode, saveEpisode} from '../storage.js';
import {download, publisherTranscript} from './library.js';
import {put} from './store.js';
import {prefs, getKey} from './prefs.js';
import {loadJobs, saveJobs} from './job-store.js';
import {ensurePersistent} from './durability.js';

/** Sequential background work: download → transcript → translation, one step at a time. */
export const jobs = [];
const listeners = new Set();
export const onJobs = fn => (listeners.add(fn), () => listeners.delete(fn));
let saveTimer = 0;
// Throttled: checkpoints change after every batch, but a write every couple of seconds is enough to survive a reload.
const persist = () => { if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = 0; saveJobs(jobs); }, 1500); };
const emit = () => { persist(); for (const fn of listeners) fn(jobs); };
/** Restores the previous session's activity (interrupted work as resumable errors). */
export async function restoreJobs() {
  const restored = await loadJobs();
  if (!restored.length) return;
  const known = new Set(jobs.map(j => j.id));
  jobs.unshift(...restored.filter(j => !known.has(j.id)));
  emit();
}
let running = null, blockedHandler = () => {};
export const setBlockedHandler = fn => { blockedHandler = fn; };

const LABELS = {download: 'Getting audio', publisher: 'Fetching transcript', asr: 'Transcribing', translate: 'Translating'};
export const jobLabel = job => LABELS[job.kind];
export const activeJob = episodeId => jobs.find(j => j.episodeId === episodeId && (j.status === 'running' || j.status === 'queued'));
/** Work a failed or cancelled step already finished and kept in this tab (lines translated or transcribed). */
export const resumable = job => job.status !== 'done' ? (job.resume?.translations?.length || job.resume?.segments?.length || 0) : 0;
export const failedJob = episodeId => jobs.findLast(j => j.episodeId === episodeId && (j.status === 'error' || (j.status === 'cancelled' && resumable(j))));
export const busy = () => jobs.some(j => j.status === 'running' || j.status === 'queued');

/** steps: [{kind, config}] executed in order; a failure cancels the rest of the chain. */
export function enqueue(episodeId, title, steps) {
  const chain = crypto.randomUUID();
  for (const step of steps) jobs.push({id: crypto.randomUUID(), chain, episodeId, title, kind: step.kind, config: step.config, resume: step.resume, status: 'queued', progress: null, message: ''});
  while (jobs.length > 60) { const i = jobs.findIndex(j => !['running', 'queued'].includes(j.status)); if (i < 0) break; jobs.splice(i, 1); }
  emit();
  pump();
}

export function cancel(episodeId) {
  for (const job of jobs) if ((!episodeId || job.episodeId === episodeId) && job.status === 'queued') job.status = 'cancelled';
  if (running && (!episodeId || running.job.episodeId === episodeId)) running.controller.abort();
  emit();
}

export function retry(jobId, approvedLimit) {
  const failed = jobs.find(j => j.id === jobId);
  if (!failed || !['error','cancelled'].includes(failed.status) || activeJob(failed.episodeId)) return;
  const rest = jobs.filter(j => j.chain === failed.chain && (j === failed || (j.status === 'cancelled' && jobs.indexOf(j) > jobs.indexOf(failed))));
  enqueue(failed.episodeId, failed.title, rest.map(({kind, config, resume}) => {
    if(!['asr','translate'].includes(kind))return {kind,config,resume};
    const scope=kind==='asr'?'asr':'translation',current=prefs[scope];
    // Retain the originally approved destination/model/languages, but allow a
    // corrected session key for that exact scope and same-model budget tuning.
    const budgets=current.provider===config.provider && current.endpoint===config.endpoint && current.model===config.model ? Object.fromEntries(['maxOutputTokens','batchCharacters','requestIntervalMs'].filter(k=>current[k]!==undefined).map(k=>[k,current[k]])) : {};
    if (kind === 'asr' && failed.code === 'AUDIO_BUDGET' && Number.isInteger(approvedLimit) &&
        approvedLimit >= failed.requiredMB && approvedLimit <= 2000) budgets.maxUploadMB = approvedLimit;
    return {kind,resume,config:{...config,...budgets,key:getKey(scope,config)}};
  }));
}
export const dismiss = jobId => { const i = jobs.findIndex(j => j.id === jobId); if (i >= 0 && !['running', 'queued'].includes(jobs[i].status)) jobs.splice(i, 1); emit(); };

function describe(p) {
  if (!p) return {};
  const pct = Number.isFinite(p.progress) ? Math.round(p.progress) : null;
  if (['initiate', 'download', 'progress', 'done'].includes(p.status) && p.file) return {message: 'Loading model', progress: pct};
  if (p.status === 'idle' || p.status === 'ready') return {};
  return {message: p.status ? String(p.status).replace(/^\w/, c => c.toUpperCase()) : '', progress: pct};
}

async function execute(job, signal) {
  const update = p => {
    const change = describe(p);
    if (Object.keys(change).some(key => job[key] !== change[key])) { Object.assign(job, change); emit(); }
  };
  if (job.kind === 'download') {
    await download(job.episodeId, {signal, retry: job.config?.retry, onProgress: p => { update({status: p.status || `${(p.loaded / 1048576).toFixed(1)} MB`, progress:p.progress}); }});
    return;
  }
  if (job.kind === 'publisher') { await publisherTranscript(job.episodeId); return; }
  const episode = await getEpisode(job.episodeId);
  if (!episode) throw new Error('This episode was deleted.');
  const before = JSON.stringify(episode.doc ?? null);
  let doc;
  if (job.kind === 'asr') {
    if (!episode.audio) throw new Error('Get the audio before transcribing.');
    const next = jobs.find(j => j.chain === job.chain && j.kind === 'translate' && j.status === 'queued');
    let partial = [], target;
    function show(source, translations, language) {
      partial = translations;
      target = language;
      job.preview = previewDocument(job, source, partial, target, 'local');
      emit();
    }
    const live = startLiveTranslation(next?.config, show);
    try {
      doc = await transcribe(episode.audio, job.config, {signal, onProgress: update, resume: job.resume, onCheckpoint(checkpoint) {
        job.resume = checkpoint;
        if (!checkpoint.segments.length || signal.aborted) return;
        const source = {language: checkpoint.language || 'unknown', provider: job.config.provider, segments: checkpoint.segments};
        show(source, partial, target);
        live?.push(source);
      }});
    } finally {
      const prefix = live?.stop();
      if (prefix && !signal.aborted && doc) next.early = prefix;
    }
  } else {
    if (!episode.doc) throw new Error('Create a transcript first.');
    const {target, provider} = job.config;
    doc = await translate(episode.doc, job.config, {signal, onProgress: update, resume: job.resume, early: job.early, onCheckpoint(checkpoint) {
      job.resume = checkpoint;
      job.preview = previewDocument(job, episode.doc, checkpoint.translations, target, provider);
      emit();
    }});
  }
  signal.throwIfAborted();
  const latest = await getEpisode(job.episodeId);
  if (!latest || JSON.stringify(latest.doc ?? null) !== before) throw new Error('The transcript changed while processing. Result not saved.');
  put(await saveEpisode({...latest, doc: normalizeDocument(doc)}));
}

async function pump() {
  if (running) return;
  const job = jobs.find(j => j.status === 'queued');
  if (!job) return;
  const controller = new AbortController();
  running = {job, controller};
  job.status = 'running'; job.message = ''; job.progress = null;
  emit();
  try {
    await execute(job, controller.signal);
    job.status = 'done';
    delete job.resume;
    if (job.kind === 'asr' || job.kind === 'translate') ensurePersistent();
  } catch (error) {
    job.status = controller.signal.aborted ? 'cancelled' : 'error';
    job.error = controller.signal.aborted ? 'Cancelled. Work already accepted by an online service may still be billed.' : error.message;
    job.code = error.code;
    if (error.code === 'AUDIO_BUDGET') job.requiredMB = error.requiredMB;
    for (const j of jobs) if (j.chain === job.chain && j.status === 'queued') j.status = 'cancelled';
    if (error.code === 'MEDIA_NETWORK_BLOCKED') blockedHandler(job.episodeId);
  } finally {
    delete job.preview;
    delete job.early;
    running = null;
    emit();
    pump();
  }
}
