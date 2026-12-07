import {test, expect} from '@playwright/test';
import {mockNetwork} from './fixtures.js';

test('a tab left open across a deploy offers a reload instead of failing on missing chunks', async ({page}) => {
  await mockNetwork(page.context());
  await page.goto('/podlingua/#/home');
  await page.route(/\/podlingua\/\?update-check=/, route => route.fulfill({contentType: 'text/html', body: '<!doctype html><script type="module" crossorigin src="/podlingua/assets/index-NEWBUILD.js"></script>'}));
  await page.evaluate(() => window.dispatchEvent(new Event('podlingua:asset-error')));
  await expect(page.getByText('A new version of Podlingua is available')).toBeVisible();
  await expect(page.getByRole('button', {name: 'Reload'})).toBeVisible();
});

test('no update prompt when the deployed build is the one running', async ({page}) => {
  await mockNetwork(page.context());
  await page.goto('/podlingua/#/home');
  const checked = page.waitForRequest(/\?update-check=/);
  await page.evaluate(() => window.dispatchEvent(new Event('podlingua:asset-error')));
  await checked;
  await page.waitForTimeout(500);
  await expect(page.getByText('A new version of Podlingua is available')).toHaveCount(0);
});
