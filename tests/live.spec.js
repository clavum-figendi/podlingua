import {test, expect} from '@playwright/test';
import {mockNetwork, FEED, wav} from './fixtures.js';

const root = '/podlingua/';
const headers = {'Access-Control-Allow-Origin':'*'};

test('read the first minute with live browser translations before the second upload returns', async ({page}) => {
  await page.setViewportSize({width:390, height:844});
  await mockNetwork(page.context());
  await page.addInitScript(() => {
    window.translated = [];
    Object.defineProperty(window, 'Translator', {value:{
      availability: async () => 'available',
      create: async () => ({translate: async text => { window.translated.push(text); return 'EN ' + text; }, destroy() {}}),
    }});
  });
  const uploads = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('https://api.groq.com/openai/v1/audio/transcriptions', async r => {
    const body = r.request().postDataBuffer();
    uploads.push(body.readUInt32LE(body.indexOf('RIFF') + 40) / 32000);
    if (uploads.length === 2) await gate;
    await r.fulfill({headers, json:{language:'french', segments:[{start:0,end:2,text:uploads.length === 1 ? 'Bonjour' : 'Merci'}]}});
  });
  await page.goto(root + '#/library/files');
  const chooser = page.waitForEvent('filechooser');
  await page.locator('.empty [data-act="import-audio"]').click();
  await (await chooser).setFiles({name:'lesson.wav', mimeType:'audio/wav', buffer:wav(130)});
  await page.locator('.ep-main').first().click();
  await page.locator('#sheet [data-act="process"][data-kind="asr"]').click();
  await page.getByLabel('Spoken language').selectOption('fr');
  await page.getByLabel('Translate into').selectOption('en');
  await page.locator('[data-change="flow-engine"][data-kind="asr"][value="online"]').check({force:true});
  await page.locator('select[data-change="flow-provider"][data-kind="asr"]').selectOption('groq');
  await page.locator('[data-input="flow-key"][data-kind="asr"]').fill('fixture');
  await page.getByText('Transcribe the first minute sooner', {exact:true}).click();
  await expect(page.locator('[data-change="flow-first-minute"]')).toBeChecked();
  await page.locator('[data-act="flow-start"]').click();
  try {
    await page.getByRole('button', {name:'Read now'}).click();
    await expect(page.locator('.reader-live')).toContainText('1 translated');
    await expect(page.locator('#transcript .tr')).toHaveText('EN Bonjour');
    await expect.poll(() => uploads.length).toBe(2);
    expect(uploads[0]).toBeLessThanOrEqual(60);
    expect(uploads[0] + uploads[1]).toBeCloseTo(130);
    expect(await page.locator('.read-pane').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  } finally { release(); }
  await expect(page.locator('.reader-live')).toHaveCount(0);
  await expect(page.locator('#transcript .tr')).toHaveText(['EN Bonjour', 'EN Merci']);
  expect(await page.evaluate(() => window.translated)).toEqual(['Bonjour', 'Merci']);
});

test('translation appends to the active reader, keeps Find open, and cancels without changing saved text', async ({page}) => {
  await mockNetwork(page.context());
  const segments = Array.from({length:20}, (_, i) => ({start:i, end:i+1, text:'Source line number ' + i}));
  await page.route('https://media.example.org/transcript-0.json', r => r.fulfill({headers, json:{language:'fr',segments}}));
  let calls = 0, release, finish;
  const second = new Promise(resolve => {release = resolve;});
  const third = new Promise(resolve => {finish = resolve;});
  await page.route('https://libretranslate.com/translate', async r => {
    const {q} = r.request().postDataJSON();
    calls++;
    if (calls === 2) await second;
    if (calls === 3) await third;
    await r.fulfill({headers, json:{translatedText:q.map(text => 'Draft ' + text)}}).catch(() => {});
  });
  await page.goto(root + '#/discover');
  await page.fill('#discover-q', FEED); await page.keyboard.press('Enter');
  await page.locator('.ep-main').first().click();
  await page.locator('#sheet [data-act="process"][data-kind="asr"]').click();
  await page.getByLabel('Translate into').selectOption('en');
  await page.locator('[data-change="flow-engine"][data-kind="translation"][value="online"]').check({force:true});
  await page.locator('select[data-change="flow-provider"]').selectOption('libretranslate');
  await page.locator('[data-act="flow-start"]').click();
  try {
    await page.getByRole('button', {name:'Read now'}).click();
    await expect(page.locator('.reader-live')).toContainText('8 of 20');
    await page.keyboard.press('f');
    await page.locator('#reader-q').fill('Draft');
    await expect(page.locator('#find-count')).toHaveText('1 of 8');
    await page.locator('.seg').first().evaluate(el => { window.firstRow = el; });
    release();
    await expect(page.locator('#find-count')).toHaveText('1 of 16');
    await expect(page.locator('#reader-q')).toBeFocused();
    expect(await page.locator('.seg').first().evaluate(el => el === window.firstRow)).toBe(true);
    await page.keyboard.press('Escape');
    await page.locator('.reader-live [data-act="job-cancel"]').click();
    await expect(page.locator('.reader-live')).toHaveCount(0);
    await expect(page.locator('.seg')).toHaveCount(20);
    await expect(page.locator('.tr')).toHaveCount(0);
  } finally { release(); finish(); }
  await page.reload();
  await expect(page.locator('.seg')).toHaveCount(20);
  await expect(page.locator('.tr')).toHaveCount(0);
});

test('configured podcast relays replace Cloudflare and fail over only within the saved list', async ({page}) => {
  await mockNetwork(page.context());
  const seen = [];
  await page.route('https://feeds.example.org/offline', r => r.abort('failed'));
  await page.route('https://*.example.net/text', async r => {
    seen.push(r.request().url());
    if (seen.length === 1) return r.fulfill({status:503,headers});
    await r.fulfill({headers, contentType:'application/xml',body:'<rss version="2.0"><channel><title>Relay test</title><item><title>My lesson</title><enclosure url="https://media.example.org/lesson.mp3" type="audio/mpeg" length="123"/></item></channel></rss>'});
  });
  await page.goto(root+'#/settings');
  await page.locator('.advanced > summary').click();
  await page.locator('.group > summary', {hasText:'Podcast relays'}).click();
  await page.locator('#relay-origins').fill('https://one.example.net\nhttps://two.example.net');
  await page.locator('[data-act="relay-save"]').click();
  await page.locator('dialog button[value="yes"]').click();
  await expect(page.locator('body')).toContainText('one.example.net, two.example.net');
  await page.reload();
  await page.goto(root+'#/discover');
  await page.fill('#discover-q','https://feeds.example.org/offline');
  await page.keyboard.press('Enter');
  await page.locator('[data-act="relay-enable"]').click();
  await expect(page.locator('.ep-main').first()).toContainText('My lesson');
  expect(seen).toEqual(['https://one.example.net/text','https://two.example.net/text']);
});

test('following a fresh show preview reuses the feed but Refresh still fetches', async ({page}) => {
  await mockNetwork(page.context());
  let reads = 0;
  page.on('request', req => { if (req.url() === FEED) reads++; });
  await page.goto(root + '#/preview/' + encodeURIComponent(FEED));
  await page.getByRole('button',{name:'Follow',exact:true}).click();
  await expect(page.locator('[data-act="show-refresh"]')).toBeVisible();
  expect(reads).toBe(1);
  await page.locator('[data-act="show-refresh"]').click();
  await expect.poll(() => reads).toBe(2);
});
