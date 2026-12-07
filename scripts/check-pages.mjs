// Verifies that the committed GitHub Pages output (docs/) is exactly the build of the committed source:
// every file `npm run build` writes to dist/ must exist byte-for-byte in docs/. docs/ may additionally hold
// assets kept from the previous releases for open tabs (see stage-pages.mjs).
import {readdir, readFile} from 'node:fs/promises';
import {join, relative} from 'node:path';
const walk = async dir => (await Promise.all((await readdir(dir, {withFileTypes: true})).map(e => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))).flat();
const problems = [];
for (const file of await walk('dist')) {
  const path = relative('dist', file), built = await readFile(file);
  let staged;
  try { staged = await readFile(join('docs', path)); } catch { problems.push(`missing in docs/: ${path}`); continue; }
  if (!built.equals(staged)) problems.push(`differs from the build: ${path}`);
}
if (problems.length) {
  console.error(`docs/ does not match the source build (${problems.length} problem(s)). Run \`npm run build && npm run stage:pages\` and commit docs/ with the source.\n` + problems.slice(0, 40).join('\n'));
  process.exit(1);
}
console.log('docs/ matches the build of the committed source.');
