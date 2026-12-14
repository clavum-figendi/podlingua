import {test, expect} from '@playwright/test';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {mockNetwork, FEED, openTranslatedEpisode} from './fixtures.js';

const axe = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
async function violations(page) {
  await page.addScriptTag({content: axe});
  return page.evaluate(async () => (await window.axe.run(document, {resultTypes: ['violations']})).violations
    .filter(v => ['critical', 'serious'].includes(v.impact)).map(v => `${v.impact} ${v.id}: ${v.nodes.slice(0, 3).map(n => n.target.join(' ')).join(' | ')}`));
}

for (const scheme of ['light', 'dark']) test(`no serious accessibility violations on the main screens (${scheme})`, async ({page}) => {
  await page.emulateMedia({colorScheme: scheme});
  await mockNetwork(page.context());
  const found = {};
  for (const route of ['home', 'discover', 'library', 'words', 'settings']) { await page.goto(`/podlingua/#/${route}`); await page.waitForTimeout(400); found[route] = await violations(page); }
  await page.goto('/podlingua/#/discover');
  await page.fill('#discover-q', FEED); await page.keyboard.press('Enter');
  // Let the sheet's entrance animation finish: mid-fade colours are not what readers see.
  const settled = () => page.waitForFunction(() => document.getAnimations().every(a => a.playState !== 'running'));
  await page.locator('.ep-main').first().click(); await settled();
  found.episode = await violations(page);
  await page.locator('#sheet [data-act="process"][data-kind="asr"]').click(); await settled();
  found.readAlong = await violations(page);
  expect(found).toEqual({home: [], discover: [], library: [], words: [], settings: [], episode: [], readAlong: []});
});

for (const scheme of ['light', 'dark']) test(`no serious accessibility violations while studying (${scheme})`, async ({page}) => {
  await page.emulateMedia({colorScheme: scheme});
  await openTranslatedEpisode(page);
  const found = {};
  await page.locator('[data-act="reader-pause-lines"]').click();
  await page.locator('#transcript .w', {hasText: 'marché'}).first().click();
  await page.locator('[data-act="lookup-allow"]').click();
  await page.locator('.bubble-result').waitFor();
  await page.locator('[data-act="lookup-save"]').click();
  await page.waitForTimeout(300);
  found.reader = await violations(page);
  await page.locator('[data-act="lookup-close"]').click();
  await page.locator('.reader-top [data-act="reader-search"]').click();
  await page.locator('#reader-q').fill('market');
  await expect(page.locator('#find-count')).toHaveText('1 of 1');
  found.search = await violations(page);
  await page.goto('/podlingua/#/words');
  await page.locator('.word').waitFor();
  found.words = await violations(page);
  await page.locator('[data-act="words-review"]').click();
  await page.locator('[data-act="review-show"]').click();
  await page.locator('.flash-answer').waitFor();
  await page.waitForFunction(() => document.getAnimations().every(a => a.playState !== 'running'));
  found.review = await violations(page);
  expect(found).toEqual({reader: [], search: [], words: [], review: []});
});
