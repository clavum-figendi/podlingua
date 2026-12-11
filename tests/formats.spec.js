import {test, expect} from '@playwright/test';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtempSync, existsSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mockNetwork} from './fixtures.js';

// 21.5-minute recordings: a 220 Hz tone that is silent for the last second of every 7 s, so cut points are visible.
const SECONDS = 1290;
const FORMATS = [
  ['long.m4a', 'audio/mp4', ['-ac', '2', '-c:a', 'aac', '-b:a', '24k']],
  ['long.ogg', 'audio/ogg', ['-ac', '1', '-c:a', 'libopus', '-b:a', '12k']],
  ['long.flac', 'audio/flac', ['-ac', '1', '-ar', '22050', '-sample_fmt', 's16', '-c:a', 'flac']],
  ['long.webm', 'audio/webm', ['-ac', '2', '-c:a', 'libvorbis', '-q:a', '0']],
  ['long.mp4', 'video/mp4', ['-f', 'lavfi', '-i', `color=c=blue:s=64x64:r=1:d=${SECONDS}`, '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-b:a', '24k', '-ac', '2']],
];
const haveFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
let dir;
function fixture(name, options) {
  dir ??= mkdtempSync(join(tmpdir(), 'podlingua-formats-'));
  const path = join(dir, name);
  if (!existsSync(path)) execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `aevalsrc=0.4*sin(2*PI*220*t)*lt(mod(t\\,7)\\,6):s=44100:d=${SECONDS}`, ...options, path]);
  return readFileSync(path);
}

test.describe('long episodes in formats other than MP3', () => {
  test.skip(!haveFfmpeg, 'ffmpeg is needed to generate the audio fixtures');
  test.describe.configure({timeout: 180000});
  for (const [name, mimeType, options] of FORMATS) test(`${name}: decoded piece by piece and sent as continuous ten-minute chunks`, async ({page}) => {
    await mockNetwork(page.context());
    const uploads = [];
    await page.route('https://api.groq.com/openai/v1/audio/transcriptions', async route => {
      const body = route.request().postDataBuffer(), at = body.indexOf('RIFF');
      // 16-bit mono 16 kHz WAV: data bytes sit after the 44-byte header.
      const bytes = body.readUInt32LE(at + 40), pcm = body.subarray(at + 44, at + 44 + bytes);
      let peak = 0; for (let i = 0; i < 16000 * 2; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
      uploads.push({seconds: bytes / 32000, rate: body.readUInt32LE(at + 24), channels: body.readUInt16LE(at + 22), peak});
      await route.fulfill({headers: {'Access-Control-Allow-Origin': '*'}, json: {language: 'french', segments: [{start: 1, end: 2, text: `Morceau ${uploads.length}`}]}});
    });
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto('/podlingua/#/library/files');
    const chooser = page.waitForEvent('filechooser');
    await page.locator('.empty [data-act="import-audio"]').click();
    await (await chooser).setFiles({name, mimeType, buffer: fixture(name, options)});
    await page.locator('.ep-main').first().click();
    await page.locator('#sheet [data-act="process"][data-kind="asr"]').click();
    if (await page.locator('[data-act="flow-translate"]').getAttribute('aria-pressed') === 'true') await page.locator('[data-act="flow-translate"]').click();
    await page.locator('input[data-change="flow-engine"][data-kind="asr"][value="online"]').check({force: true});
    await page.locator('select[data-change="flow-provider"][data-kind="asr"]').selectOption('groq');
    await page.locator('[data-input="flow-key"][data-kind="asr"]').fill('fixture-key');
    await page.locator('[data-act="flow-start"]').click();
    await expect(page.locator('#sheet .step-done')).toHaveCount(1, {timeout: 150000});
    expect(errors).toEqual([]);
    expect(uploads.length).toBe(3);
    expect(uploads.every(u => u.rate === 16000 && u.channels === 1 && u.seconds <= 600.001 && u.peak > 8000)).toBe(true);
    const total = uploads.reduce((sum, u) => sum + u.seconds, 0);
    expect(Math.abs(total - SECONDS)).toBeLessThan(0.6);
    // Cuts fall inside (or at the edge of) the silent second that ends every seven-second cycle, never mid-tone.
    for (const cut of [uploads[0].seconds, uploads[0].seconds + uploads[1].seconds]) expect((cut + 1.05) % 7).toBeLessThan(1.1);
    await page.locator('#sheet [data-act="sheet-read"]').click();
    await expect(page.locator('#transcript .seg')).toHaveCount(3);
    const starts = await page.locator('#transcript .seg .ts').allTextContents();
    expect(starts[0]).toBe('0:01');
    expect(starts[2]).toMatch(/^1[5-9]:\d\d$/);
  });
});
