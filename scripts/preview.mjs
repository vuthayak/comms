/** Build one offline file that contains only the simulated workspace and local UI assets. */
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
const require = createRequire(import.meta.url);
const file = path => readFileSync(new URL('../ui/' + path, import.meta.url), 'utf8');
const mark = 'data:image/svg+xml;base64,' + Buffer.from(file('mark.svg')).toString('base64');
const font = readFileSync(require.resolve('@fontsource-variable/dm-sans/files/dm-sans-latin-wght-normal.woff2'));
const licenses = ['@fontsource-variable/dm-sans', 'lucide']
  .map(name => readFileSync(require.resolve(name + '/LICENSE'), 'utf8')).join('\n\n');
const css = (file('dashboard.css') + file('desktop.css')).replace('/dm-sans.woff2', 'data:font/woff2;base64,' + font.toString('base64'));
const result = await build({ entryPoints: ['ui/preview.ts'], bundle: true, write: false, target: 'es2022', minify: true });
const js = result.outputFiles[0].text.replaceAll('/mark.svg', mark).replace(/<\/script/ig, '<\\/script');
const html = file('desktop.html').replace('/mark.svg', mark)
  .replace('<link rel="stylesheet" href="/dashboard.css">', '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; font-src data:; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; form-action \'none\'; base-uri \'none\'">')
  .replace('<link rel="stylesheet" href="/desktop.css">', () => '<style>' + css + '</style>')
  .replace('<script src="/desktop.js"></script>', () => '<script>' + js + '</script>');
const path = resolve(process.argv[2] || 'comms-preview.html');
writeFileSync(path, html + '\n<!--\n' + licenses.replaceAll('-->', '-- >') + '\n-->\n');
console.log('Open ' + path + ' in a browser. Preview changes stay in memory until reload.');
