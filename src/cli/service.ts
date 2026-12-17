/**
 * The background service: one detached process per COMMS_HOME that hosts the
 * desktop manager on loopback, watches the active login's health and can
 * start at login. It never starts a hosted hub and never changes network
 * sharing. Those stay explicit choices.
 *
 * Control is an owner-only socket in <COMMS_HOME>/service (in /tmp/comms-<uid>
 * when that path is too long for a socket), or a named pipe on Windows. Both sides prove they know the key in service.key, which is
 * rewritten at each start, without ever sending it. A process that grabs the
 * pipe name first learns nothing and cannot answer convincingly.
 */
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import type { Server } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { HubClient, HubRequestError } from '../client.ts';
import { commsHome, listWorkspaces, loadConfig, loginFingerprint } from '../config.ts';
import type { ClientConfig } from '../config.ts';
import { cliCommand, standalone } from '../runtime.ts';
import { parse, UsageError } from './client.ts';
import type { CliIo } from './client.ts';
import type { Dispatcher } from './desktop-api.ts';

export type ServiceState = 'stopped' | 'starting' | 'online' | 'offline' | 'signed-out' | 'no-workspace' | 'hub-stopped';

export interface ServiceStatus {
  running: boolean;
  /** The active workspace's hub answered with this login. */
  online: boolean;
  workspace: string | null;
  /** Things told to you that wait for you to choose a session. */
  pending: number;
  /** Approvals and unreleased task drafts. Never poll for task bodies. */
  tasks?: number;
  /** The service starts when you log in. */
  login: boolean;
  state: ServiceState;
  pid: number | null;
  /** When the service started. */
  since: string | null;
  checkedAt: string | null;
  /** The next check while the hub cannot be reached. */
  retryAt: string | null;
  user: string | null;
  /** The hub's address. Never a credential. */
  url: string | null;
  error?: string;
}

type Health = Pick<ServiceStatus, 'state' | 'online' | 'workspace' | 'pending' | 'tasks' | 'checkedAt' | 'retryAt' | 'user' | 'url' | 'error'>;
type Op = 'status' | 'open' | 'stop';

const KEY = 'service.key';
const SOCKET = 'control.sock';
const HEALTHY_MS = 15_000;
const FIRST_RETRY_MS = 2_000;
const MAX_RETRY_MS = 60_000;
const WATCH_MS = 2_000;
const HUB_TIMEOUT_MS = 5_000;
const STATUS_WAIT_MS = 1_500;
const START_TIMEOUT_MS = 30_000;
const REQUEST_BYTES = 1024;
const REPLY_BYTES = 64 * 1024;
const OPS: readonly Op[] = ['status', 'open', 'stop'];

// The service runs with only what it needs from the environment: never a
// pinned login, an admin token, a session id or Node startup options.
const PASS_ENV = new Set([
  'HOME', 'USER', 'LOGNAME', 'USERNAME', 'PATH', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LANGUAGE', 'TZ',
  'DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT',
  'COMMS_HOME', 'COMMS_CONFIG', 'COMMS_SHARE_WORK', 'COMMS_AUTO_ANSWER', 'COMMS_CLAUDE_BIN', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR',
]);

export function serviceEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    const upper = name.toUpperCase();
    if (value !== undefined && (PASS_ENV.has(upper) || upper.startsWith('LC_') || upper.startsWith('XDG_'))) out[name] = value;
  }
  return out;
}

const LAUNCH_PAGE = /^open-[\w-]{16}\.html$/;
const LAUNCH_PAGE_MS = 120_000;

/** Remove forwarding pages old enough that their one-use link has expired. */
function pruneLaunchPages(dir: string) {
  const now = Date.now();
  for (const name of readdirSync(dir)) {
    if (!LAUNCH_PAGE.test(name)) continue;
    try {
      const stat = lstatSync(join(dir, name));
      if (stat.isFile() && now - stat.mtimeMs > LAUNCH_PAGE_MS) unlinkSync(join(dir, name));
    } catch { /* already gone */ }
  }
}

/**
 * A private page that forwards the browser to a one-use manager link. The
 * path, not the link, is what other accounts could see in a process list.
 */
export function launchPage(link: string): string {
  const url = new URL(link);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password ||
      url.pathname !== '/' || url.search || !/^#launch=[\w-]{43}(&page=routing)?$/.test(url.hash)) {
    throw new Error('Not a manager link.');
  }
  const dir = ownDir(true);
  pruneLaunchPages(dir);
  const path = join(dir, `open-${randomBytes(12).toString('base64url')}.html`);
  const target = url.href.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  writeFileSync(path, '<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">' +
    `<meta http-equiv="refresh" content="0;url=${target}"><title>Comms</title>\n`, { flag: 'wx', mode: 0o600 });
  return path;
}

export function serviceDir(): string {
  return join(commsHome(), 'service');
}

function ownDir(create: boolean): string {
  const dir = serviceDir();
  if (create) {
    mkdirSync(commsHome(), { recursive: true, mode: 0o700 });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() ||
      (process.platform !== 'win32' && ((stat.mode & 0o077) || stat.uid !== process.getuid?.())))) {
    throw new Error('The comms service needs an owner-only directory at ' + dir);
  }
  // Windows has no mode bits to check. Your profile folder is private by default; elsewhere may not be.
  if (process.platform === 'win32') {
    const profile = homedir().toLowerCase().replace(/[\\/]+$/, '') + '\\';
    if (!dir.toLowerCase().startsWith(profile)) {
      throw new Error('On Windows, COMMS_HOME must be inside your user folder for the service to run: ' + dir);
    }
  }
  return dir;
}

// Unix socket paths are limited to about 104 bytes.
const SOCKET_PATH_MAX = 103;

function address(dir: string): string {
  const real = (() => { try { return realpathSync.native(dir); } catch { return dir; } })();
  const id = createHash('sha256').update(process.platform === 'win32' ? real.toLowerCase() : real).digest('hex');
  if (process.platform === 'win32') return '\\\\.\\pipe\\comms-service-' + id.slice(0, 32);
  const path = join(dir, SOCKET);
  if (Buffer.byteLength(path) <= SOCKET_PATH_MAX) return path;
  // A long COMMS_HOME: a short, fixed place that does not depend on the
  // environment, so every process finds the same one. It must be ours alone.
  return join(shortSocketDir(runtimeBase()), id.slice(0, 32) + '.sock');
}

/** Linux's per-user /run/user/<uid>, which others cannot squat, when it exists; otherwise /tmp. */
function runtimeBase(): string {
  const run = join('/run/user', String(process.getuid!()));
  const stat = process.platform === 'linux' ? lstatSync(run, { throwIfNoEntry: false }) : undefined;
  return stat?.isDirectory() && stat.uid === process.getuid!() && !(stat.mode & 0o077) ? run : '/tmp';
}

/** <base>/comms-<uid>: a directory only this user can enter, verified on every use. */
export function shortSocketDir(base = '/tmp'): string {
  const uid = process.getuid!();
  const dir = join(base, 'comms-' + uid);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077)) {
    throw new Error('The comms service needs ' + dir + ' to be a directory only you can open. Remove it and try again.');
  }
  return dir;
}

function readKey(dir: string): Buffer | null {
  const path = join(dir, KEY);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || (process.platform !== 'win32' && ((stat.mode & 0o077) || stat.uid !== process.getuid?.()))) {
    throw new Error('The comms service key must be a private file: ' + path);
  }
  const key = Buffer.from(readFileSync(path, 'utf8').trim(), 'base64url');
  return key.length === 32 ? key : null;
}

function writeKey(dir: string, key: Buffer) {
  const temp = join(dir, `.${KEY}.${process.pid}.${randomBytes(6).toString('hex')}`);
  writeFileSync(temp, key.toString('base64url') + '\n', { flag: 'wx', mode: 0o600 });
  renameSync(temp, join(dir, KEY));
}

const mac = (key: Buffer, ...parts: string[]) => createHmac('sha256', key).update(parts.join('\n')).digest();
const same = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);

/** Whether something accepts connections at this address right now. */
function answers(addr: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(addr, () => { socket.destroy(); resolve(true); });
    socket.setTimeout(2000, () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

/** Ask the running service. Null when none is running. */
async function ask<T>(op: Op, since = '', retried = false): Promise<T | null> {
  const dir = ownDir(false);
  const key = readKey(dir);
  if (!key) return null;
  const addr = address(dir);
  const nonce = randomBytes(32).toString('base64url');
  const line = JSON.stringify({ op, nonce, since, mac: mac(key, 'request', op, nonce, since).toString('hex') }) + '\n';
  const text = await new Promise<string | null>((resolve, reject) => {
    const socket = createConnection(addr, () => socket.write(line));
    let reply = '';
    socket.setEncoding('utf8');
    socket.setTimeout(HUB_TIMEOUT_MS + 3000, () => socket.destroy(new Error('The comms service did not answer.')));
    socket.on('data', (chunk: string) => {
      reply += chunk;
      if (reply.length > REPLY_BYTES) socket.destroy(new Error('The comms service answered with too much.'));
    });
    socket.once('end', () => { socket.destroy(); resolve(reply); });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') resolve(null);
      else reject(error);
    });
  });
  if (text === null) return null;
  let parsed: { body?: unknown; mac?: unknown; error?: unknown };
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('The comms service did not answer correctly.');
  }
  if (parsed.error === 'not allowed' && !retried) {
    // A service that has just started may not have written its key yet.
    await new Promise(r => setTimeout(r, 250));
    return ask<T>(op, since, true);
  }
  if (typeof parsed.body !== 'string' || typeof parsed.mac !== 'string' ||
      !same(Buffer.from(parsed.mac, 'hex'), mac(key, 'reply', nonce, parsed.body))) {
    throw new Error(typeof parsed.error === 'string' && parsed.error.length < 200
      ? 'The comms service refused: ' + parsed.error : 'The comms service did not answer correctly.');
  }
  return JSON.parse(parsed.body) as T;
}

// In the service process, status comes straight from the monitor.
let local: { status(): ServiceStatus; probe(): void; stop(): void } | null = null;

/**
 * Probe the active login now, in this process's running service. For the
 * desktop manager after a change that affects it: create, join, switch, hub
 * start or stop, assign, dismiss. Does nothing outside the service.
 */
export function refreshService(): void {
  local?.probe();
}

/** Shut down the service this process runs, if it runs one. Never reaches another process. */
export function stopCurrentService(): void {
  local?.stop();
}

function stoppedStatus(): ServiceStatus {
  let workspace: string | null = null;
  try { workspace = listWorkspaces().active; } catch { /* unreadable settings */ }
  return {
    running: false, online: false, workspace, pending: 0, login: loginEnabled(), state: 'stopped',
    pid: null, since: null, checkedAt: null, retryAt: null, user: null, url: null,
  };
}

export async function serviceStatus(): Promise<ServiceStatus> {
  if (local) return local.status();
  return (await ask<ServiceStatus>('status')) ?? stoppedStatus();
}

/** Start the service unless it is already running. */
export async function ensureService(): Promise<ServiceStatus> {
  const now = await ask<ServiceStatus>('status');
  if (now) return now;
  const dir = ownDir(true);
  const { command, args } = cliCommand(['service', 'run']);
  const child = spawn(command, args, {
    cwd: dir, detached: true, env: serviceEnv(), stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error('Timed out starting the comms service.')); }, START_TIMEOUT_MS);
    const fail = (error: Error) => { clearTimeout(timer); reject(error); };
    child.once('error', fail);
    // A start that finds a service already running says so and exits; its
    // exit can arrive before its message.
    child.once('exit', () => setTimeout(() => {
      void ask<ServiceStatus>('status').then(
        running => running ? (clearTimeout(timer), resolve()) : fail(new Error('The comms service stopped while starting.')),
        fail,
      );
    }, 100));
    child.once('message', (message: { ready?: boolean; error?: string }) => {
      clearTimeout(timer);
      child.removeAllListeners('exit');
      if (message.ready) resolve();
      else reject(new Error(message.error ?? 'The comms service failed to start.'));
    });
  });
  child.unref();
  if (child.connected) child.disconnect();
  const after = await ask<ServiceStatus>('status');
  if (!after) throw new Error('The comms service is not answering. End any "comms service" process and try again.');
  return after;
}

/**
 * Ask the running service to stop. False when none was running, or, given
 * `since`, when the one running started at another time.
 */
export async function stopService(since?: string): Promise<boolean> {
  const dir = ownDir(false);
  if (!(await ask<{ stopped: boolean }>('stop', since))?.stopped) return false;
  const addr = address(dir);
  for (let i = 0; i < 50 && await answers(addr); i++) await new Promise(r => setTimeout(r, 100));
  return true;
}

// ---------------------------------------------------------------------------
// Health

interface Login { workspace: string | null; config: ClientConfig | null; id: string }

function currentLogin(): Login {
  const { active } = listWorkspaces();
  const config = loadConfig();
  return { workspace: active, config, id: JSON.stringify([active, config ? loginFingerprint(config) : null]) };
}

/**
 * Null unless this machine hosts the active login's hub. Then whether that
 * hub runs, and where. Asked before any request, so a stopped hub's login is
 * never sent to whatever else took its port.
 */
async function hostedHub(login: Login): Promise<{ state: 'running' | 'stopped'; port: number | null } | null> {
  if (!login.config) return null;
  // Any login to a port one of this computer's hubs uses, whoever it signs in as.
  const status = await (await import('./local.ts')).localStatusFor(login.config.url);
  return status && { state: status.state === 'stopped' ? 'stopped' : 'running', port: status.port };
}

const clip = (text: string) => text.length > 200 ? text.slice(0, 199) + '…' : text;
const portOf = (url: string) => {
  const parsed = new URL(url);
  return Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
};

export function createHealth(onChange: () => void = () => {}, options: { healthyMs?: number; firstRetryMs?: number; maxRetryMs?: number } = {}) {
  const healthyMs = options.healthyMs ?? HEALTHY_MS;
  const firstRetryMs = options.firstRetryMs ?? FIRST_RETRY_MS;
  const maxRetryMs = options.maxRetryMs ?? MAX_RETRY_MS;
  let current: Health = { state: 'starting', online: false, workspace: null, pending: 0, checkedAt: null, retryAt: null, user: null, url: null };
  let seen: string | null = null;
  let failures = 0;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | null = null;
  let again = false;
  let stopped = false;

  const set = (next: Health) => {
    const changed = (['state', 'online', 'workspace', 'pending', 'tasks', 'user', 'url', 'error'] as const).some(k => next[k] !== current[k]);
    current = next;
    if (changed) onChange();
  };
  const schedule = (ms: number, retrying: boolean) => {
    clearTimeout(timer);
    if (stopped) return;
    current.retryAt = retrying ? new Date(Date.now() + ms).toISOString() : null;
    timer = setTimeout(() => void check(), ms);
    timer.unref();
  };

  const run = async () => {
    clearTimeout(timer);
    const checkedAt = new Date().toISOString();
    let login: Login;
    try {
      login = currentLogin();
    } catch {
      seen = null;
      set({ state: 'no-workspace', online: false, workspace: null, pending: 0, checkedAt, retryAt: null, user: null, url: null,
        error: 'Your comms settings could not be read.' });
      return schedule(healthyMs, false);
    }
    if (login.id !== seen) {
      seen = login.id;
      failures = 0;
      // Known without asking the hub: show the new workspace while it is checked.
      set({ state: 'starting', online: false, workspace: login.workspace, pending: 0, checkedAt: current.checkedAt,
        retryAt: null, user: null, url: login.config?.url ?? null });
    }
    // A result for a login that is no longer active is dropped, and the new one checked.
    const outdated = () => {
      if (stopped) return true;
      let id: string | null = null;
      try { id = currentLogin().id; } catch { /* checked again below */ }
      if (id === login.id) return false;
      again = true;
      return true;
    };
    const base = { workspace: login.workspace, url: login.config?.url ?? null, checkedAt, retryAt: null };
    if (!login.config) {
      set({ ...base, state: 'no-workspace', online: false, pending: 0, user: null });
      return schedule(healthyMs, false);
    }
    const down = { ...base, online: false, pending: 0, user: null };
    let hosted: Awaited<ReturnType<typeof hostedHub>>;
    try {
      hosted = await hostedHub(login);
    } catch {
      if (outdated()) return;
      set({ ...down, state: 'offline', error: 'Could not check this computer\'s hub for this workspace.' });
      return schedule(maxRetryMs, true);
    }
    if (outdated()) return;
    if (hosted?.state === 'stopped') {
      set({ ...down, state: 'hub-stopped', error: 'You stopped this workspace\'s hub on this computer.' });
      return schedule(maxRetryMs, false);
    }
    if (hosted && hosted.port !== portOf(login.config.url)) {
      set({ ...down, state: 'offline', error: 'This computer\'s hub for this workspace is not where your login expects it.' });
      return schedule(maxRetryMs, true);
    }
    const client = new HubClient({ ...login.config, timeoutMs: HUB_TIMEOUT_MS });
    try {
      const { user, pending, tasks } = await client.connectionStatus();
      if (outdated()) return;
      failures = 0;
      // An older hub does not count; it reads as none rather than fetching every message.
      set({ ...base, state: 'online', online: true, pending: pending ?? 0, tasks: tasks ?? 0, user: user.name });
      schedule(healthyMs, false);
    } catch (error) {
      if (outdated()) return;
      failures++;
      if (error instanceof HubRequestError && error.status === 401) {
        set({ ...down, state: 'signed-out', error: 'This login no longer works. Join the workspace again or switch to another.' });
        return schedule(maxRetryMs, false);
      }
      set({ ...down, state: 'offline', error: clip(error instanceof Error ? error.message : 'The hub could not be reached.') });
      const backoff = firstRetryMs * 2 ** Math.min(failures - 1, 16);
      schedule(Math.min(maxRetryMs, Math.round(backoff * (0.8 + Math.random() * 0.4))), true);
    }
  };

  /** Probe now. A probe already under way is followed by a fresh one. */
  function check(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        await run();
      } while (again && !stopped);
    })().finally(() => { running = null; });
    return running;
  }

  return {
    check,
    current: (): Health => ({ ...current }),
    /** Check now if the active login changed since the last check. Cheap otherwise. */
    async refresh(): Promise<void> {
      let id: string | null = null;
      try { id = currentLogin().id; } catch { /* run reports it */ }
      if (id !== seen || current.state === 'starting') await check();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

// ---------------------------------------------------------------------------
// The service process

function listen(server: Server, addr: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(addr, () => { server.off('error', reject); resolve(); });
  });
}

class AlreadyRunning extends Error {}

const START_LOCK = 'start.lock';
const pidAlive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
};

/**
 * Starts take turns binding. Without this, one start could probe another's
 * socket between its bind and its listen, mistake it for a crash's leftover
 * and remove it. A lock left by a crashed start is taken over.
 */
async function withStartLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  if (process.platform === 'win32') return fn();
  const path = join(dir, START_LOCK);
  const mine = String(process.pid);
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      writeFileSync(path, mine, { flag: 'wx', mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    let holder = '';
    try { holder = readFileSync(path, 'utf8'); } catch { continue; }
    if (/^[1-9]\d*$/.test(holder) && !pidAlive(Number(holder))) {
      // Re-read right before removing, so a lock just taken by a live start stays.
      try { if (readFileSync(path, 'utf8') === holder) unlinkSync(path); } catch { /* someone else did */ }
      continue;
    }
    if (Date.now() > deadline) throw new AlreadyRunning();
    await new Promise(r => setTimeout(r, 50));
  }
  try {
    return await fn();
  } finally {
    try { if (readFileSync(path, 'utf8') === mine) unlinkSync(path); } catch { /* gone */ }
  }
}

/** Bind the one control address; a dead socket left by a crash is replaced. Call with the start lock held. */
async function claim(server: Server, addr: string): Promise<void> {
  try {
    await listen(server, addr);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    if (process.platform === 'win32') {
      if (await ask('status').catch(() => null)) throw new AlreadyRunning();
      throw new Error('Another program holds the comms service\'s pipe. Sign out and back in, then try again.');
    }
  }
  if (await answers(addr)) throw new AlreadyRunning();
  const stat = lstatSync(addr, { throwIfNoEntry: false });
  if (stat && !stat.isSocket()) throw new Error('Something other than the comms service is at ' + addr);
  try { unlinkSync(addr); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  try {
    await listen(server, addr);
  } catch {
    throw new AlreadyRunning();
  }
}

const identity = (addr: string) => {
  if (process.platform === 'win32') return 'pipe';
  const stat = lstatSync(addr, { throwIfNoEntry: false });
  return stat ? `${stat.dev}:${stat.ino}:${stat.birthtimeMs}` : null;
};

async function runService(dispatch: Dispatcher, io: CliIo): Promise<number> {
  const report = (message: { ready: true } | { error: string }) => {
    if (process.send) process.send(message, () => { if (process.connected) process.disconnect(); });
    else if ('error' in message) io.err(message.error);
  };
  process.umask(0o077);
  // Started by hand from a shell, keep only what a spawned service would get.
  const kept = serviceEnv();
  for (const name of Object.keys(process.env)) if (!(name in kept)) delete process.env[name];
  let dir: string;
  let addr: string;
  try {
    dir = ownDir(true);
    addr = address(dir);
    if (await ask('status')) {
      report({ ready: true });
      return 0;
    }
  } catch (error) {
    report({ error: (error as Error).message });
    return 1;
  }

  const { startDesktop } = await import('./desktop.ts');
  const { desktopRequest } = await import('./desktop-api.ts');
  const desktop = await startDesktop((action, revision) => desktopRequest(dispatch, action, revision), 0, { firstLink: false });
  const key = randomBytes(32);
  const since = new Date().toISOString();
  const listeners = new Set<() => void>();
  const changed = () => { for (const listener of listeners) { try { listener(); } catch { /* a listener's own problem */ } } };
  const health = createHealth(changed);
  const status = (): ServiceStatus => ({ running: true, ...health.current(), login: loginEnabled(), pid: process.pid, since });

  let closing: Promise<void> | null = null;
  let stopTray: (() => void) | null = null;
  let watch: NodeJS.Timeout | undefined;
  let mine: string | null = null;
  const server = createServer();
  /** owned: false when another service took our address; then leave its socket and key alone. */
  const shutdown = (owned: boolean) => closing ??= (async () => {
    local = null;
    clearInterval(watch);
    health.stop();
    try { stopTray?.(); } catch { /* the tray's own problem */ }
    // Closing a Unix socket server removes whatever file is at its path, so
    // only close one that is still ours.
    if (owned && identity(addr) === mine) {
      try {
        if (readKey(dir)?.equals(key)) unlinkSync(join(dir, KEY));
      } catch { /* already gone */ }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    await desktop.close();
  })();

  server.on('connection', (socket) => {
    socket.setTimeout(10_000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.setEncoding('utf8');
    let buffer = '';
    let handled = false;
    socket.on('data', (chunk: string) => {
      if (handled) return;
      buffer += chunk;
      if (buffer.length > REQUEST_BYTES) return void socket.destroy();
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      handled = true;
      void answer(buffer.slice(0, end)).then(
        (reply) => socket.end(reply + '\n'),
        () => socket.end(JSON.stringify({ error: 'failed' }) + '\n'),
      );
    });
  });

  const answer = async (line: string): Promise<string> => {
    let request: { op?: unknown; nonce?: unknown; since?: unknown; mac?: unknown };
    try { request = JSON.parse(line); } catch { return JSON.stringify({ error: 'invalid' }); }
    const { op, nonce } = request;
    const expected = request.since ?? '';
    if (!OPS.includes(op as Op) || typeof nonce !== 'string' || !/^[\w-]{43}$/.test(nonce) ||
        typeof expected !== 'string' || expected.length > 64 || typeof request.mac !== 'string' ||
        !same(Buffer.from(request.mac, 'hex'), mac(key, 'request', op as string, nonce, expected))) {
      return JSON.stringify({ error: 'not allowed' });
    }
    let body: object;
    if (op === 'status') {
      // A slow hub must not hold up the answer: report what is known.
      await Promise.race([health.refresh(), new Promise(r => setTimeout(r, STATUS_WAIT_MS))]);
      body = status();
    } else if (op === 'open') {
      body = { url: desktop.mint() };
    } else if (expected && expected !== since) {
      // Meant for a service that has since been replaced.
      body = { stopped: false };
    } else {
      body = { stopped: true };
      setImmediate(() => void shutdown(true));
    }
    const text = JSON.stringify(body);
    return JSON.stringify({ body: text, mac: mac(key, 'reply', nonce, text).toString('hex') });
  };

  try {
    await withStartLock(dir, async () => {
      await claim(server, addr);
      writeKey(dir, key);
    });
  } catch (error) {
    await desktop.close();
    server.close();
    if (error instanceof AlreadyRunning) {
      report({ ready: true });
      return 0;
    }
    report({ error: (error as Error).message });
    return 1;
  }
  mine = identity(addr);

  local = { status, probe: () => void health.check(), stop: () => void shutdown(true) };
  void health.check();
  // Notice a changed login quickly, and step aside if another service took our place.
  watch = setInterval(() => {
    let ours = identity(addr) === mine;
    try { ours &&= readKey(dir)?.equals(key) === true; } catch { ours = false; }
    if (!ours) return void shutdown(false).then(() => process.exit(0));
    try { pruneLaunchPages(dir); } catch { /* next time */ }
    void health.refresh();
  }, WATCH_MS);

  const done = new Promise<void>((resolve) => {
    const stop = () => void shutdown(true).then(resolve);
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    process.once('SIGHUP', stop);
    void (async () => { await new Promise<void>(r => server.once('close', () => r())); resolve(); })();
  });

  try {
    const { startTray } = await import('./tray.ts');
    stopTray = startTray({
      status,
      open: () => desktop.mint(),
      stop: () => void shutdown(true),
      onChange: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    });
  } catch (error) {
    io.err('No tray: ' + (error instanceof Error ? error.message : String(error)));
  }

  report({ ready: true });
  if (!process.send) io.out('The comms service is running. Press Ctrl-C to stop it.');
  await done;
  await closing;
  return 0;
}

// ---------------------------------------------------------------------------
// Starting at login

export interface LoginHost {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  /** What the login item runs. */
  argv: string[];
}

/** On macOS the standalone app opens its menu bar too; everywhere else `service start`. */
export function loginArgv(cli = cliCommand(['service', 'start']), isStandalone = standalone, platform = process.platform): string[] {
  if (platform === 'darwin' && isStandalone) {
    const resources = dirname(cli.command);
    const contents = dirname(resources);
    if (basename(resources) === 'Resources' && basename(contents) === 'Contents' && basename(dirname(contents)).endsWith('.app')) {
      const app = join(contents, 'MacOS', 'Comms');
      if (existsSync(app)) return [app, '--background'];
    }
  }
  return [cli.command, ...cli.args];
}

function defaultHost(): LoginHost {
  return { platform: process.platform, home: homedir(), env: process.env, argv: loginArgv() };
}

const LOGIN_ENV = ['COMMS_HOME', 'COMMS_CONFIG', 'COMMS_SHARE_WORK', 'COMMS_AUTO_ANSWER', 'COMMS_CLAUDE_BIN', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR'];
const MARK = 'Added by comms service login';

function label(host: LoginHost): string {
  const home = host.env.COMMS_HOME || join(host.home, '.comms');
  return home === join(host.home, '.comms') ? 'comms.service' : 'comms.service.' + createHash('sha256').update(home).digest('hex').slice(0, 12);
}

function unsafe(value: string, extra: RegExp) {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value) || extra.test(value)) {
    throw new Error('Cannot start comms at login from a path or setting containing ' + JSON.stringify(value.match(extra)?.[0] ?? 'a control character') + '.');
  }
  return value;
}

const xml = (value: string) => unsafe(value, /(?!)/).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/** One argument of a desktop entry's Exec key: quoted, then escaped as a string value. */
function execArg(value: string): string {
  const quoted = '"' + unsafe(value, /(?!)/).replace(/[\\"`$]/g, c => '\\' + c) + '"';
  return quoted.replace(/\\/g, '\\\\').replace(/%/g, '%%');
}

/** cmd.exe has no escape inside quotes for these, so refuse them. */
// A trailing backslash would escape the closing quote for the program reading its arguments.
const cmdArg = (value: string) => '"' + unsafe(value, /["%!^]/).replace(/(\\+)$/, '$1$1') + '"';

export function loginItem(host: LoginHost = defaultHost()): { path: string; content: string } {
  const name = label(host);
  const env = LOGIN_ENV.filter(k => host.env[k]).map(k => [k, host.env[k]!] as const);
  if (host.platform === 'darwin') {
    // launchd starts agents with a bare PATH; keep the one that finds your agents.
    if (host.env.PATH) env.push(['PATH', host.env.PATH]);
    const lines = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      `<!-- ${MARK} (${name}). -->`,
      '<plist version="1.0">',
      '<dict>',
      `  <key>Label</key><string>${xml(name)}</string>`,
      '  <key>ProgramArguments</key>',
      '  <array>',
      ...host.argv.map(a => `    <string>${xml(a)}</string>`),
      '  </array>',
      ...(env.length ? ['  <key>EnvironmentVariables</key>', '  <dict>',
        ...env.map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`), '  </dict>'] : []),
      '  <key>RunAtLoad</key><true/>',
      '  <key>AbandonProcessGroup</key><true/>',
      '</dict>',
      '</plist>',
      '',
    ];
    return { path: join(host.home, 'Library', 'LaunchAgents', name + '.plist'), content: lines.join('\n') };
  }
  if (host.platform === 'win32') {
    const appData = host.env.APPDATA || join(host.home, 'AppData', 'Roaming');
    const lines = [
      '@echo off',
      `rem ${MARK} (${name}).`,
      ...env.map(([k, v]) => `set "${k}=${unsafe(v, /["%!^]/)}"`),
      host.argv.map(cmdArg).join(' '),
      '',
    ];
    return { path: join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', name + '.cmd'), content: lines.join('\r\n') };
  }
  const config = host.env.XDG_CONFIG_HOME || join(host.home, '.config');
  // env would read a program path containing = as one more setting.
  if (env.length && host.argv[0]?.includes('=')) unsafe(host.argv[0], /=/);
  const exec = [...(env.length ? ['env', ...env.map(([k, v]) => `${k}=${v}`)] : []), ...host.argv].map(execArg).join(' ');
  const lines = [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Comms',
    'Comment=Keeps comms running in the background',
    `Exec=${exec}`,
    'Terminal=false',
    'NoDisplay=true',
    'X-GNOME-Autostart-enabled=true',
    `X-Comms-Service=${name}`,
    `# ${MARK} (${name}).`,
    '',
  ];
  return { path: join(config, 'autostart', name + '.desktop'), content: lines.join('\n') };
}

/** Ours: a plain file carrying our marker for this label. Anything else at the path is never touched. */
function ownership(path: string, name: string): 'none' | 'ours' | 'foreign' {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return 'none';
  if (!stat.isFile()) return 'foreign';
  try {
    const lines = readFileSync(path, 'utf8').split(/\r?\n/).map(l => l.trim());
    const marker = `${MARK} (${name}).`;
    return lines.some(l => l === `<!-- ${marker} -->` || l === `# ${marker}` || l === `rem ${marker}`) ? 'ours' : 'foreign';
  } catch {
    return 'foreign';
  }
}

export function loginEnabled(host?: LoginHost): boolean {
  try {
    const h = host ?? defaultHost();
    return ownership(loginItem(h).path, label(h)) === 'ours';
  } catch {
    return false;
  }
}

/** Turn starting at login on or off. Writes or removes one file; registers nothing else with the system. */
export function setLogin(enabled: boolean, host: LoginHost = defaultHost()): boolean {
  if (enabled && host.argv.some(a => a.includes('/AppTranslocation/'))) {
    throw new Error('Move Comms to your Applications folder and open it from there, then turn this on.');
  }
  const item = loginItem(host);
  const name = label(host);
  const state = ownership(item.path, name);
  if (state === 'foreign') throw new Error('Something comms did not create is already at ' + item.path + '. Comms will not change it.');
  if (!enabled) {
    if (state === 'ours') unlinkSync(item.path);
    return false;
  }
  mkdirSync(dirname(item.path), { recursive: true, mode: 0o700 });
  const temp = join(dirname(item.path), `.${basename(item.path)}.${process.pid}.${randomBytes(6).toString('hex')}`);
  writeFileSync(temp, item.content, { flag: 'wx', mode: 0o600 });
  try {
    // Check again just before replacing, in case something else wrote there meanwhile.
    if (ownership(item.path, name) === 'foreign') throw new Error('Something comms did not create is already at ' + item.path + '. Comms will not change it.');
    renameSync(temp, item.path);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* already gone */ }
    throw error;
  }
  return true;
}

// ---------------------------------------------------------------------------
// The command

const USAGE = 'Usage: comms service start|stop|status|open [--routing] [--no-open]|login on|off [--json]';

function describe(status: ServiceStatus): string {
  if (!status.running) return 'The comms service is not running.' + (status.login ? ' It starts when you log in.' : '');
  const where = status.workspace ? `workspace ${status.workspace}` : 'no workspace';
  const lines = [`The comms service is running (pid ${status.pid}), ${where}.`];
  if (status.state === 'online') {
    lines.push(`Online as ${status.user}.` + (status.pending ? ` ${status.pending} waiting for you to choose a session.` : ''));
  } else if (status.state === 'offline') {
    lines.push('Offline: ' + (status.error ?? 'the hub could not be reached.') + (status.retryAt ? ' Trying again shortly.' : ''));
  } else if (status.error) {
    lines.push(status.error);
  } else if (status.state === 'no-workspace') {
    lines.push('Create or join a workspace to connect.');
  }
  lines.push(status.login ? 'It starts when you log in.' : 'It does not start at login. Turn that on with: comms service login on');
  return lines.join('\n');
}

export async function service(args: string[], io: CliIo, run: Dispatcher): Promise<number> {
  const [command, ...rest] = args;
  if (command === 'run') {
    if (rest.length) throw new UsageError('Usage: comms service run');
    return runService(run, io);
  }
  const { values, positionals } = parse(rest, { json: { type: 'boolean' }, 'no-open': { type: 'boolean' }, routing: { type: 'boolean' } });
  const json = values.json === true;
  const print = (data: object, text: string) => io.out(json ? JSON.stringify(data) : text);
  if ((values['no-open'] || values.routing) && command !== 'open') throw new UsageError(USAGE);

  if (command === 'start' || command === 'status') {
    if (positionals.length) throw new UsageError(USAGE);
    const status = command === 'start' ? await ensureService() : await serviceStatus();
    print(status, describe(status));
    return 0;
  }
  if (command === 'stop') {
    if (positionals.length) throw new UsageError(USAGE);
    const stopped = await stopService();
    print({ stopped }, stopped ? 'Stopped the comms service. Your hosted hubs keep running.' : 'The comms service was not running.');
    return 0;
  }
  if (command === 'open') {
    if (positionals.length) throw new UsageError(USAGE);
    await ensureService();
    const minted = (await ask<{ url: string }>('open'))?.url;
    if (!minted) throw new Error('The comms service stopped before it could open.');
    // Straight to who gets what you're told.
    const url = values.routing ? minted + '&page=routing' : minted;
    if (values['no-open']) {
      print({ url }, url);
      return 0;
    }
    const { openInBrowser } = await import('./desktop.ts');
    let failed = false;
    openInBrowser(url, () => { failed = true; });
    await new Promise(r => setTimeout(r, 300));
    if (failed) throw new Error('Could not open your browser. Run: comms service open --no-open');
    print({ opened: true }, 'Opened the comms manager in your browser.');
    return 0;
  }
  if (command === 'login') {
    const [choice] = positionals;
    if (positionals.length !== 1 || !['on', 'off'].includes(choice!)) throw new UsageError('Usage: comms service login on|off [--json]');
    const login = setLogin(choice === 'on');
    print({ login }, login ? 'Comms will start in the background when you log in.' : 'Comms will no longer start when you log in.');
    return 0;
  }
  throw new UsageError(USAGE);
}
