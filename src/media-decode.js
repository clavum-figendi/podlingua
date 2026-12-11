// Streaming audio decode for long or unusual files: demux with Mediabunny, decode with the browser's
// WebCodecs AudioDecoder, and hand back 16 kHz mono speech in bounded pieces. Covers M4A/MP4/MOV (AAC,
// ALAC), Ogg and WebM/Matroska (Opus, Vorbis), FLAC, WAV, ADTS AAC, MP3 and the audio track of videos,
// as far as the browser has a decoder for the codec. Memory stays flat whatever the file length.
export const PIECE_SECONDS = 300, MAX_STREAM_SECONDS = 4 * 3600;
const RATE = 16000;

/** Linear-interpolating resampler to 16 kHz that carries its position across pushes (no clicks at block edges). */
export class MonoResampler {
  constructor(sampleRate) {
    if (!Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 192000) throw new Error('Unsupported audio sample rate.');
    this.step = sampleRate / RATE; this.position = 0; this.previous = 0; this.started = false;
  }
  /** @param {Float32Array} input mono samples at the source rate @returns {Float32Array} samples at 16 kHz */
  push(input) {
    const n = input.length;
    if (!n) return new Float32Array(0);
    if (!this.started) { this.previous = input[0]; this.started = true; }
    const out = new Float32Array(Math.max(0, Math.ceil((n - 1 - this.position) / this.step) + 1));
    let count = 0, p = this.position;
    // p is the read position inside this block; index -1 is the last sample of the previous block.
    for (; p <= n - 1; p += this.step) {
      const a = Math.floor(p), fraction = p - a, left = a < 0 ? this.previous : input[a], right = a + 1 < n ? input[a + 1] : input[n - 1];
      out[count++] = left + (right - left) * fraction;
    }
    this.position = p - n; this.previous = input[n - 1];
    return count === out.length ? out : out.subarray(0, count);
  }
}

/** Averages the channels of one decoded sample into `scratch` (grown as needed); returns the mono view. */
function downmix(sample, state) {
  const frames = sample.numberOfFrames, channels = sample.numberOfChannels;
  if (state.mono.length < frames) { state.mono = new Float32Array(frames); state.plane = new Float32Array(frames); }
  const mono = state.mono.subarray(0, frames), plane = state.plane.subarray(0, frames);
  sample.copyTo(mono, {planeIndex: 0, format: 'f32-planar'});
  for (let ch = 1; ch < channels; ch++) {
    sample.copyTo(plane, {planeIndex: ch, format: 'f32-planar'});
    for (let i = 0; i < frames; i++) mono[i] += plane[i];
  }
  if (channels > 1) { const scale = 1 / channels; for (let i = 0; i < frames; i++) mono[i] *= scale; }
  return mono;
}

export const streamingDecodeSupported = () => typeof globalThis.AudioDecoder === 'function';
const fail = (message, code) => Object.assign(new Error(message), {code});

/**
 * Yields {pcm, last, duration}: consecutive pieces of at most `pieceSeconds` of 16 kHz mono audio.
 * `library` is injectable for tests; by default Mediabunny is loaded on first use.
 */
export async function* decodeStream(file, signal, {pieceSeconds = PIECE_SECONDS, library} = {}) {
  const {Input, BlobSource, ALL_FORMATS, AudioSampleSink} = library ?? await import('mediabunny');
  const input = new Input({source: new BlobSource(file), formats: ALL_FORMATS});
  try {
    let track;
    try { track = await input.getPrimaryAudioTrack(); }
    catch { throw fail('This file is not a recognised audio or video format.', 'MEDIA_UNRECOGNISED'); }
    if (!track) throw fail('This file has no audio track.', 'MEDIA_NO_AUDIO');
    if (!await track.canDecode()) throw fail(`This browser cannot decode ${String(track.codec || 'this audio codec').toUpperCase()} audio. Try another browser, or convert the file to MP3 or M4A.`, 'MEDIA_CODEC_UNSUPPORTED');
    const duration = await track.computeDuration();
    if (duration > MAX_STREAM_SECONDS) throw fail('Episodes longer than four hours are not supported for browser transcription.', 'MEDIA_TOO_LONG');
    const size = pieceSeconds * RATE, state = {mono: new Float32Array(0), plane: new Float32Array(0)};
    let piece = new Float32Array(size), filled = 0, ready = null, resampler = null, rate = 0, first = true;
    const append = function* (data) {
      for (let offset = 0; offset < data.length;) {
        const take = Math.min(size - filled, data.length - offset);
        piece.set(data.subarray(offset, offset + take), filled); filled += take; offset += take;
        if (filled === size) { if (ready) yield ready; ready = {pcm: piece, last: false, duration}; piece = new Float32Array(size); filled = 0; }
      }
    };
    for await (const sample of new AudioSampleSink(track).samples()) {
      let produced;
      try {
        signal?.throwIfAborted();
        if (sample.timestamp + sample.duration <= 0) continue; // Encoder priming: never presented.
        if (sample.sampleRate !== rate) { rate = sample.sampleRate; resampler = new MonoResampler(rate); }
        let mono = downmix(sample, state);
        if (sample.timestamp < 0) mono = mono.subarray(Math.min(mono.length, Math.round(-sample.timestamp * rate)));
        // Audio that starts late (common in videos) keeps its place on the timeline, so lines stay in sync with playback.
        if (first && sample.timestamp > 0.02) yield* append(new Float32Array(Math.round(Math.min(sample.timestamp, 600) * RATE)));
        first = false;
        produced = resampler.push(mono);
      } finally { sample.close(); }
      yield* append(produced);
    }
    if (ready && !filled) { yield {...ready, last: true}; return; }
    if (ready) yield ready;
    if (!filled && !ready) throw fail('No audio samples were decoded.', 'MEDIA_EMPTY');
    yield {pcm: piece.slice(0, filled), last: true, duration};
  } finally { input.dispose(); }
}
