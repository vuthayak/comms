import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createConnection, createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HubClient } from '../src/client.ts';
import { runCli } from '../src/cli/main.ts';
import {
  createHealth, ensureService, launchPage, loginArgv, shortSocketDir, stopService, loginEnabled, loginItem, serviceDir, serviceEnv, serviceStatus, setLogin,
} from '../src/cli/service.ts';
import type { LoginHost, ServiceStatus } from '../src/cli/service.ts';
import { saveConfig, switchWorkspace } from '../src/config.ts';
import { startHub } from '../src/hub/server.ts';

const unix = process.platform !== 'win32';
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (test: () => boolean | Promise<boolean>, ms = 8000) => {
  const end = Date.now() + ms;
  while (!(await test())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 50));
  }
};

async function cli(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { out: l => out.push(l), err: l => err.push(l), stdin: async () => '', interactive: false });
  return { code, out, err };
}

let home: string;
const started = new Set<number>();

beforeEach(() => {
  // A short path keeps the control socket within Unix limits.
  home = mkdtempSync(join(tmpdir(), 'cs-'));
  for (const name of ['COMMS_CONFIG', 'COMMS_URL', 'COMMS_TOKEN', 'COMMS_AUTO_ANSWER', 'COMMS_SHARE_WORK', 'CODEX_HOME',
    'CLAUDE_CONFIG_DIR', 'COMMS_CLAUDE_BIN', 'XDG_CONFIG_HOME', 'APPDATA']) vi.stubEnv(name, undefined);
  vi.stubEnv('COMMS_HOME', join(home, 'c'));
  vi.stubEnv('HOME', home);
});

afterEach(async () => {
  await cli('service', 'stop').catch(() => undefined);
  for (const pid of started) if (alive(pid)) process.kill(pid, 'SIGKILL');
  started.clear();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

async function start(): Promise<ServiceStatus> {
  const status = await ensureService();
  if (status.pid) started.add(status.pid);
  return status;
}

describe('the background service', () => {
  it('runs once per home, starts and stops cleanly, and keeps its control files private', async () => {
    expect(await serviceStatus()).toMatchObject({ running: false, online: false, workspace: null, pending: 0, login: false, state: 'stopped' });

    const [a, b] = await Promise.all([start(), start()]);
    expect(a.running).toBe(true);
    expect(b.pid).toBe(a.pid);
    const again = await start();
    expect(again.pid).toBe(a.pid);
    expect(again.since).toBe(a.since);

    const status = await cli('service', 'status', '--json');
    expect(status.code).toBe(0);
    const json = JSON.parse(status.out[0]!) as ServiceStatus;
    expect(json).toMatchObject({ running: true, online: false, workspace: null, pending: 0, login: false, pid: a.pid, state: 'no-workspace' });

    const dir = serviceDir();
    if (unix) {
      expect(lstatSync(dir).mode & 0o777).toBe(0o700);
      expect(lstatSync(join(dir, 'service.key')).mode & 0o777).toBe(0o600);
      expect(lstatSync(join(dir, 'control.sock')).isSocket()).toBe(true);
    }
    // The key never appears in what the service reports.
    const key = readFileSync(join(dir, 'service.key'), 'utf8').trim();
    expect(status.out.join('')).not.toContain(key);

    const stop = await cli('service', 'stop', '--json');
    expect(JSON.parse(stop.out[0]!)).toEqual({ stopped: true });
    await until(() => !alive(a.pid!));
    expect(existsSync(join(dir, 'service.key'))).toBe(false);
    expect(existsSync(join(dir, 'control.sock'))).toBe(false);
    expect(JSON.parse((await cli('service', 'stop', '--json')).out[0]!)).toEqual({ stopped: false });
  }, 60_000);

  it('refuses requests without the key, and a client trusts no answer without it', async () => {
    const { pid } = await start();
    const addr = join(serviceDir(), 'control.sock');
    const raw = (line: string) => new Promise<string>((resolve, reject) => {
      const socket = createConnection(addr, () => socket.write(line + '\n'));
      let text = '';
      socket.setEncoding('utf8').on('data', (c: string) => { text += c; }).on('end', () => resolve(text)).on('error', reject);
    });
    const nonce = randomBytes(32).toString('base64url');
    const wrong = createHmac('sha256', randomBytes(32)).update(['request', 'stop', nonce].join('\n')).digest('hex');
    expect(JSON.parse(await raw(JSON.stringify({ op: 'stop', nonce, mac: wrong })))).toEqual({ error: 'not allowed' });
    expect(JSON.parse(await raw('{"op":"status"}'))).toEqual({ error: 'not allowed' });
    expect(JSON.parse(await raw('not json'))).toEqual({ error: 'invalid' });
    expect(alive(pid!)).toBe(true);
    expect((await serviceStatus()).pid).toBe(pid);

    // Something else answering at the address cannot pass itself off as the service.
    await cli('service', 'stop');
    await until(() => !alive(pid!));
    writeFileSync(join(serviceDir(), 'service.key'), randomBytes(32).toString('base64url'), { mode: 0o600 });
    const impostor = createServer(socket => socket.resume().end(JSON.stringify({ body: '{"running":true}', mac: '00' }) + '\n'));
    await new Promise<void>(r => impostor.listen(addr, r));
    try {
      await expect(serviceStatus()).rejects.toThrow('did not answer correctly');
    } finally {
      await new Promise<void>(r => impostor.close(() => r()));
    }
  }, 60_000);

  it.runIf(unix)('replaces a socket left by a crash, and refuses a folder others can read', async () => {
    const dir = serviceDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const addr = join(dir, 'control.sock');
    const dead = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(addr)}, () => process.kill(process.pid, 'SIGKILL'))`]);
    await new Promise(r => dead.once('exit', r));
    expect(lstatSync(addr).isSocket()).toBe(true);
    writeFileSync(join(dir, 'service.key'), randomBytes(32).toString('base64url'), { mode: 0o600 });

    const status = await start();
    expect(status.running).toBe(true);
    await cli('service', 'stop');
    await until(() => !alive(status.pid!));

    chmodSync(dir, 0o755);
    await expect(serviceStatus()).rejects.toThrow('owner-only');
    chmodSync(dir, 0o700);
  }, 60_000);

  it.runIf(unix)('steps aside when another service takes its place', async () => {
    const first = await start();
    // Simulate a start that lost a race: the first service's files are replaced.
    rmSync(join(serviceDir(), 'control.sock'));
    rmSync(join(serviceDir(), 'service.key'));
    const second = await start();
    expect(second.pid).not.toBe(first.pid);
    await until(() => !alive(first.pid!));
    expect((await serviceStatus()).pid).toBe(second.pid);
  }, 60_000);

  it.runIf(unix)('listens somewhere short and private when COMMS_HOME is a long path', async () => {
    const deep = join(home, 'a-rather-long-folder-name-for-a-test-results-directory', 'and-another-level', 'comms-home');
    vi.stubEnv('COMMS_HOME', deep);
    const status = await start();
    expect(status.running).toBe(true);
    expect(existsSync(join(serviceDir(), 'control.sock'))).toBe(false);
    const short = shortSocketDir();
    expect(lstatSync(short).mode & 0o777).toBe(0o700);
    expect((await serviceStatus()).pid).toBe(status.pid);
    expect(JSON.parse((await cli('service', 'stop', '--json')).out[0]!)).toEqual({ stopped: true });
    await until(() => !alive(status.pid!));

    // The short folder must be this user's alone.
    const base = mkdtempSync(join(tmpdir(), 'sb-'));
    try {
      mkdirSync(join(base, 'comms-' + process.getuid!()), { mode: 0o755 });
      chmodSync(join(base, 'comms-' + process.getuid!()), 0o755);
      expect(() => shortSocketDir(base)).toThrow('only you can open');
      rmSync(join(base, 'comms-' + process.getuid!()), { recursive: true });
      mkdirSync(join(base, 'elsewhere'), { mode: 0o700 });
      symlinkSync(join(base, 'elsewhere'), join(base, 'comms-' + process.getuid!()));
      expect(() => shortSocketDir(base)).toThrow('only you can open');
      rmSync(join(base, 'comms-' + process.getuid!()));
      expect(shortSocketDir(base)).toBe(join(base, 'comms-' + process.getuid!()));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 60_000);

  it('answers status and opens even while the hub hangs', async () => {
    const hang = createHttpServer(() => { /* never answers */ });
    await new Promise<void>(r => hang.listen(0, '127.0.0.1', r));
    try {
      saveConfig({ url: 'http://127.0.0.1:' + (hang.address() as AddressInfo).port, token: 'tok_hanging_hub' }, process.env, 'slow');
      const begun = Date.now();
      const run = await cli('service', 'start', '--json');
      expect(run.code).toBe(0);
      const status = JSON.parse(run.out[0]!) as ServiceStatus;
      if (status.pid) started.add(status.pid);
      expect(status).toMatchObject({ running: true, online: false, workspace: 'slow' });
      const opened = await cli('service', 'open', '--no-open', '--json');
      expect(opened.code).toBe(0);
      expect(JSON.parse(opened.out[0]!).url).toMatch(/#launch=/);
      expect(Date.now() - begun).toBeLessThan(10_000);
    } finally {
      hang.closeAllConnections();
      hang.close();
    }
  }, 60_000);

  it('only stops the service a caller meant', async () => {
    const status = await start();
    expect(await stopService('2000-01-01T00:00:00.000Z')).toBe(false);
    expect(alive(status.pid!)).toBe(true);
    expect(await stopService(status.since!)).toBe(true);
    await until(() => !alive(status.pid!));
  }, 60_000);

  it('hands the browser a private page instead of putting the link in a process list', () => {
    const link = 'http://127.0.0.1:4321/#launch=' + 'a'.repeat(43);
    const page = launchPage(link);
    expect(page.startsWith(serviceDir())).toBe(true);
    expect(page).not.toContain('launch=');
    if (unix) expect(lstatSync(page).mode & 0o777).toBe(0o600);
    expect(readFileSync(page, 'utf8')).toContain(`content="0;url=${link}"`);
    const routing = launchPage(link + '&page=routing');
    expect(readFileSync(routing, 'utf8')).toContain(`content="0;url=${link}&amp;page=routing"`);
    const code = 'a'.repeat(43);
    for (const bad of [
      'https://127.0.0.1:4321/#launch=' + code, 'http://example.com/#launch=' + code,
      'http://127.0.0.1:4321/#key=' + code, 'http://127.0.0.1:4321/#launch="><script>',
      'http://127.0.0.1/#launch=' + code, 'http://user:pw@127.0.0.1:4321/#launch=' + code, 'http://me@127.0.0.1:4321/#launch=' + code,
      'http://127.0.0.1:4321/other#launch=' + code, 'http://127.0.0.1:4321/?x=1#launch=' + code,
      'http://127.0.0.1:4321/#launch=' + code + '&page=other', 'http://127.0.0.1:4321/#launch=' + code + '&page=routing&x',
    ]) {
      expect(() => launchPage(bad), bad).toThrow('Not a manager link');
    }
  });

  it('opens the manager with one-use links only', async () => {
    await start();
    const first = await cli('service', 'open', '--no-open', '--json');
    const second = await cli('service', 'open', '--no-open', '--json');
    const a = new URL(JSON.parse(first.out[0]!).url);
    const b = new URL(JSON.parse(second.out[0]!).url);
    expect(a.hostname).toBe('127.0.0.1');
    expect(a.hash).toMatch(/^#launch=[\w-]{43}$/);
    expect(b.hash).not.toBe(a.hash);
    const routed = new URL(JSON.parse((await cli('service', 'open', '--routing', '--no-open', '--json')).out[0]!).url);
    expect(routed.hash).toMatch(/^#launch=[\w-]{43}&page=routing$/);
    expect((await cli('service', 'status', '--routing')).code).toBe(2);
    const claim = (link: URL) => fetch(link.origin + '/claim', {
      method: 'POST', headers: { authorization: 'Bearer ' + link.hash.slice(8), origin: link.origin, 'content-type': 'application/json' },
    });
    const claimed = await claim(a);
    expect(claimed.status).toBe(200);
    const { key } = await claimed.json() as { key: string };
    expect(key).toMatch(/^[\w-]{43}$/);
    expect((await claim(a)).status).toBe(403);
    expect((await claim(b)).status).toBe(200);
    // The manager's own key never reaches the command line.
    expect(first.out.join('') + second.out.join('')).not.toContain(key);
  }, 60_000);

  it('reports the active login online with what waits for you, without a pinned login from the shell', async () => {
    const hub = await startHub({ dataDir: join(home, 'hub'), port: 0 });
    try {
      const admin = new HubClient({ url: hub.url, token: hub.adminToken });
      const { token } = await admin.adminCreateUser({ name: 'ann' });
      const { token: jayToken } = await admin.adminCreateUser({ name: 'jay' });
      const jay = new HubClient({ url: hub.url, token: jayToken });
      const session = await jay.registerSession({ key: 'k', label: 'web', agent: 'tester' });
      await jay.tell({ from: session.id, person: 'ann', body: 'The orders API now paginates.' });
      saveConfig({ url: hub.url, token }, process.env, 'team');
      // A login pinned in this shell must not follow the service into the background.
      vi.stubEnv('COMMS_URL', 'http://127.0.0.1:1');
      vi.stubEnv('COMMS_TOKEN', 'pinned-not-for-the-service');

      await start();
      await until(async () => (await serviceStatus()).online);
      expect(await serviceStatus()).toMatchObject({ running: true, online: true, state: 'online', workspace: 'team', user: 'ann', pending: 1, url: hub.url });
    } finally {
      await hub.close();
    }
  }, 60_000);
});

describe('health', () => {
  it('tells offline from signed out, backs off, and follows a changed login right away', async () => {
    const hub = await startHub({ dataDir: join(home, 'hub'), port: 0 });
    const admin = new HubClient({ url: hub.url, token: hub.adminToken });
    const { token } = await admin.adminCreateUser({ name: 'ann' });
    saveConfig({ url: hub.url, token }, process.env, 'team');
    saveConfig({ url: 'http://127.0.0.1:9', token: 'tok_unreachable' }, process.env, 'gone');
    switchWorkspace('team');
    let changes = 0;
    const health = createHealth(() => changes++, { healthyMs: 60_000, firstRetryMs: 100, maxRetryMs: 400 });
    try {
      await health.check();
      expect(health.current()).toMatchObject({ state: 'online', online: true, user: 'ann', workspace: 'team' });

      switchWorkspace('gone');
      await health.refresh();
      const offline = health.current();
      expect(offline).toMatchObject({ state: 'offline', online: false, workspace: 'gone', user: null });
      expect(offline.retryAt).not.toBeNull();
      // Retries keep going on their own, a little slower each time, up to the cap.
      const checked = offline.checkedAt;
      await until(() => health.current().checkedAt !== checked, 3000);

      switchWorkspace('team');
      await health.refresh();
      expect(health.current()).toMatchObject({ state: 'online', retryAt: null });

      await admin.adminRotateToken('ann');
      await health.check();
      expect(health.current()).toMatchObject({ state: 'signed-out', online: false, retryAt: null });
      expect(health.current().error).toContain('no longer works');
      expect(changes).toBeGreaterThanOrEqual(4);
    } finally {
      health.stop();
      await hub.close();
    }
  }, 30_000);

  it('notices a hub this computer stopped, never starts it again, and never sends its login to whatever took its port', async () => {
    const { manageHosted, hostedConfig } = await import('../src/cli/local.ts');
    const running = await manageHosted('mine', 'start', { owner: { name: 'me' } });
    expect(running.state).toBe('running');
    const login = hostedConfig('mine')!;
    saveConfig(login, process.env, 'mine');
    const health = createHealth(() => {}, { healthyMs: 60_000, firstRetryMs: 100, maxRetryMs: 200 });
    const seen: string[] = [];
    const squatter = createHttpServer((req, res) => {
      seen.push(req.headers.authorization ?? '(none)');
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"user":{"name":"me"}}');
    });
    try {
      await health.check();
      expect(health.current()).toMatchObject({ state: 'online', user: 'me' });

      await manageHosted('mine', 'stop');
      await new Promise<void>(r => squatter.listen(Number(new URL(login.url).port), '127.0.0.1', r));
      await health.check();
      expect(health.current()).toMatchObject({ state: 'hub-stopped', online: false, retryAt: null });
      await health.check();
      expect(health.current().state).toBe('hub-stopped');
      expect(seen).toEqual([]);
      expect((await manageHosted('mine', 'status')).state).toBe('stopped');
    } finally {
      health.stop();
      squatter.close();
      await manageHosted('mine', 'stop');
    }
  }, 60_000);

  it('never sends another account\'s login to a stopped hub\'s port either', async () => {
    const { manageHosted, hostedConfig } = await import('../src/cli/local.ts');
    await manageHosted('mine', 'start', { owner: { name: 'me' } });
    const owner = hostedConfig('mine')!;
    // Signed in as someone else to the same hub.
    saveConfig({ url: owner.url, token: 'tok_a_different_account' }, process.env, 'guest');
    await manageHosted('mine', 'stop');
    const seen: string[] = [];
    const squatter = createHttpServer((req, res) => { seen.push(req.headers.authorization ?? ''); res.end('{}'); });
    await new Promise<void>(r => squatter.listen(Number(new URL(owner.url).port), '127.0.0.1', r));
    const health = createHealth(() => {}, { healthyMs: 60_000 });
    try {
      await health.check();
      expect(health.current()).toMatchObject({ state: 'hub-stopped', workspace: 'guest' });
      expect(seen).toEqual([]);
    } finally {
      health.stop();
      squatter.close();
    }
  }, 60_000);

  it('drops a slow answer for a workspace you switched away from, and checks the new one', async () => {
    const hub = await startHub({ dataDir: join(home, 'hub'), port: 0 });
    const admin = new HubClient({ url: hub.url, token: hub.adminToken });
    const { token } = await admin.adminCreateUser({ name: 'ann' });
    let answer: () => void = () => {};
    const slow = createHttpServer((_req, res) => {
      answer = () => res.writeHead(200, { 'content-type': 'application/json' })
        .end('{"user":{"name":"old","displayName":null,"role":"member","createdAt":"2026-01-01T00:00:00.000Z"},"pending":7}');
    });
    await new Promise<void>(r => slow.listen(0, '127.0.0.1', r));
    const slowUrl = 'http://127.0.0.1:' + (slow.address() as AddressInfo).port;
    saveConfig({ url: hub.url, token }, process.env, 'team');
    saveConfig({ url: slowUrl, token: 'tok_slow_workspace' }, process.env, 'old');
    const health = createHealth(() => {}, { healthyMs: 60_000 });
    try {
      const first = health.check();
      await until(() => answer.toString() !== '() => {}', 3000);
      switchWorkspace('team');
      void health.check();
      answer();
      await first;
      await until(() => health.current().workspace === 'team');
      expect(health.current()).toMatchObject({ state: 'online', workspace: 'team', user: 'ann', pending: 0 });
    } finally {
      health.stop();
      slow.closeAllConnections();
      slow.close();
      await hub.close();
    }
  }, 30_000);
});

describe('starting at login', () => {
  const host = (platform: NodeJS.Platform, argv: string[], env: NodeJS.ProcessEnv = {}): LoginHost =>
    ({ platform, home, env: { PATH: '/usr/bin:/bin', ...env }, argv });

  it('writes a LaunchAgent that runs the service, escaped, with no credentials', () => {
    const h = host('darwin', ['/Apps/Node & Co/node', '/opt/comms/<main>.js', 'service', 'start'], { COMMS_TOKEN: 'secret-token', COMMS_HOME: '/x/"home"' });
    const item = loginItem(h);
    expect(item.path).toMatch(/Library\/LaunchAgents\/comms\.service\.[0-9a-f]{12}\.plist$/);
    expect(item.content).toContain('<string>/Apps/Node &amp; Co/node</string>');
    expect(item.content).toContain('<string>/opt/comms/&lt;main&gt;.js</string>');
    expect(item.content).toContain('<key>COMMS_HOME</key><string>/x/&quot;home&quot;</string>');
    expect(item.content).toContain('<key>PATH</key><string>/usr/bin:/bin</string>');
    expect(item.content).toContain('<key>RunAtLoad</key><true/>');
    expect(item.content).not.toContain('secret-token');
    expect(loginItem(host('darwin', ['x'])).path).toMatch(/comms\.service\.plist$/);
  });

  it('opens the menu bar app at login when running from its bundle', () => {
    const app = join(home, 'Comms.app', 'Contents');
    mkdirSync(join(app, 'Resources'), { recursive: true });
    mkdirSync(join(app, 'MacOS'));
    const exe = join(app, 'Resources', 'comms');
    expect(loginArgv({ command: exe, args: ['service', 'start'] }, true, 'darwin')).toEqual([exe, 'service', 'start']);
    writeFileSync(join(app, 'MacOS', 'Comms'), '');
    expect(loginArgv({ command: exe, args: ['service', 'start'] }, true, 'darwin')).toEqual([join(app, 'MacOS', 'Comms'), '--background']);
    expect(loginArgv({ command: exe, args: ['service', 'start'] }, false, 'darwin')).toEqual([exe, 'service', 'start']);
    expect(loginArgv({ command: exe, args: ['service', 'start'] }, true, 'linux')).toEqual([exe, 'service', 'start']);
  });

  it('quotes a Linux autostart entry so every argument comes back intact', () => {
    const tricky = ['/opt/my node/node', '/a/b"c$d`e\\f%g.js', 'service', 'start'];
    const item = loginItem(host('linux', tricky, { XDG_CONFIG_HOME: join(home, 'cfg'), COMMS_HOME: '/h me' }));
    expect(item.path).toBe(join(home, 'cfg', 'autostart', item.path.split('/').at(-1)!));
    const exec = item.content.split('\n').find(l => l.startsWith('Exec='))!.slice(5);
    // Undo the string escape, then the field codes, then the argument quoting, as a desktop session does.
    const unescaped = exec.replace(/\\\\/g, '\\').replace(/%%/g, '%');
    const args = [...unescaped.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(m => m[1]!.replace(/\\(.)/g, '$1'));
    expect(args).toEqual(['env', 'COMMS_HOME=/h me', ...tricky]);
    expect(() => loginItem(host('linux', ['/bad\npath']))).toThrow('control character');
  });

  it('refuses a Linux program path env would read as a setting', () => {
    expect(() => loginItem(host('linux', ['/opt/a=b/node', 'x'], { COMMS_HOME: '/h' }))).toThrow('"="');
    expect(loginItem(host('linux', ['/opt/a=b/node', 'x'])).content).toContain('Exec="/opt/a=b/node" "x"');
  });

  it('refuses Windows paths cmd.exe cannot quote safely', () => {
    expect(loginItem(host('win32', ['C:\\tools\\', 'x'], { APPDATA: 'C:\\x' })).content).toContain('"C:\\tools\\\\" "x"');
    const ok = loginItem(host('win32', ['C:\\Program Files\\comms\\comms.exe', 'service', 'start'], { APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }));
    expect(ok.path).toContain(join('Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'));
    expect(ok.content).toContain('"C:\\Program Files\\comms\\comms.exe" "service" "start"');
    expect(ok.content.split('\r\n')[0]).toBe('@echo off');
    for (const bad of ['C:\\100%\\comms.exe', 'C:\\a"b\\comms.exe', 'C:\\a!b\\comms.exe', 'C:\\a^b\\comms.exe']) {
      expect(() => loginItem(host('win32', [bad, 'service', 'start'], { APPDATA: 'C:\\x' }))).toThrow('Cannot start comms at login');
    }
  });

  it('will not start a copy of the app macOS is running from a temporary place', () => {
    const h = host('darwin', ['/private/var/folders/x/AppTranslocation/ABC/d/Comms.app/Contents/MacOS/Comms', '--background']);
    expect(() => setLogin(true, h)).toThrow('Applications folder');
    expect(existsSync(loginItem(h).path)).toBe(false);
    expect(setLogin(false, h)).toBe(false);
  });

  it('turns on and off, and never overwrites or removes an entry it did not write', () => {
    const h = host(process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
      ['/usr/local/bin/comms', 'service', 'start'], { APPDATA: join(home, 'appdata') });
    const { path } = loginItem(h);
    expect(loginEnabled(h)).toBe(false);
    expect(setLogin(true, h)).toBe(true);
    expect(loginEnabled(h)).toBe(true);
    if (unix) expect(lstatSync(path).mode & 0o077).toBe(0);
    expect(setLogin(true, h)).toBe(true);
    expect(setLogin(false, h)).toBe(false);
    expect(existsSync(path)).toBe(false);
    expect(setLogin(false, h)).toBe(false);

    writeFileSync(path, 'someone else\'s login item, mentioning Added by comms service login in passing');
    expect(loginEnabled(h)).toBe(false);
    expect(() => setLogin(true, h)).toThrow('did not create');
    expect(() => setLogin(false, h)).toThrow('did not create');
    expect(readFileSync(path, 'utf8')).toContain('someone else\'s login item');
    rmSync(path);

    if (unix) {
      const target = join(home, 'elsewhere');
      writeFileSync(target, loginItem(h).content);
      symlinkSync(target, path);
      expect(loginEnabled(h)).toBe(false);
      expect(() => setLogin(true, h)).toThrow('did not create');
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
    }
  });

  it('keeps a pinned login, admin token and Node options out of the service environment', () => {
    const env = serviceEnv({
      HOME: '/h', PATH: '/bin', COMMS_HOME: '/c', COMMS_URL: 'http://x', COMMS_TOKEN: 't', COMMS_ADMIN_TOKEN: 'a',
      COMMS_CODEX_LOGIN: 'l', NODE_OPTIONS: '--require=/evil.js', CLAUDE_CODE_SESSION_ID: 's', DISPLAY: ':0',
      XDG_RUNTIME_DIR: '/run/user/1', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x', SystemRoot: 'C:\\Windows', LC_ALL: 'C',
    });
    expect(env).toEqual({
      HOME: '/h', PATH: '/bin', COMMS_HOME: '/c', DISPLAY: ':0', XDG_RUNTIME_DIR: '/run/user/1',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x', SystemRoot: 'C:\\Windows', LC_ALL: 'C',
    });
  });
});
