import {test, expect} from '@playwright/test';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {mockNetwork, FEED} from './fixtures.js';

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
  for (const route of ['home', 'discover', 'library', 'settings']) { await page.goto(`/podlingua/#/${route}`); await page.waitForTimeout(400); found[route] = await violations(page); }
  await page.goto('/podlingua/#/discover');
  await page.fill('#discover-q', FEED); await page.keyboard.press('Enter');
  // Let the sheet's entrance animation finish: mid-fade colours are not what readers see.
  const settled = () => page.waitForFunction(() => document.getAnimations().every(a => a.playState !== 'running'));
  await page.locator('.ep-main').first().click(); await settled();
  found.episode = await violations(page);
  await page.locator('#sheet [data-act="process"][data-kind="asr"]').click(); await settled();
  found.readAlong = await violations(page);
  expect(found).toEqual({home: [], discover: [], library: [], settings: [], episode: [], readAlong: []});
});
