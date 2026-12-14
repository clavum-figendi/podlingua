import {test, expect} from '@playwright/test';
import {mockNetwork, wav, FEED} from './fixtures.js';

test('mobile player can be minimized and its settings reopen with a per-episode upload allowance', async ({page}) => {
  await page.setViewportSize({width:360,height:610});
  await mockNetwork(page.context());
  await page.goto('/podlingua/#/library/files');
  await page.evaluate(() => localStorage.setItem('podlingua-prefs-v2',JSON.stringify({maxUploadMB:1})));
  await page.reload();
  const chooser = page.waitForEvent('filechooser');
  await page.locator('.empty [data-act="import-audio"]').click();
  await (await chooser).setFiles({name:'lesson.wav', mimeType:'audio/wav', buffer:wav(42,8000)});
  await page.locator('.ep-main').first().click();
  await page.locator('[data-act="sheet-read"]').click();
  await expect(page.getByRole('button',{name:'Create transcript'})).toBeInViewport({ratio:1});
  await expect(page.getByRole('button',{name:'Import transcript file'})).toBeInViewport({ratio:1});
  const height = () => page.locator('.read-pane').evaluate(el => el.clientHeight);
  const before = await height();
  await page.getByRole('button',{name:'Minimize player'}).click();
  expect(await height()).toBeGreaterThan(before);
  await expect(page.locator('.transport [data-act="toggle"]')).toBeVisible();
  await page.getByRole('button',{name:'Expand player'}).click();
  await page.getByRole('button',{name:'Transcription and translation settings'}).click();
  await page.getByLabel('Spoken language').selectOption('de');
  await page.getByLabel('Translate into').selectOption('sv');
  const models = page.getByLabel('On-device translation model');
  await expect(models).toContainText('OPUS Germanic');
  await expect(models).toContainText('mBART-50');
  await expect(page.getByLabel('On-device speech model')).toContainText('Whisper Large v2');
  await page.locator('[data-act="flow-translate"]').click();
  await page.locator('[data-change="flow-engine"][data-kind="asr"][value="online"]').check({force:true});
  await page.locator('select[data-change="flow-provider"][data-kind="asr"]').selectOption('groq');
  await page.locator('[data-input="flow-key"][data-kind="asr"]').fill('fixture');
  const start = page.locator('[data-act="flow-start"]');
  await expect(start).toBeDisabled();
  await page.getByText('Allow 5 MiB for this episode only').click();
  await expect(start).toBeEnabled();
  let uploads = 0;
  await page.route('https://api.groq.com/openai/v1/audio/transcriptions', r => {
    uploads++;
    return r.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{segments:[{start:0,end:1,text:'Guten Tag'}]}});
  });
  await start.click();
  await expect(page.locator('#sheet .step-done')).toHaveCount(1);
  expect(uploads).toBe(1);
  expect(await page.evaluate(()=> JSON.parse(localStorage.getItem('podlingua-prefs-v2')).maxUploadMB)).toBe(1);
});

test('GAG584 duration gives an actionable estimate before download and resets approval when switching services', async ({page}) => {
  await mockNetwork(page.context());
  await page.route(FEED, r => r.fulfill({headers:{'Access-Control-Allow-Origin':'*'},contentType:'application/rss+xml',
    body:'<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>Geschichte</title><language>de</language><item><title>GAG584</title><itunes:duration>1:06:08</itunes:duration><enclosure url="https://media.example.org/gag.mp3" type="audio/mpeg" length="60000000"/></item></channel></rss>'}));
  await page.goto('/podlingua/#/discover');
  await page.fill('#discover-q',FEED); await page.keyboard.press('Enter');
  await page.locator('.ep-main').first().click();
  await page.locator('#sheet [data-act="process"][data-kind="asr"]').click();
  await page.locator('[data-change="flow-engine"][data-kind="asr"][value="online"]').check({force:true});
  const service = page.locator('select[data-change="flow-provider"][data-kind="asr"]');
  await service.selectOption('groq');
  await expect(page.locator('.episode-budget')).toContainText('122 MiB');
  await expect(page.locator('[data-act="flow-start"]')).toBeDisabled();
  await page.getByText('Allow 130 MiB for this episode only').click();
  await expect(page.locator('[data-act="flow-start"]')).toBeEnabled();
  await service.selectOption('openai');
  await expect(page.locator('[data-act="flow-start"]')).toBeDisabled();
});
