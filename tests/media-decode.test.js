import test from 'node:test';
import assert from 'node:assert/strict';
import {MonoResampler, decodeStream} from '../src/media-decode.js';

test('streaming resampler matches one-shot linear resampling whatever the block sizes', () => {
  const rate = 44100, input = Float32Array.from({length: rate * 2}, (_, i) => Math.sin(i / 37) + 0.25 * Math.sin(i / 5));
  const whole = new MonoResampler(rate).push(input);
  assert.ok(Math.abs(whole.length - 32000) <= 1);
  const pieces = [], resampler = new MonoResampler(rate);
  for (let at = 0, n = 1; at < input.length; at += n, n = (n * 7 + 13) % 2311 + 1) pieces.push(resampler.push(input.subarray(at, Math.min(input.length, at + n))));
  const joined = Float32Array.from(pieces.flatMap(p => [...p]));
  assert.equal(joined.length, whole.length);
  let worst = 0; for (let i = 0; i < whole.length; i++) worst = Math.max(worst, Math.abs(joined[i] - whole[i]));
  assert.ok(worst < 1e-4, `max difference ${worst}`);
  assert.deepEqual([...new MonoResampler(16000).push(Float32Array.of(1, 2, 3))], [1, 2, 3]);
  assert.throws(() => new MonoResampler(100));
});

const fakeLibrary = (samples, {codecOk = true, track = true, duration = 10} = {}) => {
  const state = {disposed: false, closed: 0};
  return {state, ALL_FORMATS: [], BlobSource: class {}, Input: class {
    async getPrimaryAudioTrack() { return track ? {codec: 'opus', canDecode: async () => codecOk, computeDuration: async () => duration} : null; }
    dispose() { state.disposed = true; }
  }, AudioSampleSink: class { async* samples() { for (const s of samples) yield {...s, numberOfFrames: s.data[0].length, numberOfChannels: s.data.length, duration: s.data[0].length / s.sampleRate, copyTo(target, {planeIndex}) { target.set(s.data[planeIndex]); }, close() { state.closed++; }}; } }};
};
const collect = async (library, options) => { const out = []; for await (const piece of decodeStream(new Blob(['x']), new AbortController().signal, {library, ...options})) out.push(piece); return out; };

test('streaming decode: stereo downmix, priming trim, late start padding, bounded pieces and cleanup', async () => {
  const block = (value, frames = 16000) => [new Float32Array(frames).fill(value), new Float32Array(frames).fill(value * 3)];
  const library = fakeLibrary([
    {timestamp: -1.5, sampleRate: 16000, data: block(9)},          // entirely before zero: dropped
    {timestamp: -0.5, sampleRate: 16000, data: block(1)},          // first half trimmed
    {timestamp: 0.5, sampleRate: 16000, data: block(2)},
    {timestamp: 1.5, sampleRate: 16000, data: block(3)},
  ]);
  const pieces = await collect(library, {pieceSeconds: 1});
  assert.deepEqual(pieces.map(p => [p.pcm.length, p.last]), [[16000, false], [16000, false], [8000, true]]);
  assert.equal(pieces[0].pcm[0], 2, 'mean of the two channels after trimming the priming half');
  assert.equal(pieces[0].pcm[8000], 4);
  assert.equal(pieces[2].pcm[7999], 6);
  assert.equal(library.state.closed, 4);
  assert.equal(library.state.disposed, true);
  const late = await collect(fakeLibrary([{timestamp: 2, sampleRate: 16000, data: [new Float32Array(16000).fill(1)]}]), {pieceSeconds: 10});
  assert.equal(late[0].pcm.length, 48000);
  assert.deepEqual([late[0].pcm[31999], late[0].pcm[32000]], [0, 1]);
  const exact = await collect(fakeLibrary([{timestamp: 0, sampleRate: 16000, data: [new Float32Array(32000)]}]), {pieceSeconds: 1});
  assert.deepEqual(exact.map(p => p.last), [false, true]);
});

test('streaming decode reports unusable files plainly', async () => {
  await assert.rejects(collect(fakeLibrary([], {track: false})), e => e.code === 'MEDIA_NO_AUDIO');
  await assert.rejects(collect(fakeLibrary([], {codecOk: false})), e => e.code === 'MEDIA_CODEC_UNSUPPORTED' && /OPUS/.test(e.message));
  await assert.rejects(collect(fakeLibrary([], {duration: 5 * 3600})), e => e.code === 'MEDIA_TOO_LONG');
  await assert.rejects(collect(fakeLibrary([])), e => e.code === 'MEDIA_EMPTY');
});
