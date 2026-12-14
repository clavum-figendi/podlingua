import {test, expect} from '@playwright/test';
import {mockNetwork, FEED, wav} from './fixtures.js';

const RELAY = 'https://podlingua-audio.clavum-figendi.workers.dev';
const BLOCKED = 'https://feeds.blocked.example/show.xml';
const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>Blocked Radio</title><language>fr</language><item><title>Épisode bloqué</title><guid>b1</guid><enclosure url="https://traffic.megaphone.fm/BLOCK1.mp3" type="audio/mpeg" length="192044"/></item></channel></rss>`;

test('a feed and recording that block browsers work after one tap on Use relay', async ({page}) => {
  await mockNetwork(page.context());
  const relayed = [];
  await page.route(BLOCKED, route => route.abort('failed'));
  await page.route('https://traffic.megaphone.fm/**', route => route.abort('failed'));
  await page.route(`${RELAY}/**`, async route => {
    const {url} = route.request().postDataJSON(); relayed.push([new URL(route.request().url()).pathname, url]);
    const headers = {'Access-Control-Allow-Origin': '*'};
    if (route.request().url().endsWith('/text')) return route.fulfill({headers: {...headers, 'Content-Type': 'application/xml'}, body: rss});
    return route.fulfill({headers: {...headers, 'Content-Type': 'audio/mpeg', 'Content-Length': String(wav().length)}, body: wav()});
  });
  await page.goto('/podlingua/#/discover');
  await page.fill('#discover-q', BLOCKED); await page.keyboard.press('Enter');
  await expect(page.locator('.callout.error')).toContainText('blocks browser access');
  expect(relayed).toEqual([]);
  await page.locator('[data-act="relay-enable"]').click();
  await expect(page.getByText('Blocked Radio').first()).toBeVisible();
  await page.locator('.ep-main').first().click();
  await page.locator('#sheet [data-act="sheet-download"]').click();
  await expect(page.locator('#sheet [data-act="sheet-undownload"]')).toBeVisible();
  expect(relayed).toEqual([['/text', BLOCKED], ['/fetch', 'https://traffic.megaphone.fm/BLOCK1.mp3']]);
});

test('Puter: pick it, sign in once at Start, and translation runs with no API key', async ({page}) => {
  await mockNetwork(page.context());
  await page.route('https://js.puter.com/v2/', route => route.fulfill({headers: {'Content-Type': 'text/javascript'}, body: `
    let signed = false; window.__puterChats = [];
    window.puter = {auth: {isSignedIn: () => signed, signIn: async () => { signed = true; return {}; }},
      ai: {chat: async (messages) => { window.__puterChats.push(messages); return {message: {content: JSON.stringify(JSON.parse(messages[1].content).map(t => '[puter] ' + t))}}; }}};`}));
  await page.goto('/podlingua/#/discover');
  await page.fill('#discover-q', FEED); await page.keyboard.press('Enter');
  await page.locator('.ep-main').first().click();
  await page.locator('#sheet [data-act="process"][data-kind="asr"]').click();
  await page.locator('#sheet').getByLabel('Translate into').selectOption('en');
  await page.locator('[data-change="flow-engine"][data-kind="translation"][value="online"]').check({force: true});
  await page.locator('[data-change="flow-provider"]').selectOption('puter');
  await expect(page.locator('[data-act="puter-signin"]')).toBeVisible();
  await expect(page.locator('[data-input="flow-key"][data-kind="translation"]')).toHaveCount(0);
  await page.locator('[data-act="flow-start"]').click();
  await expect(page.locator('#sheet .step-done')).toHaveCount(2);
  expect(await page.evaluate(() => window.__puterChats.length)).toBe(1);
  await page.locator('#sheet [data-act="sheet-read"]').click();
  await expect(page.locator('#transcript .tr').first()).toContainText('[puter]');
});

test('Puter sign-in problems are explained and recoverable (blocked pop-up, script blocked, sign out)', async ({page}) => {
  await mockNetwork(page.context());
  let blockScript = true;
  // Served like Puter's CDN: a plain script without CORS headers. Sign-in rejects with Puter's plain-object errors.
  await page.route('https://js.puter.com/v2/', route => blockScript ? route.abort() : route.fulfill({headers: {'Content-Type': 'text/javascript'}, body: `
    let signed = false, attempts = 0;
    window.puter = {auth: {isSignedIn: () => signed, signOut: () => { signed = false; },
      signIn: () => ++attempts === 1 ? Promise.reject({error: 'popup_blocked', msg: 'internal detail'}) : Promise.resolve(signed = true)}, ai: {chat: async () => ({})}};`}));
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto('/podlingua/#/discover');
  await page.fill('#discover-q', FEED); await page.keyboard.press('Enter');
  await page.locator('.ep-main').first().click();
  await page.locator('#sheet [data-act="process"][data-kind="asr"]').click();
  await page.locator('#sheet').getByLabel('Translate into').selectOption('en');
  await page.locator('[data-change="flow-engine"][data-kind="translation"][value="online"]').check({force: true});
  await page.locator('[data-change="flow-provider"]').selectOption('puter');
  const alert = page.locator('#sheet [role="alert"]');
  await expect(alert).toContainText('Could not load Puter');
  blockScript = false;
  await page.locator('[data-act="puter-retry"]').click();
  await page.locator('[data-act="puter-signin"]').click();
  await expect(alert).toContainText('blocked Puter’s sign-in window');
  await expect(page.locator('body')).not.toContainText('[object Object]');
  await expect(page.locator('body')).not.toContainText('internal detail');
  await page.locator('[data-act="puter-retry"]').click();
  await page.locator('[data-act="puter-signin"]').click();
  await expect(page.locator('#sheet')).toContainText('Signed in with Puter');
  await page.locator('[data-act="puter-signout"]').click();
  await expect(page.locator('[data-act="puter-signin"]')).toBeVisible();
  expect(errors).toEqual([]);
});

test('work interrupted by a reload comes back as Resume and never resends finished batches', async ({page}) => {
  await mockNetwork(page.context());
  const texts = Array.from({length: 10}, (_, i) => `Ligne ${i} `.padEnd(700, '.')), calls = [];
  let hold;
  await page.route('https://media.example.org/transcript-0.json', route => route.fulfill({headers: {'Access-Control-Allow-Origin': '*'}, json: {language: 'fr', segments: texts.map((text, i) => ({start: i, end: i + 1, text}))}}));
  await page.route('https://api.groq.com/openai/v1/chat/completions', async route => {
    const batch = JSON.parse(route.request().postDataJSON().messages.at(-1).content); calls.push(batch);
    if (calls.length === 2 && !hold) { hold = true; return; } // Never answers: the page is reloaded mid-request.
    return route.fulfill({headers: {'Access-Control-Allow-Origin': '*'}, json: {choices: [{message: {content: JSON.stringify(batch.map(t => '[en] ' + t))}}]}});
  });
  await page.goto('/podlingua/#/discover');
  await page.fill('#discover-q', FEED); await page.keyboard.press('Enter');
  await page.locator('.ep-main').first().click();
  await page.locator('#sheet [data-act="process"][data-kind="asr"]').click();
  await page.locator('#sheet').getByLabel('Translate into').selectOption('en');
  await page.locator('[data-change="flow-engine"][data-kind="translation"][value="online"]').check({force: true});
  await page.locator('[data-change="flow-provider"]').selectOption('groq');
  await page.locator('[data-input="flow-key"][data-kind="translation"]').fill('fixture-key');
  await page.locator('[data-change="flow-remember-key"][data-kind="translation"]').check();
  await page.getByLabel('Translation model ID').fill('account-chat');
  await page.getByLabel('Translation model ID').dispatchEvent('change');
  await page.locator('[data-act="flow-start"]').click();
  await expect(page.locator('#busy-note')).toBeVisible();
  await expect.poll(() => calls.length).toBe(2);
  await page.waitForTimeout(1800); // Let the throttled activity snapshot reach IndexedDB.
  page.once('dialog', dialog => dialog.accept());
  await page.reload();
  await page.locator('[data-act="activity"]').click();
  await expect(page.locator('#sheet')).toContainText('Stopped when Podlingua was closed');
  await expect(page.locator('#sheet')).toContainText('5 translated lines kept');
  await page.locator('#sheet').getByRole('button', {name: 'Resume'}).click();
  await expect(page.locator('.job-done')).toHaveCount(2);
  expect(calls[0]).toEqual(texts.slice(0, 5));
  expect(calls.slice(2).flat()).toEqual(texts.slice(5));
});

test('GAG584 recovers from the live relay redirect error and offers compatible local models', async ({page}) => {
  await page.setViewportSize({width:390, height:844});
  await mockNetwork(page.context());
  const enclosure = 'https://audio.podigee-cdn.net/2659033-m-dd071147a30a77531ea5a75e54d66281.mp3?source=feed';
  const headers = {'Access-Control-Allow-Origin':'*'};
  await page.route(BLOCKED, route => route.fulfill({headers, contentType: 'application/xml',
    body: rss.replace('https://traffic.megaphone.fm/BLOCK1.mp3', enclosure).replace('<language>fr', '<language>de').replace('Épisode bloqué','GAG584: Wunderbücher')}));
  await page.route(enclosure, r => r.abort('failed'));
  let attempts = 0, copies = 0;
  await page.route(RELAY + '/fetch', r => {
    attempts++;
    return r.fulfill({status:502, headers, json:{error: attempts === 1 ? 'audio_unavailable_media_403_sized' : 'audio_unavailable_url'}});
  });
  await page.route('https://adswizz.podigee-cdn.net/**', r => {
    copies++;
    expect(new URL(r.request().url()).searchParams.get('awEpisodeId')).toBe('2659033');
    return r.fulfill({headers, contentType:'audio/wav', body:wav()});
  });
  await page.goto('/podlingua/#/discover');
  await page.fill('#discover-q', BLOCKED);
  await page.keyboard.press('Enter');
  await page.locator('.ep-main').first().click();
  await page.locator('#sheet [data-act="sheet-download"]').click();
  await page.locator('[data-act="relay-start"]').click();
  await expect(page.locator('#sheet [role="alert"]')).toContainText('HTTP 403');
  expect(copies).toBe(0);
  await page.locator('[data-act="relay-start"]').click();
  const speech = page.getByLabel('On-device speech model');
  await expect(speech).toBeVisible();
  expect(copies).toBe(1);
  const start = page.locator('[data-act="flow-start"]');
  await page.getByLabel('Spoken language').selectOption('de');
  await speech.selectOption('Xenova/whisper-tiny.en');
  await expect(start).toBeDisabled();
  await speech.selectOption('Xenova/whisper-medium');
  await expect(start).toBeEnabled();
  await page.getByLabel('Spoken language').selectOption('en');
  await page.getByLabel('Translate into').selectOption('pt-BR');
  const translation = page.getByLabel('On-device translation model');
  await translation.selectOption('Xenova/opus-mt-en-ROMANCE');
  await expect(start).toBeEnabled();
  await page.getByLabel('Translate into').selectOption('pl');
  await expect(start).toBeDisabled();
  await translation.selectOption('Xenova/opus-mt-en-mul');
  await expect(start).toBeEnabled();
  expect(await page.locator('#sheet').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});
