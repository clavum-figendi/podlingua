import {readFile, readdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
const lock = JSON.parse(await readFile('package-lock.json','utf8'));
const rows = [];
let output = 'PODLINGUA — THIRD-PARTY NOTICES\n\nGenerated from package-lock.json and installed distribution license files.\nIncludes runtime AND development/build/test dependencies; not every entry ships in the browser.\nRuntime model and external ONNX Runtime notices are in credits/ separately.\n\n';
// Optional packages are platform-specific builds (sharp, rolldown, emnapi…) and install differently on
// every machine. List them from the lockfile alone so the generated files, and therefore the hashed
// Pages build, are identical wherever `npm ci && npm run build` runs.
for (const [path, entry] of Object.entries(lock.packages).sort(([a], [b]) => a.localeCompare(b))) {
  if (!path.startsWith('node_modules/')) continue;
  if (entry.optional) {
    const name = path.slice(path.lastIndexOf('node_modules/') + 13);
    rows.push({name,version:entry.version,license:entry.license ?? 'See upstream',dev:Boolean(entry.dev),optional:true});
    output += `\n${'='.repeat(72)}\n${name} ${entry.version}\nLicense: ${JSON.stringify(entry.license ?? 'See upstream')}\nUsage: optional platform-specific build (${entry.dev ? 'development/build/test' : 'runtime or transitive'}); license text in the upstream package\n`;
    continue;
  }
  const manifest = JSON.parse(await readFile(join(path,'package.json'),'utf8'));
  rows.push({name:manifest.name,version:manifest.version,license:manifest.license ?? entry.license ?? 'See upstream',dev:Boolean(entry.dev),repository:manifest.repository});
  output += `\n${'='.repeat(72)}\n${manifest.name} ${manifest.version}\nLicense: ${JSON.stringify(manifest.license ?? entry.license ?? 'See upstream')}\nUsage: ${entry.dev ? 'development/build/test' : 'runtime or transitive dependency'}\nRepository: ${JSON.stringify(manifest.repository ?? '')}\n`;
  for (const filename of (await readdir(path)).sort().filter(n=>/^(LICEN[CS]E|COPYING|NOTICE|COPYRIGHT)(?:$|[. -])/i.test(n))) {
    try { output += `\n--- ${filename} ---\n${await readFile(join(path,filename),'utf8')}\n`; } catch { }
  }
}
// earshot's feature extraction, tokenizers and aligner are vendored as source (not installed from npm).
rows.push({name:'earshot (vendored source)',version:'src/vendor/earshot',license:'Apache-2.0',dev:false,repository:'https://github.com/rjwittams/earshot'});
output += `\n${'='.repeat(72)}\nearshot (vendored source in src/vendor/earshot, modified: see file headers)\nLicense: "Apache-2.0"\nUsage: runtime\n\n--- LICENSE ---\n${await readFile('src/vendor/earshot/LICENSE','utf8')}\n`;
await writeFile('public/THIRD_PARTY_NOTICES.txt',output);
await writeFile('public/dependency-inventory.json',JSON.stringify(rows,null,2)+'\n');
console.log(`Collected ${rows.length} dependency records and ${output.length} notice characters.`);
