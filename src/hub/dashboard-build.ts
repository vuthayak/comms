/** Build the browser client once. Only development and the build command need esbuild. */
import { build } from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

/** The single-file demo and installed bundles carry the same license notices. */
export function browserLicenses() {
  // motion-dom and motion-utils have the same notice as motion.
  const files = { '@fontsource-variable/dm-sans': 'LICENSE', lucide: 'LICENSE',
    motion: 'LICENSE.md', 'framer-motion': 'LICENSE.md', tslib: 'LICENSE.txt' };
  const notice = 'comms\nCopyright (C) 2026 Vishvah Uthayakumar\n\n' +
    'Licensed under the GNU Affero General Public License, version 3 or any later version. See LICENSE.\n\n';
  return [
    notice + readFileSync(new URL('../../LICENSE', import.meta.url), 'utf8'),
    ...Object.entries(files).map(([name, file]) =>
      readFileSync(join(dirname(require.resolve(name + '/package.json')), file), 'utf8')),
  ].join('\n\n');
}

export async function buildDashboard() {
  const root = new URL('../../ui/', import.meta.url);
  const bundle = async (entry: string) => Buffer.from((await build({
    entryPoints: [fileURLToPath(new URL(entry, root))],
    bundle: true, write: false, target: 'es2022', platform: 'browser', minify: true,
  })).outputFiles[0]!.contents);
  return {
    'index.html': readFileSync(new URL('index.html', root)),
    'dashboard.css': readFileSync(new URL('dashboard.css', root)),
    'dashboard.js': await bundle('index.ts'),
    'desktop.html': readFileSync(new URL('desktop.html', root)),
    'desktop.css': readFileSync(new URL('desktop.css', root)),
    'desktop.js': await bundle('desktop-client.ts'),
    'mark.svg': readFileSync(new URL('mark.svg', root)),
    'dm-sans.woff2': readFileSync(require.resolve('@fontsource-variable/dm-sans/files/dm-sans-latin-wght-normal.woff2')),
    'licenses.txt': Buffer.from(browserLicenses()),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = new URL('../../dist/ui/', import.meta.url);
  mkdirSync(dir, { recursive: true });
  for (const [name, data] of Object.entries(await buildDashboard())) writeFileSync(new URL(name, dir), data);
}
