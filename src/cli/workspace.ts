/**
 * Workspaces: making a hub (`create`), inviting people (`invite`), joining one
 * (`join`), moving between them (`workspaces`, `switch`), controlling a hub
 * hosted here (`hub start|stop|status|share-work`), this device's opt-outs
 * (`device`) and a health check (`doctor`). Every command takes --json.
 *
 * Nothing here exposes a hub to the network unless the command asks for it
 * with --network, and that choice lasts only until the hub stops.
 */
import { userInfo } from 'node:os';
import { HubClient, HubRequestError } from '../client.ts';
import {
  configPath, deviceSettings, freeWorkspaceName, listWorkspaces, loadConfig, normalizeHubUrl, readConfigFile, saveConfig, setDeviceSettings,
  switchWorkspace, workspaceConfig,
} from '../config.ts';
import type { ClientConfig } from '../config.ts';
import { HandleSchema, INVITE_MAX_SECONDS, InviteCodeSchema, PROTOCOL_VERSION, WorkspaceNameSchema } from '../protocol.ts';
import type { HubSettings, User } from '../protocol.ts';
import { VERSION } from '../version.ts';
import { parse, printable, UsageError } from './client.ts';
import type { CliIo } from './client.ts';
import { integrations } from './integrations.ts';
import type { Integration } from './integrations.ts';
import { AGENTS, type AgentName } from './agents.ts';
import { hostedAvailable, hostedConfig, hostedWorkspaces, localStatusFor, manageHosted } from './local.ts';
import type { HostedStatus } from './local.ts';

const json = { type: 'boolean' } as const;
const string = { type: 'string' } as const;

function emit(io: CliIo, asJson: boolean | undefined, result: unknown, lines: string[]): void {
  if (asJson) io.out(JSON.stringify(result));
  else for (const line of lines) io.out(printable(line));
}

function workspaceName(raw: string | undefined, what = 'workspace name'): string {
  const parsed = WorkspaceNameSchema.safeParse(raw);
  if (!parsed.success) throw new UsageError('Invalid ' + what + ': use ' + parsed.error.issues[0]?.message + '.');
  return parsed.data;
}

function handle(raw: string, flag: string): string {
  const parsed = HandleSchema.safeParse(raw);
  if (!parsed.success) throw new UsageError(flag + ' must be ' + parsed.error.issues[0]?.message + '.');
  return parsed.data;
}

/** The person's login name as a handle, for a default. */
function osHandle(): string | null {
  let name: string;
  try { name = userInfo().username; } catch { return null; }
  const cleaned = name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 32);
  return HandleSchema.safeParse(cleaned).success ? cleaned : null;
}

function onOff(raw: string | undefined, flag: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (raw !== 'on' && raw !== 'off') throw new UsageError(flag + ' takes on or off.');
  return raw === 'on';
}

/** 30m, 24h, 7d or plain seconds. */
function duration(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const match = /^(\d+)([smhd]?)$/.exec(raw.trim());
  const seconds = match ? Number(match[1]) * ({ '': 1, s: 1, m: 60, h: 3600, d: 86400 } as const)[match[2] as '' | 's' | 'm' | 'h' | 'd'] : NaN;
  if (!Number.isInteger(seconds) || seconds < 60 || seconds > INVITE_MAX_SECONDS) {
    throw new UsageError('--expires takes a duration from 1m to 30d, such as 30m, 24h or 7d.');
  }
  return seconds;
}

function envOverride(io: CliIo): void {
  if (process.env.COMMS_URL || process.env.COMMS_TOKEN) {
    io.err('Note: COMMS_URL or COMMS_TOKEN is set in this shell and overrides the saved workspace here.');
  }
}

/** The active workspace's name, or the one --workspace names. */
function targetWorkspace(raw: string | undefined): string {
  if (raw !== undefined) return workspaceName(raw);
  const { active } = listWorkspaces();
  if (active) return active;
  throw new UsageError('No active workspace. Pass --workspace <name>, or run comms workspaces.');
}

/** Whether this machine hosts a hub by that name. An unreadable folder counts, to be safe. */
function hostedHere(workspace: string): boolean {
  try {
    return hostedConfig(workspace) !== null;
  } catch {
    return true;
  }
}

function hostedLogin(workspace: string): ClientConfig {
  const config = hostedConfig(workspace);
  if (!config) throw new UsageError('This machine does not host ' + workspace + '. Only its host can start or stop it.');
  return config;
}

async function ownerSettings(config: ClientConfig): Promise<HubSettings | null> {
  try {
    return await new HubClient({ ...config, timeoutMs: 3000 }).hubSettings();
  } catch {
    return null;
  }
}

async function hostedReport(workspace: string, status: HostedStatus) {
  const config = hostedLogin(workspace);
  const settings = status.state === 'stopped' ? null : await ownerSettings(config);
  return {
    workspace, state: status.state, url: config.url, network: status.network,
    addresses: status.network ? settings?.urls ?? [] : [], shareWork: status.shareWork,
  };
}

function hostedLines(report: Awaited<ReturnType<typeof hostedReport>>): string[] {
  if (report.state === 'stopped') return [report.workspace + ' hub stopped.'];
  return [
    report.workspace + ' hub running at ' + report.url + '. Work sharing ' + (report.shareWork ? 'on.' : 'off.'),
    ...(report.network
      ? ['Reachable from your network over plain HTTP at:', ...report.addresses.map((a) => '  ' + a),
        'Use it on a private network or VPN, or put HTTPS in front of it.']
      : ['Only this machine can reach it. To invite people on other machines, restart it with --network.']),
  ];
}

// -- create -------------------------------------------------------------------

async function create(args: string[], io: CliIo): Promise<void> {
  const { values, positionals } = parse(args, {
    user: string, display: string, port: string, network: { type: 'boolean' }, 'share-work': { type: 'boolean' }, json,
  });
  if (positionals.length !== 1) throw new UsageError('Usage: comms create <name> [--user <handle>] [--network] [--share-work]');
  const name = workspaceName(positionals[0]);
  if (name === 'local') throw new UsageError('"local" is the single-player hub. Use comms local start, or pick another name.');
  const owner = values.user !== undefined ? handle(values.user, '--user') : osHandle();
  if (!owner) throw new UsageError('Choose your user name with --user <handle>.');
  if (values.display !== undefined && (!values.display.trim() || values.display.length > 80)) {
    throw new UsageError('--display takes 1 to 80 characters.');
  }
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && (!/^\d+$/.test(values.port!) || port < 1 || port > 65535)) throw new UsageError('--port takes 1 to 65535.');
  if (hostedConfig(name)) throw new UsageError('This machine already hosts ' + name + '. Start it with comms hub start --workspace ' + name + '.');
  if (workspaceConfig(name)) throw new UsageError('A workspace named ' + name + ' is already saved. Choose another name.');

  const status = await manageHosted(name, 'start', {
    shareWork: values['share-work'] === true, network: values.network === true, port,
    owner: { name: owner, displayName: values.display?.trim() ?? null },
  });
  const config = hostedLogin(name);
  const user = await new HubClient(config).me();
  saveConfig(config, process.env, name);
  const report = await hostedReport(name, status);
  envOverride(io);
  emit(io, values.json, { ...report, user }, [
    'Created ' + name + ' as its owner, ' + user.name + '. It is now your active workspace.',
    ...hostedLines(report),
    'Invite people with comms invite. Connect your agents with comms init.',
  ]);
}

// -- hosted hub control -------------------------------------------------------

export async function hostedCommand(action: string, args: string[], io: CliIo): Promise<void> {
  if (action === 'share-work') {
    const { values, positionals } = parse(args, { workspace: string, json });
    const on = onOff(positionals[0], 'share-work');
    if (positionals.length !== 1 || on === undefined) throw new UsageError('Usage: comms hub share-work on|off [--workspace <name>]');
    const workspace = targetWorkspace(values.workspace);
    const config = workspaceConfig(workspace) ?? hostedLogin(workspace);
    const settings = await new HubClient(config).setHubSettings({ shareWork: on });
    emit(io, values.json, { ...settings, workspace }, [
      'Work sharing ' + (settings.shareWork ? 'on' : 'off') + ' for ' + workspace + '.',
      ...(settings.shareWork ? [] : ['The hub erased the work context sessions had published.']),
    ]);
    return;
  }
  const { values, positionals } = parse(args, {
    workspace: string, network: { type: 'boolean' }, 'share-work': string, json,
  });
  if (positionals.length) throw new UsageError('Usage: comms hub ' + action + ' [--workspace <name>]');
  if (action !== 'start' && (values.network || values['share-work'] !== undefined)) {
    throw new UsageError('--network and --share-work apply to comms hub start only.');
  }
  const workspace = targetWorkspace(values.workspace);
  hostedLogin(workspace);
  const shareWork = onOff(values['share-work'], '--share-work');
  const before = action === 'start' ? await manageHosted(workspace, 'status') : null;
  let status = await manageHosted(workspace, action as 'start' | 'stop' | 'status', {
    ...(shareWork !== undefined && { shareWork }), network: values.network === true,
  });
  const warnings: string[] = [];
  if (before && before.state !== 'stopped') {
    if (before.network !== (values.network === true)) {
      warnings.push('Already running ' + (before.network ? 'on the network' : 'on this machine only') +
        '. To change that, run comms hub stop, then comms hub start' + (values.network ? ' --network' : '') + '.');
    }
    if (shareWork !== undefined && shareWork !== before.shareWork) {
      await new HubClient(hostedLogin(workspace)).setHubSettings({ shareWork });
      status = await manageHosted(workspace, 'status');
    }
  }
  const report = await hostedReport(workspace, status);
  emit(io, values.json, { ...report, ...(warnings.length && { warnings }) }, [...warnings, ...hostedLines(report)]);
}

// -- invites ------------------------------------------------------------------

async function invite(args: string[], io: CliIo): Promise<void> {
  const { values, positionals } = parse(args, { name: string, expires: string, workspace: string, json });
  const [sub, id] = positionals;
  const workspace = values.workspace === undefined ? null : workspaceName(values.workspace);
  const config = workspace ? workspaceConfig(workspace) : loadConfig();
  if (!config) throw new UsageError(workspace ? 'No workspace named ' + workspace + '.' : 'Not logged in. Run comms create or comms join first.');
  const client = new HubClient(config);
  if (sub === 'list') {
    if (positionals.length !== 1 || values.name || values.expires) throw new UsageError('Usage: comms invite list');
    const invites = await client.listInvites();
    emit(io, values.json, { invites }, invites.length
      ? invites.map((i) => [i.id, i.status, i.name ?? '-', 'by ' + i.createdBy, 'expires ' + i.expiresAt, i.usedBy ? 'used by ' + i.usedBy : ''].join('\t').trimEnd())
      : ['No invites.']);
    return;
  }
  if (sub === 'revoke') {
    if (positionals.length !== 2 || !id) throw new UsageError('Usage: comms invite revoke <id>');
    const revoked = await client.revokeInvite(id);
    emit(io, values.json, { invite: revoked }, ['Revoked invite ' + revoked.id + '.']);
    return;
  }
  if (positionals.length) throw new UsageError('Usage: comms invite [--name <handle>] [--expires 7d] | list | revoke <id>');
  const created = await client.invite({
    ...(values.name !== undefined && { name: handle(values.name, '--name') }),
    ...(values.expires !== undefined && { expiresInSeconds: duration(values.expires) }),
  });
  emit(io, values.json, created, [
    'Invite ' + created.invite.id + (created.invite.name ? ' for ' + created.invite.name : '') + ', single use, expires ' + created.invite.expiresAt + '.',
    'Shown only now. Send it privately; whoever has it can join once:',
    ...created.links.map((link) => '  ' + link),
    'They run: comms join --stdin, then paste the link.',
    ...(created.localOnly
      ? ['This hub only listens on this machine, so the link works here only. Restart it with comms hub stop and comms hub start --network to invite others.']
      : created.links.some((link) => link.startsWith('http:'))
        ? ['The hub uses plain HTTP: the link, and the token the person gets, can be read on the network. Use a private network or VPN, or HTTPS.']
        : []),
  ]);
}

// -- join ---------------------------------------------------------------------

/** A link is <hub url>/#join=<code>. A bare code needs --url. */
export function parseInvite(raw: string, url?: string): { url: string; code: string } {
  const text = raw.trim();
  let code = text;
  let hub = url;
  const hash = text.indexOf('#join=');
  if (hash >= 0) {
    code = text.slice(hash + '#join='.length);
    hub = hub ?? text.slice(0, hash);
  }
  if (!InviteCodeSchema.safeParse(code).success) throw new UsageError('That is not a comms invite link or code.');
  if (!hub) throw new UsageError('A bare invite code needs --url <hub>.');
  let normalized: string;
  try { normalized = normalizeHubUrl(hub.replace(/\/+$/, '')); } catch (error) { throw new UsageError((error as Error).message); }
  return { url: normalized, code };
}

async function join(args: string[], io: CliIo): Promise<void> {
  const { values, positionals } = parse(args, {
    url: string, name: string, display: string, workspace: string, stdin: { type: 'boolean' }, json,
  });
  if (positionals.length > 1 || (values.stdin ? positionals.length : !positionals.length)) {
    throw new UsageError('Usage: comms join <invite link> | --stdin [--name <handle>] [--workspace <name>]');
  }
  const raw = values.stdin ? await io.stdin('token') : positionals[0]!;
  const { url, code } = parseInvite(raw, values.url);
  // Never send this machine's existing token to a hub named in an invite.
  const anonymous = new HubClient({ url, token: '' });
  const check = await anonymous.checkInvite(code);
  if (!check.valid) throw new Error('This invite is invalid, expired, revoked or already used. Ask for a new one.');
  const name = values.name !== undefined ? handle(values.name, '--name') : check.name ?? osHandle();
  if (!name) throw new UsageError('Choose your user name with --name <handle>.');
  if (check.name && name !== check.name) throw new UsageError('This invite is for ' + check.name + '.');
  // A new login never replaces an existing one, even for the same hub: an owner
  // trying an invite on their own machine must keep their owner login.
  const taken = (candidate: string) => workspaceConfig(candidate) !== null || hostedHere(candidate);
  let workspace: string;
  if (values.workspace !== undefined) {
    workspace = workspaceName(values.workspace);
    if (taken(workspace)) throw new UsageError('A workspace named ' + workspace + ' already exists here. Pass --workspace <another name>.');
  } else {
    const hint = check.workspace && WorkspaceNameSchema.safeParse(check.workspace).success ? check.workspace : new URL(url).hostname;
    workspace = freeWorkspaceName(hint, taken);
  }
  if (values.display !== undefined && (!values.display.trim() || values.display.length > 80)) {
    throw new UsageError('--display takes 1 to 80 characters.');
  }
  const joined = await anonymous.join({ code, name, ...(values.display && { displayName: values.display.trim() }) });
  const config = { url, token: joined.token };
  saveConfig(config, process.env, workspace);
  const active = listWorkspaces().active;
  envOverride(io);
  emit(io, values.json, { workspace: active, url, user: joined.user }, [
    'Joined ' + (active ?? url) + ' as ' + joined.user.name + '. It is now your active workspace.',
    'Connect your agents with comms init. New agent sessions use this workspace.',
  ]);
}

// -- workspaces and switching -------------------------------------------------

async function whoOn(config: ClientConfig): Promise<User | null> {
  try {
    return await new HubClient({ ...config, timeoutMs: 1500 }).me();
  } catch {
    return null;
  }
}

async function workspaces(args: string[], io: CliIo): Promise<void> {
  const { values, positionals } = parse(args, { json });
  if (positionals.length) throw new UsageError('Usage: comms workspaces');
  const saved = listWorkspaces();
  const hosted = new Set(hostedWorkspaces());
  const names = [...new Set([...saved.workspaces.map((w) => w.name), ...hosted])].sort();
  const rows = await Promise.all(names.map(async (name) => {
    const entry = saved.workspaces.find((w) => w.name === name);
    const config = workspaceConfig(name) ?? (hosted.has(name) ? hostedConfig(name) : null);
    const status = hosted.has(name) ? await manageHosted(name, 'status') : null;
    return {
      name, url: entry?.url ?? config?.url ?? null, user: config ? await whoOn(config) : null,
      active: name === saved.active, saved: entry !== undefined,
      hosted: status ? { state: status.state, network: status.network } : null,
    };
  }));
  emit(io, values.json, { active: saved.active, workspaces: rows }, rows.length
    ? rows.map((w) => [w.active ? '*' : ' ', w.name, w.url ?? '-', w.user?.name ?? '-',
      w.hosted ? 'hosted here, ' + w.hosted.state + (w.hosted.network ? ', on the network' : '') : ''].join('\t').trimEnd())
    : ['No workspaces yet. Run comms create <name>, comms join <invite> or comms init.']);
}

async function switchTo(args: string[], io: CliIo): Promise<void> {
  const { values, positionals } = parse(args, { json });
  if (positionals.length !== 1) throw new UsageError('Usage: comms switch <workspace>');
  const name = workspaceName(positionals[0]);
  if (!workspaceConfig(name) && hostedConfig(name)) {
    // A hub hosted here but never saved as a login, such as an old local hub.
    saveConfig(hostedConfig(name)!, process.env, name);
  }
  const config = switchWorkspace(name);
  envOverride(io);
  emit(io, values.json, { workspace: name, url: config.url }, [
    'Switched to ' + name + ' (' + config.url + ').',
    'New agent sessions use it. Sessions already running stay on the workspace they started with until restarted.',
  ]);
}

// -- device -------------------------------------------------------------------

async function device(args: string[], io: CliIo): Promise<void> {
  const { values, positionals } = parse(args, { 'share-work': string, 'auto-answer': string, json });
  if (positionals.length) throw new UsageError('Usage: comms device [--share-work on|off] [--auto-answer on|off]');
  const shareWork = onOff(values['share-work'], '--share-work');
  const autoAnswer = onOff(values['auto-answer'], '--auto-answer');
  const settings = shareWork === undefined && autoAnswer === undefined ? deviceSettings()
    : setDeviceSettings({ ...(shareWork !== undefined && { shareWork }), ...(autoAnswer !== undefined && { autoAnswer }) });
  const state = (key: 'shareWork' | 'autoAnswer', variable: string) => !settings[key] ? 'off'
    : settings.effective[key] ? 'allowed' : 'off for now: ' + variable + '=' + settings.env[key] + ' in this shell';
  emit(io, values.json, settings, [
    'On this device, for every workspace:',
    'Share work context   ' + state('shareWork', 'COMMS_SHARE_WORK'),
    'Automatic answers    ' + state('autoAnswer', 'COMMS_AUTO_ANSWER'),
    'A hub or your policy can still keep either off. Environment variables can only turn them off.',
  ]);
}

// -- doctor -------------------------------------------------------------------

interface Check {
  id: string;
  status: 'ok' | 'warn' | 'fail';
  message: string;
  fix?: string;
}

function agentCheck(agent: AgentName, found: Integration): Check {
  const id = 'agent.' + agent;
  const fix = 'comms install ' + agent;
  if (found.needsHook) return { id, status: 'warn', message: 'Cursor needs the per-chat identity hook.',
    fix: fix + (found.scope === 'project' ? ' --scope project' : '') };
  if (found.state === 'ours') return { id, status: 'ok', message: agent + ' is connected (' + found.scope + ' scope).' };
  if (found.state === 'none') return { id, status: 'warn', message: agent + ' is not connected.', fix };
  if (found.state === 'other') {
    const name = agent === 'claude-desktop' ? 'comms-chat' : 'comms';
    return { id, status: 'fail', message: agent + ' has a different server named ' + name + ' in ' + found.file + '.', fix: 'Remove or rename it, then run ' + fix };
  }
  return { id, status: 'fail', message: 'Could not read ' + agent + ' settings: ' + (found.error ?? 'unknown error'), fix: 'Check ' + found.file };
}

async function doctor(args: string[], io: CliIo): Promise<boolean> {
  const { values, positionals } = parse(args, { json });
  if (positionals.length) throw new UsageError('Usage: comms doctor');
  const checks: Check[] = [];
  let config: ClientConfig | null = null;
  let active: string | null = null;
  try {
    readConfigFile();
    config = loadConfig();
    active = listWorkspaces().active;
    checks.push({ id: 'config', status: 'ok', message: 'Settings readable at ' + configPath() + '.' });
  } catch (error) {
    checks.push({ id: 'config', status: 'fail', message: (error as Error).message, fix: 'Fix or move ' + configPath() });
  }
  const viaEnv = !!(process.env.COMMS_URL && process.env.COMMS_TOKEN);
  if (!config) {
    checks.push({ id: 'workspace', status: 'fail', message: 'Not connected to any hub.', fix: 'comms init, comms create <name> or comms join <invite>' });
  } else {
    checks.push({ id: 'workspace', status: 'ok', message: viaEnv ? 'Using COMMS_URL and COMMS_TOKEN from the environment.' : 'Active workspace ' + (active ?? 'default') + ' at ' + config.url + '.' });
    const local = !viaEnv && active ? hostedConfig(active) : null;
    const hosted = local && config.url === local.url && config.token === local.token;
    let status: HostedStatus | null = null;
    if (hosted) {
      status = await manageHosted(active!, 'status');
      checks.push(status.state === 'stopped'
        ? { id: 'hub.hosted', status: 'fail', message: 'This machine hosts ' + active + ', and its hub is stopped.', fix: 'comms hub start' }
        : { id: 'hub.hosted', status: 'ok', message: 'This machine hosts ' + active + '; its hub is running.' });
    }
    const client = new HubClient({ ...config, timeoutMs: 3000 });
    try {
      status ??= await localStatusFor(config.url);
      if (status && !hostedAvailable(status, config.url)) throw new Error('The local hub is not running at the saved address.');
      const health = await client.health();
      checks.push({ id: 'hub.reachable', status: 'ok', message: 'Hub reachable at ' + config.url + '.' });
      checks.push(health.protocol !== PROTOCOL_VERSION
        ? { id: 'hub.version', status: 'fail', message: 'Hub speaks protocol ' + health.protocol + '; this comms speaks ' + PROTOCOL_VERSION + '.', fix: 'Update comms here or on the hub' }
        : health.version !== VERSION
          ? { id: 'hub.version', status: 'warn', message: 'Hub runs comms ' + health.version + '; this machine has ' + VERSION + '.' }
          : { id: 'hub.version', status: 'ok', message: 'Hub and this machine both run comms ' + VERSION + '.' });
      try {
        const user = await client.me();
        checks.push({ id: 'hub.token', status: 'ok', message: 'Signed in as ' + user.name + (user.role === 'owner' ? ', an owner.' : '.') });
      } catch (error) {
        const revoked = error instanceof HubRequestError && error.code === 'unauthorized';
        checks.push({ id: 'hub.token', status: 'fail', message: revoked ? 'The hub does not accept this login any more.' : (error as Error).message, fix: 'Ask an owner for a new invite and run comms join' });
      }
    } catch (error) {
      checks.push({ id: 'hub.reachable', status: 'fail', message: (error as Error).message, fix: hosted ? 'comms hub start' : 'Check the network, or ask the hub host whether it is running' });
    }
    const loopback = /^http:\/\/(127\.|localhost|\[::1\])/.test(config.url);
    checks.push(status?.network
      ? { id: 'hub.network', status: 'warn', message: 'Your hub is reachable from your network over plain HTTP.', fix: 'Use a private network or VPN, or put HTTPS in front of it' }
      : loopback || config.url.startsWith('https:')
        ? { id: 'hub.network', status: 'ok', message: loopback ? 'The hub is on this machine.' : 'The connection uses HTTPS.' }
        : { id: 'hub.network', status: 'warn', message: 'Your token and messages travel over plain HTTP.', fix: 'Use a private network or VPN, or HTTPS' });
  }
  const agents = await integrations();
  for (const agent of AGENTS) checks.push(agentCheck(agent, agents[agent]));
  try {
    const device = deviceSettings();
    const why = (key: 'shareWork' | 'autoAnswer', variable: string) => device.effective[key] ? 'allowed'
      : device[key] ? 'off, because ' + variable + '=' + device.env[key] : 'off';
    checks.push({ id: 'device.shareWork', status: 'ok', message: 'Work context sharing ' + why('shareWork', 'COMMS_SHARE_WORK') + ' on this device.' });
    checks.push({ id: 'device.autoAnswer', status: 'ok', message: 'Automatic answers ' + why('autoAnswer', 'COMMS_AUTO_ANSWER') + ' on this device.' });
  } catch {
    // The config check already reported this.
  }
  const ok = !checks.some((c) => c.status === 'fail');
  const agentStates = Object.fromEntries(Object.entries(agents).map(([name, a]) =>
    [name, { state: a.state, scope: a.scope, ...(a.needsHook && { needsHook: true }) }]));
  const mark = { ok: 'ok  ', warn: 'warn', fail: 'FAIL' } as const;
  emit(io, values.json, { ok, workspace: active, checks, agents: agentStates },
    checks.map((c) => mark[c.status] + '  ' + c.message + (c.fix ? '  → ' + c.fix : '')));
  return ok;
}

/** Runs a workspace command. Resolves false when doctor found a failure. */
export async function workspaceCommand(command: string, args: string[], io: CliIo): Promise<boolean> {
  if (command === 'create') await create(args, io);
  else if (command === 'invite') await invite(args, io);
  else if (command === 'join') await join(args, io);
  else if (command === 'workspaces') await workspaces(args, io);
  else if (command === 'switch') await switchTo(args, io);
  else if (command === 'device') await device(args, io);
  else if (command === 'doctor') return doctor(args, io);
  else throw new UsageError('Unknown command ' + command + '.');
  return true;
}
