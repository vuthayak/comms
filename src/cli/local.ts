/**
 * Hubs this machine hosts: the single-player `local` hub and the workspaces
 * made with `comms create`. Each lives beyond the CLI invocation, in its own
 * owner-only directory, and every command runs there so even long home paths
 * fit Unix socket path limits. No PID files, public control endpoints, or
 * credentials on the command line.
 *
 * A hub listens on 127.0.0.1 unless the start that launched it asked for the
 * network. That choice is never saved: a restart is local again.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { standalone } from '../runtime.ts';
import { fork } from 'node:child_process';
import { lstatSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { commsHome, readConfigFile, saveConfig } from '../config.ts';
import type { ClientConfig } from '../config.ts';

type Action = 'start' | 'stop' | 'status';
export type HostedState = 'sharing' | 'running' | 'stopped';

export interface HostedStatus {
  state: HostedState;
  /** Listening beyond this machine. */
  network: boolean;
  port: number | null;
  shareWork: boolean;
}

export interface StartOptions {
  /** Undefined keeps the hub's last setting. */
  shareWork?: boolean;
  network?: boolean;
  port?: number;
  /** The first account, an owner, made when the hub is new. */
  owner?: { name: string; displayName?: string | null };
}

const windows = process.platform === 'win32';
const control = windows
  ? '\\\\.\\pipe\\comms-hub-' + createHash('sha256').update(process.cwd().toLowerCase()).digest('hex').slice(0, 32)
  : 'control.sock';
const credentials = 'client.json';
const challengeBytes = 24;
const requestLength = windows ? 1 + 2 * challengeBytes : 1;
const proofLength = 64; // SHA-256, hex
type WorkerRequest = { action: Action; workspace: string } & StartOptions;
const STOPPED: HostedStatus = { state: 'stopped', network: false, port: null, shareWork: false };

/** `local` keeps its original folder; every other workspace has one under workspaces/. */
export function hostedDir(workspace: string): string {
  return workspace === 'local' ? join(commsHome(), 'local') : join(commsHome(), 'workspaces', workspace);
}

function directory(workspace: string) {
  const dir = hostedDir(workspace);
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || (!windows && ((stat.mode & 0o077) || stat.uid !== process.getuid?.())))) {
    throw new Error('A hosted hub needs an owner-only directory at ' + dir);
  }
  return dir;
}

/** The owner's login to a hub hosted here, or null if this machine never hosted it. */
export function hostedConfig(workspace: string): ClientConfig | null {
  const { url, token } = readConfigFile({ COMMS_CONFIG: join(directory(workspace), credentials) });
  if (url === undefined && token === undefined) return null;
  if (!token || !url || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url)) throw new Error('Invalid hosted hub settings for ' + workspace + '.');
  return { url, token };
}

/** Do not send credentials to a port released by a local hub. */
export function hostedAvailable(host: HostedStatus, url: string): boolean {
  return host.state !== 'stopped' && (host.port === null || host.port === Number(new URL(url).port || 80));
}

/** A different member login can point at our hub too. Check the local control
 * channel before sending any HTTP request to a port the hub may have released. */
export async function localStatusFor(address: string): Promise<HostedStatus | null> {
  const url = new URL(address);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return null;
  for (const name of hostedWorkspaces()) {
    const config = hostedConfig(name);
    if (config && new URL(config.url).port === url.port) return manageHosted(name, 'status');
  }
  return null;
}

/** Workspaces whose hub this machine hosts. */
export function hostedWorkspaces(): string[] {
  const names: string[] = [];
  if (lstatSync(join(hostedDir('local'), credentials), { throwIfNoEntry: false })) names.push('local');
  const root = join(commsHome(), 'workspaces');
  for (const name of lstatSync(root, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(root) : []) {
    if (/^[a-z0-9][a-z0-9-]{0,31}$/.test(name) && name !== 'local' &&
        lstatSync(join(root, name, credentials), { throwIfNoEntry: false })) names.push(name);
  }
  return names.sort();
}

export function localConfig(): ClientConfig | null {
  return hostedConfig('local');
}

export async function manageLocal(action: Action, shareWork = false): Promise<HostedState> {
  return (await manageHosted('local', action, { shareWork, owner: { name: 'local' } })).state;
}

export async function manageHosted(workspace: string, action: Action, options: StartOptions = {}): Promise<HostedStatus> {
  const dir = directory(workspace);
  if (action !== 'start' && !lstatSync(dir, { throwIfNoEntry: false })) return STOPPED;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Avoid launching a subprocess on each health poll. For a long socket path
  // the helper still changes its own cwd to the hub directory, as on startup.
  if (!windows && action === 'status' && Buffer.byteLength(join(dir, control)) <= 103) {
    return existing(false, join(dir, control));
  }
  // Never inherit a team hub's token, admin settings or Node startup flags.
  const child = fork(standalone ? 'hosted-worker' : new URL(import.meta.url), [], {
    cwd: dir, detached: true, windowsHide: true, env: windows ? { SystemRoot: process.env.SystemRoot } : {}, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  return new Promise<HostedStatus>((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error('Timed out waiting for the hub.'));
    }, 10_000);
    child.once('error', (error) => { clearTimeout(timeout); reject(error); });
    child.once('exit', () => { clearTimeout(timeout); reject(new Error('The hub stopped during startup.')); });
    child.send({ ...options, action, workspace } satisfies WorkerRequest);
    child.once('message', (result: { status?: HostedStatus; error?: string }) => {
      clearTimeout(timeout);
      child.unref();
      if (!result.status) reject(new Error(result.error ?? 'The hub failed.'));
      else resolve(result.status);
    });
  });
}

function parseStatus(text: string): HostedStatus {
  // A hub started by an older comms answers with the bare state.
  if (text === 'stopped') return STOPPED;
  if (text === 'running' || text === 'sharing') return { state: text, network: false, port: null, shareWork: text === 'sharing' };
  const value = JSON.parse(text) as HostedStatus;
  if (!['running', 'sharing', 'stopped'].includes(value.state) || typeof value.network !== 'boolean' ||
      typeof value.shareWork !== 'boolean' || (value.port !== null && !Number.isInteger(value.port))) {
    throw new Error('Invalid response from the hub.');
  }
  return value;
}

/** Unix controls live in an owner-only directory. Windows pipes have a public
 * namespace, so both sides authenticate the exchange with the saved owner key. */
function sign(key: string, text: string): string {
  return createHmac('sha256', key).update('comms/hosted/v1/' + text).digest('hex');
}

function valid(key: string, text: string, proof: string): boolean {
  const expected = Buffer.from(sign(key, text));
  const actual = Buffer.from(proof);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function existing(stop: boolean, address = control, key?: string, cleanup = false): Promise<HostedStatus> {
  const request = (stop ? '!' : '?') + (key ? randomBytes(challengeBytes).toString('hex') : '');
  const payload = key ? request + sign(key, request) : request;
  return new Promise((resolve, reject) => {
    const socket = createConnection(address, () => socket.write(payload));
    socket.setTimeout(3000, () => socket.destroy(new Error('The hub did not respond.')));
    socket.once('error', async (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return resolve(STOPPED);
      if (!windows && error.code === 'ECONNREFUSED') {
        if (!cleanup) return resolve(STOPPED);
        // Only a start can remove a stale socket. Probe twice, and never
        // remove a socket a concurrent starter replaced between probes.
        try {
          const stale = lstatSync(address, { throwIfNoEntry: false });
          if (!stale?.isSocket()) return resolve(STOPPED);
          await delay(150);
          const retry = await existing(false, address);
          if (retry.state !== 'stopped') return resolve(retry);
          const now = lstatSync(address, { throwIfNoEntry: false });
          if (now?.isSocket() && now.dev === stale.dev && now.ino === stale.ino) unlinkSync(address);
          return resolve(STOPPED);
        } catch (err) { return reject(err); }
      }
      reject(error);
    });
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      text += chunk;
      if (text.length > 1024) socket.destroy(new Error('Invalid hub control response.'));
    });
    socket.once('end', () => {
      const body = key ? text.slice(proofLength) : text;
      if (key && !valid(key, request + body, text.slice(0, proofLength))) return reject(new Error('Cannot verify hosted hub.'));
      try { resolve(parseStatus(body)); } catch (error) { reject(error); }
    });
  });
}

async function worker(request: WorkerRequest): Promise<HostedStatus> {
  const env = { COMMS_CONFIG: credentials };
  const saved = readConfigFile(env);
  const current = windows && !saved.token ? STOPPED
    : await existing(request.action === 'stop', control, windows ? saved.token : undefined, request.action === 'start');
  if (request.action !== 'start' || current.state !== 'stopped') return current;
  const { startHub } = await import('../hub/server.ts');
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(control, resolve));
  const network = request.network === true;
  const hub = await startHub({
    dataDir: process.cwd(),
    host: network ? '0.0.0.0' : '127.0.0.1',
    port: request.port ?? (saved.url ? Number(new URL(saved.url).port) : 0),
    shareWork: request.shareWork,
    workspace: request.workspace,
  });
  const owner = request.owner?.name ?? 'local';
  let token = saved.token;
  if (!token) {
    const created = hub.store.createUser(owner, request.owner?.displayName ?? null, 'owner');
    token = created?.token ?? hub.store.rotateToken(owner) ?? undefined;
    hub.store.setRole(owner, 'owner');
  }
  // Single-player hubs made before roles: their one account owns them.
  if (request.workspace === 'local') hub.store.setRole('local', 'owner');
  const user = token ? hub.store.userByToken(token) : null;
  if (!token || !user) throw new Error('Invalid hosted hub account.');
  // The owner always reaches their own hub over loopback, whatever it listens on.
  saveConfig({ url: `http://127.0.0.1:${hub.port}`, token }, env);

  const status = (): HostedStatus => {
    const shareWork = hub.store.getSetting('shareWork') === 'true';
    return { state: shareWork ? 'sharing' : 'running', network, port: hub.port, shareWork };
  };
  const stop = () => { server.close(); return hub.close(); };
  process.once('SIGTERM', () => void stop());
  process.once('SIGINT', () => void stop());
  server.on('connection', (socket) => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(3000, () => socket.destroy());
    let input = '';
    const receive = (chunk: Buffer) => {
      input += chunk.toString('latin1');
      const size = requestLength + (windows ? proofLength : 0);
      if (input.length < size) return;
      socket.off('data', receive);
      const request = input.slice(0, requestLength);
      if (input.length !== size || !/^[!?]/.test(request) ||
        (windows && !valid(token, request, input.slice(requestLength)))) return void socket.destroy();
      const reply = (value: HostedStatus) => {
        const body = JSON.stringify(value);
        socket.end(windows ? sign(token, request + body) + body : body);
      };
      if (request.startsWith('!')) void stop().then(() => reply(STOPPED));
      else reply(status());
    };
    socket.on('data', receive);
  });
  return status();
}

/** Entry point for the isolated, IPC-only hub helper. */
export function hostedWorker() {
  if (!process.send) throw new Error('No parent process.');
  process.umask(0o077);
  process.once('message', (request: WorkerRequest) => {
    worker(request).then(
      (status) => process.send!({ status }, () => process.disconnect()),
      (error: Error) => process.send!({ error: error.message }, () => process.exit(1)),
    );
  });
}

if (!standalone && process.send && process.argv[1] === fileURLToPath(import.meta.url)) {
  hostedWorker();
}
