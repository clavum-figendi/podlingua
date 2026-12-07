import {readFile, readdir, cp, rm, writeFile, stat, copyFile} from 'node:fs/promises';
// Stages dist/ as the committed GitHub Pages output in docs/.
// Tabs opened before a deploy still reference the previous build's hashed chunks and workers, which are
// loaded on demand. Assets of the last KEEP releases are therefore carried over (they are not part of the
// offline manifest), and docs/releases.json records which files belong to which release.
const KEEP = 2;
await stat('dist/index.html');
const html = await readFile('dist/index.html', 'utf8');
if (!html.includes('/podlingua/assets/')) throw new Error('Build is missing the GitHub Pages project base path');
const list = async dir => { try { return await readdir(dir); } catch (error) { if (error.code === 'ENOENT') return []; throw error; } };
const current = (await list('dist/assets')).sort();
let history = [];
try { history = JSON.parse(await readFile('docs/releases.json', 'utf8')).releases ?? []; }
catch { const previous = await list('docs/assets'); if (previous.length) history = [{files: previous.sort()}]; }
const kept = history.slice(0, KEEP);
const carried = [...new Set(kept.flatMap(r => r.files))].filter(f => !current.includes(f));
const backup = 'dist/.previous-assets';
await rm(backup, {recursive: true, force: true});
await cp('dist/assets', backup, {recursive: true});
for (const file of carried) { try { await copyFile(`docs/assets/${file}`, `${backup}/${file}`); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
await rm('docs', {recursive: true, force: true});
await cp('dist', 'docs', {recursive: true, filter: source => !source.includes('.previous-assets')});
await cp(backup, 'docs/assets', {recursive: true});
await rm(backup, {recursive: true, force: true});
const stillPresent = (await list('docs/assets')).filter(f => carried.includes(f));
await writeFile('docs/releases.json', JSON.stringify({releases: [{files: current}, ...kept].slice(0, KEEP + 1)}, null, 1) + '\n');
await writeFile('docs/.nojekyll', '');
console.log(`Staged Vite build in docs/ (${current.length} assets) and kept ${stillPresent.length} assets of the previous ${kept.length} release(s) for open tabs. Commit this output with its matching source.`);
