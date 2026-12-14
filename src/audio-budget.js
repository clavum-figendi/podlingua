// Keep the per-episode estimate and the runtime check in the same units.
// Mono PCM16 at 16 kHz, with a WAV header for each chunk and quiet cuts.
const MiB = 1024 * 1024;
export function wavBytes(seconds, chunkSeconds = 600, firstMinute = false) {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  const chunks = Math.ceil(seconds / Math.max(1, chunkSeconds - 5)) + Number(firstMinute);
  return Math.ceil(seconds * 32000) + 44 * chunks;
}
export function episodeBudget({duration, audio}, provider, limit, requiredMB = 0) {
  const chunked = ['groq','openai','together','custom','puter'].includes(provider);
  const wav = chunked ? wavBytes(Number(duration), provider === 'puter' ? 300 : 600, true) : 0;
  const estimate = Math.max(requiredMB, Math.ceil(Math.max(audio?.size || 0, wav) / MiB));
  // Round up with room for feed duration discrepancies. Only an explicit
  // opt-in grants this amount, and only for this episode.
  const suggested = Math.min(2000, Math.ceil(estimate * 1.05 / 5) * 5);
  return {estimate, suggested, over: estimate > limit, decoded: wav > (audio?.size || 0)};
}
export function checkAudioBudget(bytes, limit, sent = false) {
  if (bytes <= limit) return;
  const requiredMB = Math.ceil(bytes / MiB);
  throw Object.assign(new Error(`Audio needs at least ${requiredMB} MiB. Limit is ${Math.floor(limit/MiB)} MiB. Adjust this episode’s limit in transcription settings. ${sent ? 'Earlier chunks may have been sent.' : 'No audio sent.'}`),
    {code:'AUDIO_BUDGET', requiredMB});
}
