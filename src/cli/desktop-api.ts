import { createHmac, randomBytes } from 'node:crypto';
import { HubClient } from '../client.ts';
import { deviceSettings, listWorkspaces, loadConfig, readConfigFile, setDeviceSettings } from '../config.ts';
import { hostedAvailable, hostedConfig, hostedWorkspaces, localStatusFor } from './local.ts';
import { ensureService, refreshService, serviceStatus, setLogin, stopService } from './service.ts';
import { integrations } from './integrations.ts';
import { changeRouting, routingData } from '../routing-controls.ts';
import { human, type CliIo } from './client.ts';
import type { Action, BackgroundStatus, DesktopState, Overview, ResponseData } from './desktop-protocol.ts';
import type { CreateInviteResponse } from '../protocol.ts';
import { Decisions } from '../decisions.ts';
import { TaskManager } from '../tasks/manager.ts';
import { ownRequest, requestTask } from '../tasks/proposal.ts';

export type Dispatcher = (argv: string[], io: CliIo) => Promise<number>;
type Invoke = (args: string[], input?: string) => Promise<string[]>;

// Detect another tab or terminal changing the active login between rendering
// a form and submitting it. The browser never needs the actual hub credential.
const salt = randomBytes(32);
function revision() {
  return createHmac('sha256', salt).update(JSON.stringify([readConfigFile(), loadConfig()])).digest('hex');
}

async function run(runCli: Dispatcher, args: string[], input = '') {
  const output: string[] = [];
  const errors: string[] = [];
  const code = await runCli(args, {
    out: line => output.push(line), err: line => errors.push(line),
    stdin: async () => input, interactive: false,
  });
  if (code && (args[0] !== 'doctor' || errors.length)) throw new Error(errors.at(-1) || 'Command failed.');
  return output;
}

// Read only the sender's recent receipts. No inbox, message bodies, or
// other people's traffic is part of the session map.
async function overview(client: HubClient): Promise<Overview> {
  const [{ policy, overrides }, sessions, recent] = await Promise.all([
    client.getPolicies(), client.listSessions(), client.tells(10).catch(() => undefined),
  ]);
  return { policy, overrides, sessions, recent };
}

async function backgroundStatus(): Promise<BackgroundStatus> {
  const { running, state, checkedAt, retryAt, workspace, login, pending, tasks, since } = await serviceStatus();
  return { running, state, checkedAt, retryAt, workspace, login, pending, tasks, since };
}

let activeTasks: { revision: string; manager: TaskManager } | undefined;
export function closeDesktopTasks() {
  activeTasks?.manager.close();
  activeTasks = undefined;
}

async function snapshot(cli: Invoke): Promise<DesktopState> {
  const before = revision();
  const saved = listWorkspaces();
  const config = loadConfig();
  const override = !!(process.env.COMMS_URL || process.env.COMMS_TOKEN);
  const active = override ? 'Environment' : saved.active;
  const local = saved.active && !override ? hostedConfig(saved.active) : null;
  const hosted = !!(config && local && config.url === local.url && config.token === local.token);
  const workspaces = saved.workspaces.map(({ name, url }) => ({ name, url }));
  for (const name of hostedWorkspaces()) {
    if (workspaces.some(w => w.name === name)) continue;
    const login = hostedConfig(name);
    if (login) workspaces.push({ name, url: login.url });
  }
  const [report, host, service] = await Promise.all([
    cli(['doctor', '--json']),
    config ? localStatusFor(config.url) : null,
    backgroundStatus().catch(() => undefined),
  ]);
  const { agents, checks } = JSON.parse(report[0]!) as Pick<DesktopState, 'agents' | 'checks'>;
  const { effective, env } = deviceSettings();
  const state: DesktopState = {
    service, active, user: '', owner: false, hosted, agents, checks, workspaces, url: config?.url || '',
    device: { ...effective, env: {
      ...(env.shareWork !== undefined && {shareWork: false}), ...(env.autoAnswer !== undefined && {autoAnswer: false}),
    } },
    network: host?.network ?? false, stopped: !!host && !hostedAvailable(host, config!.url), online: false,
    shareWork: host?.shareWork ?? false, addresses: [], sessions: [], policy: null, invites: [], revision: before,
  };
  if (override) state.error = 'This terminal overrides the saved login. Unset COMMS_URL and COMMS_TOKEN to manage saved workspaces.';
  if (config && !state.stopped) {
    const client = new HubClient({ ...config, timeoutMs: 3500 });
    try {
      const user = await client.me();
      state.online = true;
      state.user = user.name;
      state.owner = user.role === 'owner';
      const [data, info, invites] = await Promise.all([
        overview(client), state.owner ? client.hubSettings() : client.health(),
        state.owner ? client.listInvites() : [],
      ]);
      Object.assign(state, data);
      state.invites = invites;
      state.shareWork = 'shareWork' in info ? info.shareWork : !!info.features?.shareWork;
      if ('urls' in info) state.addresses = info.urls;
    } catch (err) {
      state.error = err instanceof Error ? err.message : 'Could not load the hub.';
    }
  }
  if (before !== revision()) throw new Error('Your login changed. Refresh the page to continue.');
  return state;
}

/** Only typed desktop actions can reach CLI commands. No shell or arbitrary command input. */
export async function desktopRequest(dispatch: Dispatcher, action: Action, expected: string): Promise<ResponseData> {
  const cli: Invoke = (args, input) => run(dispatch, args, input);
  if (activeTasks && activeTasks.revision !== revision()) closeDesktopTasks();
  if (action.type === 'status') return { state: await snapshot(cli) };
  if (action.type === 'service') return { service: await backgroundStatus(), revision: revision() };
  if (revision() !== expected) throw new Error('Settings changed since you opened this page. Refresh and try again.');
  if ((process.env.COMMS_URL || process.env.COMMS_TOKEN) && ['switch', 'create', 'join', 'start', 'stop'].includes(action.type)) {
    throw new Error('The environment overrides workspace selection. Run comms desktop without COMMS_URL or COMMS_TOKEN.');
  }
  const config = loadConfig();
  async function checkConnection() {
    if (!config) throw new Error('Choose a workspace first.');
    if (expected !== revision()) throw new Error('Your login changed. Refresh the page to continue.');
    const local = await localStatusFor(config.url);
    if (local && !hostedAvailable(local, config.url)) {
      throw new Error('Your local hub is stopped. Start it in Hub settings to reconnect.');
    }
    if (expected !== revision()) throw new Error('Your login changed. Refresh the page to continue.');
  }
  if (config && ['overview', 'routing', 'tell', 'fallback', 'assign', 'dismiss', 'policy', 'sessionPolicy', 'invite', 'revoke', 'share', 'propose'].includes(action.type)) {
    await checkConnection();
  }
  function client() {
    if (!config) throw new Error('Choose a workspace first.');
    return new HubClient(config);
  }
  let invite: CreateInviteResponse | undefined;
  switch (action.type) {
    case 'decisions': case 'answerDecision': case 'declineDecision': {
      if (!config) throw new Error('Choose a workspace first.');
      const desk = new Decisions(config, checkConnection);
      if (action.type === 'decisions') return { decisions: await desk.list() };
      if (action.type === 'declineDecision') await desk.decline(action.id, action.proof);
      else await desk.answer(action.id, action.proof, action.body);
      return { changed: true };
    }
    case 'tasks': case 'enableTasks': case 'runTask': case 'declineTask': case 'laterTask':
    case 'releaseTask': case 'cancelTask': case 'revokeTaskGrant': {
      // People can inspect and withdraw local consent even during an outage.
      if (action.type === 'tasks' && action.localOnly) return { grants: activeTasks?.manager.permissions() ?? [] };
      if (action.type === 'revokeTaskGrant') {
        await activeTasks?.manager.act(action);
        return { changed: true };
      }
      if (!config) throw new Error('Choose a workspace first.');
      await checkConnection();
      if (activeTasks?.revision !== expected) {
        closeDesktopTasks();
        activeTasks = { revision: expected, manager: new TaskManager(config, checkConnection) };
      }
      const { manager } = activeTasks;
      if (action.type === 'tasks') return { tasks: await manager.board() };
      await manager.act(action);
      refreshService();
      return { changed: true };
    }
    case 'propose': {
      const { type, ...request } = action;
      const hub = client();
      const sender = await human(hub);
      await checkConnection();
      const { task } = await hub.createTask({ ...request, from: sender.id });
      return { task };
    }
    case 'login':
      setLogin(action.enabled);
      break;
    case 'background': {
      const current = await serviceStatus();
      if (current.since !== action.expectedSince) throw new Error('Service changed. Refresh and try again.');
      if (action.enabled) await ensureService();
      else if (current.running) {
        if (current.pid === process.pid) return { closing: true };
        if (!action.expectedSince || !await stopService(action.expectedSince)) {
          throw new Error('Service changed. Refresh and try again.');
        }
      }
      break;
    }
    case 'routing': {
      const hub = client();
      const data = await routingData(hub, (await hub.me()).name);
      if (expected !== revision()) throw new Error('Your login changed. Refresh the page to continue.');
      return { routing: data };
    }
    case 'fallback': case 'assign': case 'dismiss':
      await changeRouting(client(), action);
      refreshService();
      return { changed: true };
    case 'tell': {
      const hub = client();
      const { type, ...request } = action;
      const { person, body, kind, requestId } = request;
      const sender = await human(hub);
      if (expected !== revision()) throw new Error('Your login changed. Refresh the page to continue.');
      if (kind === 'request' && !await ownRequest(hub, sender.user, { person })) {
        const { task } = await hub.createTask(requestTask(sender.id, { person }, body, requestId));
        return { task };
      }
      const { tell } = await hub.tell({ ...request, from: sender.id });
      return { tell };
    }
    case 'overview': {
      if (!config) throw new Error('Choose a workspace first.');
      const data = await overview(new HubClient({ ...config, timeoutMs: 3500 }));
      if (expected !== revision()) throw new Error('Your login changed. Refresh the page to continue.');
      return { overview: data };
    }
    case 'create':
      await cli(['create', action.workspace, '--user', action.user, ...(action.network ? ['--network'] : []),
        ...(action.shareWork ? ['--share-work'] : [])]);
      break;
    case 'join':
      await cli(['join', '--stdin', '--name', action.user, ...(action.workspace ? ['--workspace', action.workspace] : [])], action.link);
      break;
    case 'switch':
      await cli(['switch', action.workspace]);
      break;
    case 'start': case 'stop': {
      const { active } = listWorkspaces();
      const local = active && hostedConfig(active);
      if (!active || !local || config?.url !== local.url || config.token !== local.token) {
        throw new Error('This workspace is not hosted here.');
      }
      await cli(['hub', action.type, '--workspace', active, ...(action.type === 'start' && action.network ? ['--network'] : [])]);
      break;
    }
    case 'policy':
      await client().setPolicy(action.policy, action.expected);
      break;
    case 'sessionPolicy':
      await client().setSessionPolicy(action.id, action.overrides, action.expected, action.expectedDefaults);
      break;
    case 'invite':
      invite = await client().invite({name: action.name, expiresInSeconds: action.expiresInSeconds});
      break;
    case 'revoke':
      await client().revokeInvite(action.id);
      break;
    case 'share':
      await client().setHubSettings({shareWork: action.enabled});
      break;
    case 'device':
      setDeviceSettings({ [action.key]: action.enabled });
      break;
    case 'integration': {
      const found = (await integrations())[action.agent];
      const update = (action.agent === 'cursor' || action.agent === 'antigravity') && action.install && found.needsHook;
      if (found.scope === 'project' || found.state !== (action.install && !update ? 'none' : 'ours')) {
        throw new Error('The agent registration changed or is managed elsewhere. Refresh and check Diagnostics.');
      }
      await cli([action.install ? 'install' : 'uninstall', action.agent, '--scope', 'user']);
      break;
    }
  }
  if (expected !== revision()) closeDesktopTasks();
  if (['create', 'join', 'switch', 'start', 'stop'].includes(action.type)) refreshService();
  return { state: await snapshot(cli), ...(invite && { invite }) };
}
