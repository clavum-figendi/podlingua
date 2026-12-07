import test from 'node:test';
import assert from 'node:assert/strict';

const memoryStorage = seed => { const map = new Map(Object.entries(seed)); return {getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k), map}; };

test('API keys are never remembered on a shared github.io address; earlier saved keys are removed but usable until reload', async () => {
  const saved = {'podlingua-keys-v1': JSON.stringify({translation: {[JSON.stringify(['openrouter', 'https://openrouter.ai/api/v1/chat/completions'])]: 'sk-or-old'}})};
  const storage = memoryStorage(saved);
  Object.assign(globalThis, {localStorage: storage, location: {hostname: 'clavum-figendi.github.io', href: 'https://clavum-figendi.github.io/podlingua/'}});
  try {
    const prefs = await import('../src/services/prefs.js?shared-origin');
    assert.equal(prefs.isSharedOrigin('clavum-figendi.github.io'), true);
    assert.equal(prefs.isSharedOrigin('podlingua.example'), false);
    assert.equal(prefs.keysRememberable, false);
    assert.equal(prefs.rememberedKeysRemoved, true);
    assert.equal(storage.map.has('podlingua-keys-v1'), false, 'removed from shared storage');
    prefs.setProvider('translation', 'openrouter');
    assert.equal(prefs.getKey('translation'), 'sk-or-old', 'still usable this session');
    prefs.setKey('translation', 'sk-or-new');
    prefs.rememberKey('translation', true);
    assert.equal(storage.map.has('podlingua-keys-v1'), false, 'opting in does nothing on a shared origin');
    assert.equal(prefs.keyRemembered('translation'), false);
  } finally { delete globalThis.localStorage; delete globalThis.location; }
});

test('staging Pages keeps the previous two releases’ hashed assets so open tabs can still load them', async () => {
  const {mkdtemp, mkdir, writeFile, readdir, readFile, rm} = await import('node:fs/promises');
  const {execFileSync} = await import('node:child_process');
  const {tmpdir} = await import('node:os');
  const {join, resolve} = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'pages-')), script = resolve('scripts/stage-pages.mjs');
  const deploy = async name => {
    await rm(join(dir, 'dist'), {recursive: true, force: true});
    await mkdir(join(dir, 'dist/assets'), {recursive: true});
    await writeFile(join(dir, 'dist/index.html'), `<script src="/podlingua/assets/${name}.js"></script>`);
    await writeFile(join(dir, `dist/assets/${name}.js`), name);
    await writeFile(join(dir, 'dist/assets/font.woff2'), 'same');
    execFileSync(process.execPath, [script], {cwd: dir});
    return (await readdir(join(dir, 'docs/assets'))).sort();
  };
  try {
    await mkdir(join(dir, 'docs/assets'), {recursive: true});
    await writeFile(join(dir, 'docs/assets/r0.js'), 'r0');
    assert.deepEqual(await deploy('r1'), ['font.woff2', 'r0.js', 'r1.js']);
    assert.deepEqual(await deploy('r2'), ['font.woff2', 'r0.js', 'r1.js', 'r2.js']);
    assert.deepEqual(await deploy('r3'), ['font.woff2', 'r1.js', 'r2.js', 'r3.js'], 'only two previous releases are kept');
    assert.equal(await readFile(join(dir, 'docs/assets/r1.js'), 'utf8'), 'r1');
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'docs/releases.json'), 'utf8')).releases.map(r => r.files), [['font.woff2', 'r3.js'], ['font.woff2', 'r2.js'], ['font.woff2', 'r1.js']]);
  } finally { await rm(dir, {recursive: true, force: true}); }
});

test('persistent storage is requested; if refused, a backup reminder appears at most once a month and not after a recent backup', async () => {
  const storage = memoryStorage({});
  globalThis.localStorage = storage;
  globalThis.document ??= undefined;
  try {
    const {ensurePersistent, noteBackup} = await import('../src/services/durability.js');
    const reminders = [];
    const remind = message => reminders.push(message);
    assert.equal(await ensurePersistent({storage: {persisted: async () => true, persist: async () => assert.fail('already persistent')}, remind}), true);
    const refusing = {persisted: async () => false, persist: async () => false};
    const day = 86400000, start = 1e12;
    assert.equal(await ensurePersistent({storage: refusing, now: start, remind}), false);
    assert.equal(reminders.length, 0, 'never on the first days of use');
    await ensurePersistent({storage: refusing, now: start + 5 * day, remind});
    assert.equal(reminders.length, 1);
    await ensurePersistent({storage: refusing, now: start + 20 * day, remind});
    assert.equal(reminders.length, 1, 'at most monthly');
    await ensurePersistent({storage: refusing, now: start + 36 * day, remind});
    assert.equal(reminders.length, 2);
    noteBackup(start + 70 * day);
    await ensurePersistent({storage: refusing, now: start + 75 * day, remind});
    assert.equal(reminders.length, 2, 'a recent backup suppresses the reminder');
    assert.equal(await ensurePersistent({storage: {persisted: async () => false, persist: async () => true}, remind}), true);
  } finally { delete globalThis.localStorage; }
});
