// Real on-device inference through the production UI: by default Whisper Tiny + OPUS en→fr (any registry model
// via --models), optionally after an offline reload.
// Usage: node scripts/local-inference-smoke.mjs <speech audio> [--offline] [--report report.json]
//          [--language auto|xx] [--expect-language xx] [--expect-word word] [--target xx] [--models id,id]
// --language auto exercises Whisper language identification ("Detect"); --expect-language checks the
// language the transcript was saved with. Needs network access to Hugging Face for the first model
// download (WebGPU is used when the browser exposes a GPU, WebAssembly otherwise). No hosted API is called.
import {chromium} from '@playwright/test';
import {readFile, writeFile} from 'node:fs/promises';

const args = process.argv.slice(2), valued = ['--report', '--language', '--expect-language', '--expect-word', '--target', '--models'];
const option = name => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : ''; };
const fixture = args.find((a, i) => !a.startsWith('--') && !valued.includes(args[i - 1]));
const offline = args.includes('--offline'), report = option('--report');
const language = option('--language') || 'en', expectLanguage = option('--expect-language') || (language === 'auto' ? '' : language);
const expectWord = option('--expect-word') || (expectLanguage === 'en' || !expectLanguage ? 'americans' : '');
const target = option('--target') || (expectLanguage === 'fr' ? 'en' : 'fr');
const models = (option('--models') || 'Xenova/whisper-tiny,Xenova/opus-mt-en-fr').split(',');
if (!fixture) throw new Error('Pass a real English speech WAV, e.g. the JFK sample used by Whisper.');
const base = process.env.SMOKE_URL || 'http://127.0.0.1:4173/podlingua/';
const browser = await chromium.launch({args: ['--disable-dev-shm-usage'], executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined});
const context = await browser.newContext(), page = await context.newPage(), errors = [], requests = [], started = Date.now();
page.setDefaultTimeout(60000);
page.on('pageerror', e => errors.push(e.message));
page.on('request', r => { if (!r.url().startsWith(base) && !r.url().startsWith('blob:')) requests.push(`${r.method()} ${r.url()}`); });
const chooser = async trigger => { const wait = page.waitForEvent('filechooser'); await trigger(); return wait; };
try {
  await page.goto(base + '#/library/files');
  const type = {'.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4'}[/\.\w+$/.exec(fixture)?.[0].toLowerCase()] || 'audio/wav';
  await (await chooser(() => page.locator('.empty [data-act="import-audio"]').click())).setFiles({name: 'Speech' + (/\.\w+$/.exec(fixture)?.[0] || '.wav'), mimeType: type, buffer: await readFile(fixture)});
  await page.goto(base + '#/settings');
  await page.locator('.advanced > summary').click();
  await page.locator('.group > summary', {hasText: 'On-device models'}).click();
  await page.locator('details.more-models > summary').click();
  for (const model of models) {
    await page.locator(`[data-act="model-download"][data-id="${model}"]`).click();
    await page.locator(`[data-act="model-verify"][data-id="${model}"]`).waitFor({timeout: 600000});
    console.log('DOWNLOADED AND VERIFIED', model);
  }
  // Use the downloaded models: each one is selected in its Model picker (translation otherwise picks by language pair).
  for (const [kind, title] of [['asr', 'Speech recognition'], ['translation', 'Translation']]) {
    await page.locator(`.group > summary:has(span:text-is("${title}"))`).click();
    const picker = page.locator(`select[data-change="set-engine"][data-kind="${kind}"][data-key="model"]`);
    for (const model of models) if (await picker.locator(`option[value="${model}"]`).count()) await picker.selectOption(model);
  }
  if (offline) {
    await page.locator('[data-change="set-offline-only"]').check({force: true});
    await page.locator('[data-act="offline-enable"]').click();
    await page.getByText('App saved on this device').waitFor({timeout: 180000});
    await context.setOffline(true);
    await page.reload();
  }
  await page.goto(base + '#/library/files');
  await page.locator('.ep-main').first().click();
  await page.locator('#sheet [data-act="process"][data-kind="asr"]').click();
  await page.locator('#sheet').getByLabel('Spoken language').selectOption(language);
  await page.locator('#sheet').getByLabel('Translate into').selectOption(target);
  await page.locator('[data-act="flow-start"]').click();
  await page.locator('#sheet .step-done').nth(1).waitFor({timeout: 900000});
  await page.locator('#sheet [data-act="sheet-read"]').click();
  const asr = await page.locator('#transcript .src').allTextContents(), translated = await page.locator('#transcript .tr').allTextContents();
  const savedLanguage = await page.locator('#transcript .src').first().getAttribute('lang');
  const device = await page.evaluate(async () => Boolean(await navigator.gpu?.requestAdapter?.()) ? 'webgpu-capable' : 'wasm');
  const result = {base, offline, language, savedLanguage, device, elapsedSeconds: (Date.now() - started) / 1000, asr, translated, errors, requests, paidRequests: 0};
  console.log(JSON.stringify(result, null, 2));
  if (report) await writeFile(report, JSON.stringify(result, null, 2));
  if (expectWord && !asr.join(' ').toLowerCase().includes(expectWord.toLowerCase())) throw new Error(`Transcript does not contain the audible word "${expectWord}".`);
  if (!asr.join(' ').trim()) throw new Error('Transcript is empty.');
  if (expectLanguage && savedLanguage !== expectLanguage) throw new Error(`Transcript saved as "${savedLanguage}", expected "${expectLanguage}" (language identification).`);
  if (!translated.length || errors.length) throw new Error('Translation missing or page errors occurred.');
  console.log('LOCAL INFERENCE SMOKE PASSED');
} finally { await browser.close(); }
