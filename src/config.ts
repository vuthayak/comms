/**
 * Where a client finds its hub: the COMMS_URL and COMMS_TOKEN environment
 * variables, else ~/.comms/config.json. The MCP server, the CLI and the
 * adapters all read it through here.
 */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { HubClient } from './client.ts';

export const DEFAULT_PORT = 4477;
export const DEFAULT_URL = `http://127.0.0.1:${DEFAULT_PORT}`;

export interface ClientConfig {
  url: string;
  token: string;
}

type Env = Record<string, string | undefined>;
/**
 * The top-level url and token are the active login, which every client uses.
 * `workspaces` keeps each hub's login by name, so switching never mixes one
 * hub's token with another hub's address.
 */
type ConfigFile = Partial<ClientConfig> & {
  shareWork?: boolean;
  autoAnswer?: boolean;
  workspace?: string;
  workspaces?: Record<string, ClientConfig>;
};

const WORKSPACE_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** A saved workspace by name. Names like "constructor" must never find Object's own members. */
function saved(workspaces: Record<string, ClientConfig> | undefined, name: string): ClientConfig | undefined {
  return workspaces && Object.hasOwn(workspaces, name) ? workspaces[name] : undefined;
}

function validWorkspaces(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.entries(value).every(([name, entry]) => WORKSPACE_NAME.test(name) && entry && typeof entry === 'object' &&
    typeof (entry as ClientConfig).url === 'string' && typeof (entry as ClientConfig).token === 'string');
}

/** The directory comms keeps its files in: $COMMS_HOME, else ~/.comms. */
export function commsHome(env: Env = process.env): string {
  return env.COMMS_HOME || join(homedir(), '.comms');
}

export function configPath(env: Env = process.env): string {
  return env.COMMS_CONFIG || join(commsHome(env), 'config.json');
}

/** Normalize before comparing a URL to the hub a saved token belongs to. */
export function normalizeHubUrl(raw: string): string {
  const url = URL.parse(raw);
  if (!url || !/^https?:\/\//i.test(raw) || /[\s\\?#\x00-\x1f\x7f]/.test(raw) || url.username || url.password) {
    throw new Error('Use an HTTP(S) hub URL without credentials, query or fragment.');
  }
  return url.href.replace(/\/+$/, '');
}

function checkedToken(token: string): string {
  // Never pass control characters to fetch. A malformed header error can quote the token.
  if (!/^[\x21-\x7e]+$/.test(token)) throw new Error('Invalid comms token.');
  return token;
}

/** Only a missing file counts as a new installation. Never discard malformed settings on login. */
export function readConfigFile(env: Env = process.env): ConfigFile {
  const path = configPath(env);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return {};
  if (!stat.isFile()) throw new Error('Refusing to use a non-regular config file at ' + path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let file: ConfigFile;
  try {
    file = JSON.parse(readFileSync(fd, 'utf8'));
  } catch {
    // JSON.parse diagnostics can include a fragment of the token.
    throw new Error('Cannot read comms settings at ' + path + '. Check the file and retry.');
  } finally {
    closeSync(fd);
  }
  if (!file || typeof file !== 'object' || Array.isArray(file) ||
      (file.url !== undefined && typeof file.url !== 'string') ||
      (file.token !== undefined && typeof file.token !== 'string') ||
      (file.shareWork !== undefined && typeof file.shareWork !== 'boolean') ||
      (file.autoAnswer !== undefined && typeof file.autoAnswer !== 'boolean') ||
      (file.workspace !== undefined && (typeof file.workspace !== 'string' || !WORKSPACE_NAME.test(file.workspace))) ||
      !validWorkspaces(file.workspaces)) {
    throw new Error('Invalid comms settings at ' + path + '. Check the file and retry.');
  }
  return file;
}

/** 0, false, off or no: the environment turning a permission off. */
const envOff = (value: string | undefined): boolean => ['0', 'false', 'off', 'no'].includes(value?.trim().toLowerCase() ?? '');

/** The environment can restrict local permissions, never override a saved opt-out. */
function allowed(env: Env, key: 'shareWork' | 'autoAnswer', value: string | undefined): boolean {
  if (envOff(value)) return false;
  try {
    return readConfigFile(env)[key] !== false;
  } catch {
    return false;
  }
}

/**
 * Whether this person lets their sessions publish work context (changed paths
 * and commit subjects) to hubs that ask for it. On unless COMMS_SHARE_WORK is
 * 0, false or off, or the config file says "shareWork": false.
 */
export function shareWorkAllowed(env: Env = process.env): boolean {
  return allowed(env, 'shareWork', env.COMMS_SHARE_WORK);
}

/** Either local opt-out vetoes the hub's permission to run a fork. */
export function autoAnswerAllowed(env: Env = process.env): boolean {
  return allowed(env, 'autoAnswer', env.COMMS_AUTO_ANSWER);
}

/** An equality check for a launcher's login. Never use it as a credential or a workspace selector. */
export function loginFingerprint({ url, token }: ClientConfig): string {
  return createHash('sha256').update(JSON.stringify([url, token])).digest('hex');
}

/** Environment first, then the config file. A launcher pin requires an exact login. */
export function loadConfig(env: Env = process.env): ClientConfig | null {
  const file = env.COMMS_URL && env.COMMS_TOKEN ? {} : readConfigFile(env);
  const token = env.COMMS_TOKEN || file.token;
  if (!token && !env.COMMS_CODEX_LOGIN) return null;
  const savedUrl = normalizeHubUrl(file.url ?? DEFAULT_URL);
  const url = env.COMMS_URL ? normalizeHubUrl(env.COMMS_URL) : savedUrl;
  if (!env.COMMS_TOKEN && url !== savedUrl) {
    throw new Error('COMMS_URL differs from the saved hub. Set COMMS_TOKEN for that hub or run comms login.');
  }
  // A token-only shell can target the default loopback hub. It must never
  // follow a workspace switch to a different hub's saved address.
  if (env.COMMS_TOKEN && !env.COMMS_URL && savedUrl !== DEFAULT_URL && token !== file.token) {
    throw new Error('COMMS_TOKEN differs from the saved login. Set COMMS_URL for that token or run comms login.');
  }
  const config = token ? { url, token: checkedToken(token) } : null;
  if (env.COMMS_CODEX_LOGIN && (!config || loginFingerprint(config) !== env.COMMS_CODEX_LOGIN)) {
    throw new Error('The comms login for this Codex session is unavailable or changed. Restore it or restart comms codex.');
  }
  return config;
}

/** Rewrites the config file atomically, readable by its owner only. Fails if another process changed it meanwhile. */
function updateConfigFile(change: (file: ConfigFile) => ConfigFile, env: Env): string {
  const path = configPath(env);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const previous = readConfigFile(env);
  const next = change(structuredClone(previous));
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    if (JSON.stringify(readConfigFile(env)) !== JSON.stringify(previous)) throw new Error('Comms settings changed meanwhile. Please retry.');
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
  return path;
}

/** The name the active login is filed under, if it has none yet: never drop a login on switching. */
function fileActive(file: ConfigFile): ConfigFile {
  if (!file.url || !file.token) return file;
  const workspaces = file.workspaces ?? {};
  const url = normalizeHubUrl(file.url);
  const known = Object.entries(workspaces).find(([, w]) => w.url === url && w.token === file.token)?.[0];
  if (known) return { ...file, workspace: known, workspaces };
  let name = file.workspace && !saved(workspaces, file.workspace) ? file.workspace : 'default';
  for (let i = 2; saved(workspaces, name); i++) name = 'default-' + i;
  return { ...file, workspace: name, workspaces: { ...workspaces, [name]: { url, token: file.token } } };
}

/**
 * Writes the active login. With a workspace name, files it under that name
 * too; without one, updates the workspace it belongs to.
 */
export function saveConfig(config: ClientConfig, env: Env = process.env, workspace?: string): string {
  const next = { url: normalizeHubUrl(config.url), token: checkedToken(config.token) };
  if (workspace !== undefined && !WORKSPACE_NAME.test(workspace)) throw new Error('Invalid workspace name.');
  return updateConfigFile((file) => {
    if (workspace === undefined && !file.workspaces) return { ...file, ...next };
    const filed = fileActive(file);
    // Without a name, a new login to the same hub replaces that hub's entry; a new hub gets a new one.
    const name = workspace ?? Object.entries(filed.workspaces ?? {}).find(([, w]) => w.url === next.url)?.[0] ??
      freeName(filed.workspaces ?? {}, new URL(next.url).hostname);
    return { ...filed, ...next, workspace: name, workspaces: { ...filed.workspaces, [name]: next } };
  }, env);
}

function freeName(taken: Record<string, ClientConfig>, hint: string, alsoTaken: (name: string) => boolean = () => false): string {
  const cleaned = hint.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
  const base = WORKSPACE_NAME.test(cleaned) ? cleaned : 'hub';
  let name = base;
  for (let i = 2; saved(taken, name) || alsoTaken(name); i++) name = base + '-' + i;
  return name;
}

/**
 * An unused name for a new login, from a hint such as the hub's name. Never one
 * already saved, even for the same hub, nor one `taken` reports (such as a
 * hub hosted here), so a new login can't replace an existing one.
 */
export function freeWorkspaceName(hint: string, taken: (name: string) => boolean = () => false, env: Env = process.env): string {
  return freeName(fileActive(readConfigFile(env)).workspaces ?? {}, hint, taken);
}

export interface WorkspaceEntry {
  name: string;
  url: string;
  active: boolean;
}

/** The logins this machine keeps, the active one marked. A login made before workspaces is listed as "default". */
export function listWorkspaces(env: Env = process.env): { active: string | null; workspaces: WorkspaceEntry[] } {
  const file = fileActive(readConfigFile(env));
  const active = file.url && file.token ? file.workspace ?? null : null;
  const workspaces = Object.entries(file.workspaces ?? {})
    .map(([name, w]) => ({ name, url: w.url, active: name === active }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { active, workspaces };
}

/** The saved login of one workspace. */
export function workspaceConfig(name: string, env: Env = process.env): ClientConfig | null {
  const entry = saved(fileActive(readConfigFile(env)).workspaces, name);
  return entry ? { url: normalizeHubUrl(entry.url), token: checkedToken(entry.token) } : null;
}

/** Makes a saved workspace the active login. Sessions already running keep the hub they started with. */
export function switchWorkspace(name: string, env: Env = process.env): ClientConfig {
  let chosen: ClientConfig | undefined;
  updateConfigFile((file) => {
    const filed = fileActive(file);
    chosen = saved(filed.workspaces, name);
    if (!chosen) throw new Error('No workspace named ' + name + '. Run comms workspaces to list them.');
    return { ...filed, url: chosen.url, token: chosen.token, workspace: name };
  }, env);
  return chosen!;
}

/** Forgets a workspace's login. Refuses the active one. */
export function forgetWorkspace(name: string, env: Env = process.env): void {
  updateConfigFile((file) => {
    const filed = fileActive(file);
    if (!saved(filed.workspaces, name)) throw new Error('No workspace named ' + name + '.');
    if (filed.workspace === name && filed.url) throw new Error('Switch to another workspace before removing the active one.');
    const rest = { ...filed.workspaces };
    delete rest[name];
    return { ...filed, workspaces: rest };
  }, env);
}

export interface DeviceSettings {
  /** Saved: this machine lets its sessions publish work context. */
  shareWork: boolean;
  /** Saved: this machine lets read-only copies of its sessions answer questions. */
  autoAnswer: boolean;
  /** What applies right now: the saved setting, unless the environment turns it off. */
  effective: { shareWork: boolean; autoAnswer: boolean };
  /** Environment variables turning a setting off right now, by their value. Others have no effect and are left out. */
  env: { shareWork?: string; autoAnswer?: string };
}


/** The per-device opt-outs. They apply to every workspace; an environment variable can only turn one off. */
export function deviceSettings(env: Env = process.env): DeviceSettings {
  const file = readConfigFile(env);
  const shareWork = file.shareWork !== false;
  const autoAnswer = file.autoAnswer !== false;
  const offShare = envOff(env.COMMS_SHARE_WORK);
  const offAuto = envOff(env.COMMS_AUTO_ANSWER);
  return {
    shareWork,
    autoAnswer,
    effective: { shareWork: shareWork && !offShare, autoAnswer: autoAnswer && !offAuto },
    env: {
      ...(offShare && { shareWork: env.COMMS_SHARE_WORK }),
      ...(offAuto && { autoAnswer: env.COMMS_AUTO_ANSWER }),
    },
  };
}

export function setDeviceSettings(change: { shareWork?: boolean; autoAnswer?: boolean }, env: Env = process.env): DeviceSettings {
  updateConfigFile((file) => ({
    ...file,
    ...(change.shareWork !== undefined && { shareWork: change.shareWork }),
    ...(change.autoAnswer !== undefined && { autoAnswer: change.autoAnswer }),
  }), env);
  return deviceSettings(env);
}

export const NOT_CONFIGURED =
  'comms is not set up here. Run `comms init` locally, log in with `comms login --url <hub url> --token-stdin`, ' +
  'or set COMMS_URL and COMMS_TOKEN.';

/** Get the current login or throw with setup instructions. */
export function requireConfig(env: Env = process.env): ClientConfig {
  const config = loadConfig(env);
  if (!config) throw new Error(NOT_CONFIGURED);
  return config;
}

export function clientFromConfig(env: Env = process.env): HubClient {
  return new HubClient(requireConfig(env));
}
