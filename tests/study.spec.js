import {test, expect} from '@playwright/test';
import {mockNetwork, openTranslatedEpisode} from './fixtures.js';

const app = '/podlingua/';
const time = page => page.evaluate(() => document.querySelector('#media').currentTime);
const paused = page => page.evaluate(() => document.querySelector('#media').paused);

test('save a word from the transcript, see it marked, review it, and keep it after a reload', async ({page}) => {
  await openTranslatedEpisode(page);
  await page.locator('#transcript .w', {hasText: 'marché'}).first().click();
  await page.locator('[data-act="lookup-allow"]').click();
  await expect(page.locator('.bubble-result')).toHaveText('[en] marché');
  await page.locator('[data-act="lookup-save"]').click();
  await expect(page.locator('[data-act="lookup-save"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#transcript .w.saved')).toHaveText('marché');
  await page.locator('[data-act="lookup-close"]').click();

  await page.reload();
  await page.goto(app + '#/home');
  await expect(page.locator('.nudge')).toContainText('1 word to review');
  await page.locator('.nudge').click();
  await expect(page.locator('.word')).toHaveCount(1);
  await expect(page.locator('.word-head')).toContainText('marché');
  await expect(page.locator('.word-context mark')).toHaveText('marché');

  await page.locator('[data-act="words-review"]').click();
  await expect(page.locator('.flashcard h2')).toHaveText('marché');
  await expect(page.locator('.flash-answer')).toHaveCount(0);
  await page.keyboard.press('Space');
  await expect(page.locator('.flash-tr')).toHaveText('[en] marché');
  await expect(page.locator('.flash-answer')).toContainText('Today we talk about the Sunday market.');
  await page.locator('[data-act="review-grade"][data-grade="good"]').click();
  await expect(page.getByRole('heading', {name: 'Session complete'})).toBeVisible();
  await page.getByRole('link', {name: 'Back to words'}).click();
  await expect(page.locator('.review-card')).toContainText('All caught up');
  await expect(page.locator('.word-meta')).toContainText('in 1 d');

  // Hear it in the episode: plays the sentence and stops at its end.
  await page.locator('[data-act="word-play"]').click();
  await expect.poll(() => time(page)).toBeGreaterThan(2.2);
  await expect.poll(() => paused(page), {timeout: 8000}).toBe(true);
  expect(await time(page)).toBeLessThan(4.9);

  // Export for Anki.
  await page.locator('[data-act="words-menu"]').click();
  const download = page.waitForEvent('download');
  await page.locator('[data-act="words-export"][data-format="anki"]').click();
  const file = await (await download).createReadStream();
  let text = ''; for await (const chunk of file) text += chunk;
  expect(text).toContain('marché\t[en] marché\tAujourd’hui, on parle du marché du dimanche. — Today we talk about the Sunday market.\tpodlingua fr-en');
});

test('line by line pauses after each line; arrows move between lines; hidden translations reveal on tap', async ({page}) => {
  await openTranslatedEpisode(page);
  await page.locator('[data-act="reader-pause-lines"]').click();
  await expect(page.locator('[data-act="reader-pause-lines"]')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('.transport [data-act="toggle"]').click();
  await expect.poll(() => paused(page), {timeout: 8000}).toBe(true);
  const first = await time(page);
  expect(first).toBeGreaterThanOrEqual(2.2); expect(first).toBeLessThan(2.9);
  await page.locator('.transport [data-act="toggle"]').click();
  await expect.poll(async () => await paused(page) && await time(page) > 4, {timeout: 8000}).toBe(true);
  expect(await time(page)).toBeLessThan(4.8);
  // Replay the line just heard (the second one), then go back one more.
  await page.keyboard.press('r');
  await expect.poll(() => time(page)).toBeLessThan(4);
  expect(await time(page)).toBeGreaterThanOrEqual(2.2);
  await page.locator('[data-act="reader-line"][data-step="-1"]').click();
  await page.locator('[data-act="reader-line"][data-step="-1"]').click();
  await expect.poll(() => time(page)).toBeLessThan(2.2);
  await page.keyboard.press('l');
  await expect(page.locator('[data-act="reader-pause-lines"]')).toHaveAttribute('aria-pressed', 'false');
  await page.evaluate(() => document.querySelector('#media').pause());

  await page.locator('[data-act="reader-hide-translation"]').click();
  const tr = page.locator('#transcript .seg').nth(1).locator('.tr');
  await expect(tr).toHaveCSS('filter', /blur/);
  await tr.click();
  await expect(page.locator('.bubble')).toHaveCount(0);
  await expect(tr).toHaveCSS('filter', 'none');
  await expect(page.locator('#transcript .seg').nth(2).locator('.tr')).toHaveCSS('filter', /blur/);
  await page.reload();
  await page.goto(app + '#/play');
  await expect(page.locator('.reader.veil-tr')).toBeVisible();
});

test('the library filter also finds phrases inside transcripts and plays from the matching line', async ({page}) => {
  await openTranslatedEpisode(page);
  await page.goto(app + '#/library/all');
  await page.getByLabel('Filter episodes or find a phrase in transcripts').fill('strawberries');
  await expect(page.locator('.phrase')).toHaveCount(1);
  await expect(page.locator('.phrase-text')).toHaveText('Les fraises sont arrivées, enfin !');
  await expect(page.locator('.phrase-tr mark')).toHaveText('strawberries');
  await page.locator('.phrase').click();
  await expect(page.locator('#transcript')).toBeVisible();
  await expect.poll(() => time(page)).toBeGreaterThanOrEqual(4.1);
});

test('Discover shows charts from where the listening language is spoken, with a switch to the home country', async ({page}) => {
  await mockNetwork(page.context());
  const charts = [];
  page.on('request', r => { const m = /itunes\.apple\.com\/(\w\w)\/rss\/toppodcasts/.exec(r.url()); if (m) charts.push(m[1].toLowerCase()); });
  await page.goto(app + '#/home');
  await page.getByLabel('Language you listen to').selectOption('fr');
  await page.goto(app + '#/discover');
  await expect(page.getByRole('heading', {name: 'Top in France'})).toBeVisible();
  await expect(page.locator('.grid-tiles .tile')).toHaveCount(6);
  await page.getByRole('radio', {name: 'United States'}).click();
  await expect(page.getByRole('heading', {name: 'Top in United States'})).toBeVisible();
  expect(charts).toEqual(['fr', 'us']);
});

test('Find navigates bilingual lines without losing revealed translations or moving playback', async ({page}) => {
  await page.setViewportSize({width: 390, height: 844});
  await openTranslatedEpisode(page);
  await page.locator('[data-act="reader-hide-translation"]').click();
  const revealed = page.locator('#transcript .seg').nth(1).locator('.tr');
  await revealed.click();
  await page.keyboard.press('f');
  const search = page.getByRole('searchbox', {name: 'Find in transcript'});
  await expect(search).toBeFocused();
  await search.fill('THE');
  await expect(page.locator('#find-count')).toHaveText('1 of 3');
  await search.press('Shift+Enter');
  await expect(page.locator('.find-current')).toContainText('fraises');
  await search.press('Enter');
  await expect(page.locator('.find-current')).toContainText('Bonjour');
  await page.getByRole('button', {name: 'Next match (Enter)'}).click();
  await expect(page.locator('.find-current')).toContainText('marché');
  await search.fill('no such phrase');
  await expect(page.locator('#find-count')).toHaveText('No matches');
  await expect(page.locator('.seg:visible')).toHaveCount(0);
  expect(await page.locator('.reader-find').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await search.fill('marché');
  await expect(page.locator('.seg:visible')).toHaveCount(1);
  await search.press('Escape');
  await expect(page.getByRole('button', {name: 'Find', exact: true})).toBeFocused();
  await expect(page.locator('.seg:visible')).toHaveCount(3);
  await expect(revealed).toHaveCSS('filter', 'none');
  expect(await time(page)).toBe(0);
});
