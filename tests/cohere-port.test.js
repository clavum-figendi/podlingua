import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {logMel} from '../src/vendor/earshot/features.js';
import {Tokenizer} from '../src/vendor/earshot/tokenizer.js';
import {CtcTokenizer, alignmentTargets, timeWords, ctcFrames} from '../src/vendor/earshot/align.js';

// Golden data produced by the reference Python implementation (transformers), shipped with earshot.
const at = path => new URL(path, import.meta.url);
const f32 = path => { const b = readFileSync(at(path)); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); };
const json = path => JSON.parse(readFileSync(at(path), 'utf8'));

test('Cohere Transcribe log-mel features match the reference extractor', () => {
  const reference = f32('./fixtures/earshot/features.f32');
  const {data, frames} = logMel(f32('./fixtures/earshot/audio.f32'), f32('../src/vendor/earshot/assets/mel_filters.bin'));
  assert.equal(data.length, reference.length);
  assert.equal(frames * 128, data.length);
  let worst = 0; for (let i = 0; i < reference.length; i++) worst = Math.max(worst, Math.abs(data[i] - reference[i]));
  assert.ok(worst <= 1e-3, `max abs error ${worst}`);
});

test('Cohere Transcribe word timestamps match the reference aligner (spaced, CJK, Arabic, Korean, Vietnamese)', () => {
  const tokenizer = new Tokenizer(json('../src/vendor/earshot/assets/tokenizer.json')), ctc = new CtcTokenizer(json('../src/vendor/earshot/assets/ctc_tokenizer.json'));
  const cases = json('./fixtures/earshot/align.json');
  assert.equal(cases.length, 5);
  for (const c of cases) {
    const targets = alignmentTargets(c.text, c.tokens, c.language, tokenizer, ctc, {groupBytes: false});
    assert.deepEqual(targets.words.map(w => [w.text, w.labels]), c.words, c.id);
    assert.equal(c.ctc_shape[0], ctcFrames(c.frames));
    const {words} = timeWords(targets, Float32Array.from(c.ctc), c.ctc_shape[0], Float32Array.from(c.boundary), c.frames);
    assert.equal(words.length, c.expected.length, c.id);
    words.forEach((w, i) => {
      const [text, start, end] = c.expected[i];
      assert.equal(w.text, text);
      assert.ok(Math.abs(w.start - start) < 0.011 && Math.abs(w.end - end) < 0.011, `${c.id} word ${i}`);
    });
  }
});
