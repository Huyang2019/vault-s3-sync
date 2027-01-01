import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

const licenses = await Promise.all([
  readFile('LICENSE-aws4fetch.txt', 'utf8'),
  readFile('LICENSE-spark-md5.txt', 'utf8'),
  readFile('node_modules/@noble/ciphers/LICENSE', 'utf8'),
]);
// Obsidian downloads main.js directly, so the bundled dependencies' notices travel with it.
const notices = licenses.map(license => license.trimEnd().split(/\r?\n/)
  .map(line => `// ${line}`).join('\n')).join('\n\n');

await build({
  loader: { '.css': 'text' },
  entryPoints: ['src/plugin.js'],
  bundle: true,
  platform: 'browser',
  target: 'es2020',
  format: 'cjs',
  external: ['obsidian', 'fs', 'crypto', 'http', 'os'],
  outfile: 'main.js',
  legalComments: 'inline',
  banner: { js: notices },
});
