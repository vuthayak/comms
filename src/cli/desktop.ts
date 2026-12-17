/** A separate, loopback-only device manager. No desktop route is mounted on a hub. */
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { LIMITS } from '../protocol.ts';
import { readAsset } from '../runtime.ts';
import { launchPage, stopCurrentService } from './service.ts';
import { parse, UsageError } from './client.ts';
import type { CliIo } from './client.ts';
import { closeDesktopTasks, desktopRequest } from './desktop-api.ts';
import { ActionSchema } from './desktop-protocol.ts';
import type { Dispatcher } from './desktop-api.ts';
import type { RequestAction } from './desktop-protocol.ts';

const types = {
  'desktop.html': 'text/html; charset=utf-8',
  'desktop.js': 'text/javascript; charset=utf-8',
  'desktop.css': 'text/css; charset=utf-8',
  'dashboard.css': 'text/css; charset=utf-8',
  'dm-sans.woff2': 'font/woff2',
  'mark.svg': 'image/svg+xml',
  'licenses.txt': 'text/plain; charset=utf-8',
};

async function assets() {
  const dev = import.meta.url.endsWith('.ts') ? await (await import('../hub/dashboard-build.ts')).buildDashboard() : null;
  const files = new Map<string, { body: Buffer; type: string }>();
  for (const name of Object.keys(types) as (keyof typeof types)[]) {
    const body = dev ? dev[name] : readAsset(name);
    files.set(name === 'desktop.html' ? '/' : '/' + name, { body, type: types[name] });
  }
  return files;
}

// Allow even a fully JSON-escaped message and its surrounding action.
const bodyLimit = 6 * LIMITS.body + 8192;
const LAUNCH_MS = 30_000;
const MAX_LAUNCHES = 16;
const RequestSchema = z.strictObject({ action: ActionSchema, revision: z.string().max(64) });
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export async function startDesktop(run: RequestAction, port = 0, options: { firstLink?: boolean } = {}) {
  const files = await assets();
  const key = randomBytes(32).toString('base64url');
  const bearer = Buffer.from('Bearer ' + key);
  // Only one-use, short-lived codes ever reach an OS opener's arguments or a
  // window that embeds the manager. Each opens the manager once.
  const launches = new Map<string, number>();
  const mintCode = () => {
    const now = Date.now();
    for (const [code, until] of launches) if (until <= now) launches.delete(code);
    if (launches.size >= MAX_LAUNCHES) throw new Error('Too many unopened links. Try again in a minute.');
    const code = randomBytes(32).toString('base64url');
    launches.set(code, now + LAUNCH_MS);
    return code;
  };
  const claim = (supplied: Buffer) => {
    let found: string | null = null;
    for (const code of launches.keys()) {
      if (timingSafeEqual(supplied, Buffer.from('Bearer ' + code))) found = code;
    }
    if (!found) return false;
    const until = launches.get(found)!;
    launches.delete(found);
    return Date.now() < until;
  };
  // The background service mints a link per open instead.
  const launch = options.firstLink === false ? '' : mintCode();
  let origin = '';
  let busy = false;
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-security-policy', csp);
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('cross-origin-resource-policy', 'same-origin');
    const reply = (code: number, data: object) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };
    const deny = () => reply(403, { error: 'Open your private desktop link.' });
    if (!origin || 'http://' + req.headers.host !== origin) return deny();
    if (req.method === 'GET') {
      const asset = files.get(req.url!);
      if (!asset) return reply(404, { error: 'Not found' });
      res.writeHead(200, { 'content-type': asset.type });
      res.end(asset.body);
      return;
    }
    const supplied = Buffer.from(req.headers.authorization ?? '');
    if (req.method !== 'POST' || req.headers.origin !== origin ||
        req.headers['content-type'] !== 'application/json' || supplied.length !== bearer.length) return deny();
    if (req.url === '/claim') {
      if (!claim(supplied)) return deny();
      return reply(200, { key });
    }
    if (req.url !== '/action' || !timingSafeEqual(supplied, bearer)) return deny();
    const chunks: Buffer[] = [];
    let bytes = 0;
    let data: unknown;
    try {
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > bodyLimit + 6 * 48000) return reply(413, { error: 'Request too large' });
        chunks.push(chunk);
      }
      data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return reply(400, { error: 'Invalid request' });
    }
    const request = RequestSchema.safeParse(data);
    if (bytes > bodyLimit && request.data?.action.type !== 'runTask') return reply(413, { error: 'Request too large' });
    if (!request.success) return reply(400, { error: 'Invalid action or fields.' });
    const mutation = !['status', 'overview', 'routing', 'tasks', 'decisions', 'service'].includes(request.data.action.type);
    if (mutation && busy) return reply(409, { error: 'Another change is in progress. Please try again.' });
    if (mutation) busy = true;
    try {
      const result = await run(request.data.action, request.data.revision);
      // Stopping the service from its own manager: answer first, then shut down.
      if ('closing' in result && result.closing === true) {
        // 'close' also fires when the page goes away before the answer arrives.
        res.once('close', () => stopCurrentService());
      }
      reply(200, result);
    } catch (error) {
      reply(400, { error: error instanceof Error ? error.message : 'Operation failed.' });
    } finally {
      if (mutation) busy = false;
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Unable to bind desktop manager.');
  origin = 'http://127.0.0.1:' + addr.port;
  return {
    url: origin + '/#key=' + key,
    launch: origin + '/#launch=' + launch,
    /** A fresh one-use link that opens the manager once, within 30 seconds. */
    mint: () => origin + '/#launch=' + mintCode(),
    close: () => new Promise<void>(resolve => {
      closeDesktopTasks();
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

/** The system's own opener, by absolute path, so nothing earlier on PATH stands in for it. */
function opener(page: string): [string, string[]] {
  if (process.platform === 'darwin') return ['/usr/bin/open', [page]];
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot && isAbsolute(process.env.SystemRoot) ? process.env.SystemRoot : 'C:\\Windows';
    return [join(root, 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', page]];
  }
  // Desktop Linux puts xdg-open in one of these; PATH is the last resort.
  const found = ['/usr/bin/xdg-open', '/usr/local/bin/xdg-open', '/bin/xdg-open'].find(p => existsSync(p));
  return [found ?? 'xdg-open', [page]];
}

/**
 * Open a one-use link in the browser; onFail runs when that fails. Other
 * accounts on this computer can read a process's arguments, so the opener
 * gets a private page that forwards to the link, never the link itself.
 */
export function openInBrowser(link: string, onFail: () => void): void {
  let page: string;
  try {
    page = launchPage(link);
  } catch {
    return onFail();
  }
  const [command, args] = opener(page);
  const child = spawn(command as string, args as string[], { stdio: 'ignore', windowsHide: true });
  child.on('error', onFail);
  child.on('exit', code => { if (code) onFail(); });
  child.unref();
}

export async function desktop(args: string[], io: CliIo, dispatch: Dispatcher): Promise<number> {
  const { values, positionals } = parse(args, { port: { type: 'string' }, 'no-open': { type: 'boolean' } });
  const port = values.port ?? '0';
  if (positionals.length || !/^\d+$/.test(port) || Number(port) > 65535) {
    throw new UsageError('Usage: comms desktop [--port <0–65535>] [--no-open]');
  }
  const app = await startDesktop((action, rev) => desktopRequest(dispatch, action, rev), Number(port));
  io.out('Private desktop link for this computer. Keep it to yourself.');
  io.out(app.url);
  io.out('Press Ctrl-C to close the manager. Your hosted hubs will keep running.');
  if (!values['no-open']) openInBrowser(app.launch, () => io.err('Open the private link above in your browser.'));
  await new Promise<void>(resolve => {
    const stop = () => {
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
      void app.close().then(resolve);
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  });
  return 0;
}
