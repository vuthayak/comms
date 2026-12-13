/**
 * Serve only the public UI bundle. No database contents, login state or tokens
 * are ever interpolated into the page. Production needs no frontend toolchain.
 */
import { readFileSync } from 'node:fs';

const types = {
  'index.html': 'text/html; charset=utf-8',
  'dashboard.js': 'text/javascript; charset=utf-8',
  'dashboard.css': 'text/css; charset=utf-8',
  'mark.svg': 'image/svg+xml',
  'dm-sans.woff2': 'font/woff2',
  'licenses.txt': 'text/plain; charset=utf-8',
};

const dev = import.meta.url.endsWith('.ts') ? await (await import('./dashboard-build.ts')).buildDashboard() : null;
export const dashboardAssets = (Object.keys(types) as (keyof typeof types)[]).map((name) => ({
  path: name === 'index.html' ? '/' : '/' + name,
  type: types[name],
  body: dev ? dev[name] : readFileSync(new URL('../ui/' + name, import.meta.url)),
}));
