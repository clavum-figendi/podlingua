// Opt-in live download of GAG584 (~80 MB). No transcription, translation or paid requests.
// Run against Pages. --replay-502 reproduces the cf-3 error, leaving publisher audio live.
import {chromium} from '@playwright/test';
import assert from 'node:assert/strict';

const browser = await chromium.launch({executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined});
const replay = process.argv.includes('--replay-502');
const feed = 'https://geschichten-aus-der-geschichte.podigee.io/feed/mp3';
const endpoint = 'https://podlingua-audio.clavum-figendi.workers.dev/fetch';
try {
  const page = await browser.newPage({viewport:{width:390,height:844}});
  page.setDefaultTimeout(90000);
  const statuses = [];
  let direct = false;
  page.on('response', response => {
    if (response.url() === endpoint && response.request().method() === 'POST') statuses.push(response.status());
    if (new URL(response.url()).hostname === 'adswizz.podigee-cdn.net' && response.status() === 200) direct = true;
  });
  if (replay) await page.route(endpoint, route => route.fulfill({
    status:502, headers:{'Access-Control-Allow-Origin':'*'}, json:{error:'audio_unavailable_url'},
  }));
  await page.goto((process.env.SMOKE_URL || 'https://clavum-figendi.github.io/podlingua/') + '#/discover');
  await page.fill('#discover-q', feed);
  await page.keyboard.press('Enter');
  const enable = page.locator('[data-act="relay-enable"]');
  const episode = page.locator('.ep-main', {hasText:'GAG584: Wunderbücher'}).first();
  await enable.or(episode).first().waitFor();
  if (await enable.isVisible()) await enable.click();
  await episode.click();
  await page.locator('#sheet [data-act="sheet-download"]').click();
  const manual = page.locator('#sheet [data-act="relay-start"]');
  const saved = page.locator('#sheet [data-act="sheet-undownload"]');
  await manual.or(saved).first().waitFor({timeout:260000});
  if (await manual.isVisible()) {
    await manual.click();
    await page.locator('#sheet [data-act="flow-start"]').waitFor({timeout:260000});
  }
  assert.ok(statuses.length, 'Expected a relay request');
  if (replay) assert.ok(statuses.includes(502) && direct, 'Expected recovery via Podigee');
  await page.reload();
  await page.goto(new URL('#/library/saved', page.url()).href);
  const row = page.locator('.ep-main', {hasText:'GAG584: Wunderbücher'}).first();
  await row.waitFor();
  await page.locator('.ep', {hasText:'GAG584: Wunderbücher'}).first().locator('.ep-play').click();
  await page.waitForFunction(() => {
    const media = document.querySelector('#media');
    return media.currentSrc.startsWith('blob:') && media.currentTime > 0 && media.duration > 3600;
  });
  console.log({episode:'GAG584', replay, statuses, direct, duration:await page.locator('#media').evaluate(el => el.duration)});
} finally {
  await browser.close();
}
