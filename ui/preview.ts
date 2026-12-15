/** An offline, in-memory driver. Never loads credentials or calls the desktop service. */
import type { DesktopState, RequestAction, Result } from '../src/cli/desktop-protocol.ts';
import { chooseRoute, resolvePerson } from '../src/hub/route.ts';
import { assignmentOptions, type RoutingData } from '../src/routing-controls.ts';
import type { Session, Tell } from '../src/protocol.ts';
import { showDesktop } from './desktop.ts';

const now = () => new Date().toISOString();
const samples = [
  ['vishvah/api', 'claude-code', 'MacBook Pro', 'Adding webhooks', 'orders', 'src/orders.ts'],
  ['maya/checkout', 'codex', 'Maya’s Studio', 'Retrying payments', 'checkout', 'src/retry.ts'],
  ['adam/infra', 'cursor', 'Linux desktop', 'Scaling deployment workers', 'infra', 'pool.toml'],
  ['vishvah/web', 'cursor', 'MacBook Pro', 'Building receipts', 'checkout', 'src/orders.ts'],
  ['vishvah/review', 'cursor', 'MacBook Pro', 'Reviewing refunds', 'checkout', 'src/refunds.ts'],
  ['adam/accounts', 'claude-code', 'Adam’s Mac', 'Fixing sign-in redirects', 'identity', 'src/signIn.ts'],
] as const;
const workspaces = new Map<string, DesktopState>();
function make(name: string, user: string, hosted: boolean, network: boolean, shareWork: boolean, populate = false) {
  const url = hosted ? 'http://127.0.0.1:' + (4477 + workspaces.size) : 'https://' + name + '.example';
  const sessions = populate ? samples.map(([address, agent, host, summary, repo, file], i): Session => ({
    id: 's_' + i, name: address, user: address.split('/')[0]!, agent, host, summary, repo: repo && name + '/' + repo, branch: repo && 'feat/' + address.split('/')[1],
    work: file && { files: [file], uncommittedCount: 1, commits: [summary] }, dir: null,
    lastSeenAt: new Date(Date.now() - 1800 * i).toISOString(), createdAt: now(),
    status: 'online',
  })) : [];
  const workspace: DesktopState = {
    revision: '', workspaces: [], active: name, user, url, hosted, owner: hosted, network, shareWork, sessions,
    online: true, stopped: false, addresses: [], invites: [], checks: [],
    device: { shareWork: true, autoAnswer: true, env: {} }, agents: {
      'claude-desktop': { state: 'none', scope: null },
      claude: { state: 'ours', scope: 'user' }, codex: { state: 'ours', scope: 'user' }, cursor: { state: 'ours', scope: 'user' },
    },
    policy: { receiveFrom: '*', receiveRequestsFrom: '*', autoAnswer: { enabled: false, from: [] } }, overrides: {},
  };
  if (workspaces.has(name)) throw new Error('That workspace name is taken. Choose another name.');
  workspaces.set(name, workspace);
  return workspace;
}
// Use the production matcher on fictitious sessions. Queue and receipt
// changes stay in memory and are isolated per preview workspace.
const routes = new WeakMap<DesktopState, RoutingData>();
function routing(state: DesktopState) {
  if (!routes.has(state)) {
    const demo = state.active === 'northstar';
    const createdAt = now();
    routes.set(state, {
      settings: { defaultSession: null },
      sessions: state.sessions.filter(s => s.user === state.user),
      pending: demo ? [{
        id: 't_waiting', eligible: [], kind: 'question', from: { id: 's_1', user: 'maya', name: 'maya/checkout' },
        body: 'Which version should we use for the demo tomorrow?', reason: 'No clear match',
        createdAt, expiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
      }] : [],
      sent: [],
    });
  }
  const data = routes.get(state)!;
  data.pending = assignmentOptions(data.pending, data.sessions, { policy: state.policy!, overrides: state.overrides });
  return data;
}

let current = make('northstar', 'vishvah', true, true, true, true);
make('personal', 'vishvah', true, false, false);
const { agents, device } = current;
let started: string | null = now();
let login = false;
function service() {
  const state = !started ? 'stopped' : current.online ? 'online' : current.stopped ? 'hub-stopped' : 'offline';
  return {
    running: !!started, login, since: started, workspace: current.active, state: state as 'online' | 'offline' | 'stopped' | 'hub-stopped',
    checkedAt: started && now(), retryAt: null, pending: current.online && started ? routing(current).pending.length : 0,
  };
}
const codes = new Map<string, { name: string; id: string }>();
const simulate: RequestAction = async action => {
  const result: Result = { state: current };
  switch (action.type) {
    case 'service': return { service: service(), revision: current.revision };
    case 'login': login = action.enabled; break;
    case 'background': started = action.enabled ? now() : null; break;
    case 'routing': return { routing: routing(current) };
    case 'assign': case 'dismiss': {
      const data = routing(current);
      const index = data.pending.findIndex(item => item.id === action.id);
      if (index < 0) throw new Error('This message is no longer waiting.');
      data.pending.splice(index, 1);
      return { changed: true };
    }
    case 'fallback': {
      const data = routing(current);
      const target = data.sessions.find(s => s.id === action.session);
      data.settings.defaultSession = target ? { id: target.id, name: target.name } : null;
      if (target) data.pending = data.pending.filter(item => !item.eligible.includes(target.id));
      return { changed: true };
    }
    case 'tell': {
      const data = routing(current);
      const names = new Set([current.user, ...current.sessions.map(s => s.user)]);
      const account = resolvePerson(action.person, [...names].map(name => ({ name, createdAt: now(), displayName: null })));
      if (!account || account === 'ambiguous') throw new Error('Choose someone in this preview workspace. Try Adam or Maya in northstar.');
      const from = { id: 's_human', user: current.user, name: current.user + '/human' };
      const sender: Session = { ...from, agent: 'human', repo: null, dir: null, host: null, branch: null,
        work: null, status: 'online', summary: null, createdAt: now(), lastSeenAt: now() };
      const candidates = current.sessions.filter(s => s.user === account.name).map(s => ({
        ...s, work: current.shareWork && (s.user !== current.user || device.shareWork) ? s.work : null,
      }));
      const { session, reason } = chooseRoute({ sender, candidates, body: action.body,
        defaultSessionId: data.settings.defaultSession?.id });
      const id = 't_preview_' + data.sent.length;
      const tell: Tell = { id, from, kind: action.kind ?? 'note', person: account.name, createdAt: now(), updatedAt: now(),
        status: session ? 'delivered' : 'queued', to: session && { id: session.id, name: session.name },
        messageId: session ? 'm_' + id : null, reason: session ? session.name + ' · ' + reason : 'Waiting for a session' };
      data.sent.unshift(tell);
      return { tell };
    }
    case 'create': current = make(action.workspace, action.user, true, action.network, action.shareWork); break;
    case 'join': {
      const demo = action.link === 'https://lattice.example/#join=sample';
      const shared = codes.get(action.link);
      const source = shared && workspaces.get(shared.name);
      const invitation = source && source.invites.find(i => i.id === shared.id);
      if (!demo && (!invitation || invitation.status !== 'pending' || Date.parse(invitation.expiresAt) < Date.now())) {
        throw new Error('Use the sample invite or a valid preview link from Invitations.');
      }
      if (invitation?.name && action.user !== invitation.name) throw new Error('This invite is for ' + invitation.name + '.');
      const base = shared?.name || 'lattice';
      let alias = base;
      for (let i = 2; workspaces.has(alias); i++) alias = base + '-' + i;
      if (source && !source.online) throw new Error('Start the hub before using this invitation.');
      current = make(action.workspace || alias, action.user, false, true, source?.shareWork ?? true, !source);
      if (invitation && source) {
        invitation.status = 'used';
        invitation.usedBy = action.user;
        current.sessions = source.sessions;
        current.url = source.url;
      }
      break;
    }
    case 'switch': current = workspaces.get(action.workspace)!; break;
    case 'start': current.stopped = false; current.online = true; current.network = action.network; break;
    case 'stop': current.stopped = true; current.online = false; current.network = false; break;
    case 'integration': agents[action.agent] = { state: action.install ? 'ours' : 'none', scope: action.install ? 'user' : null }; break;
    case 'policy': current.policy = action.policy; break;
    case 'sessionPolicy': {
      if (!current.sessions.some(s => s.id === action.id && s.user === current.user)) {
        throw new Error('Only the person who owns this session can change its permissions.');
      }
      if (Object.keys(action.overrides).length) current.overrides![action.id] = action.overrides;
      else delete current.overrides![action.id];
      break;
    }
    case 'share': current.shareWork = action.enabled; break;
    case 'device': device[action.key] = action.enabled; break;
    case 'invite': {
      const id = 'preview-' + current.invites.length;
      const code = 'example-' + current.active + '-' + id;
      const link = 'https://' + current.active + '.example/#join=' + code;
      const invite = { id, name: action.name || null, createdBy: current.user, createdAt: now(),
        expiresAt: new Date(Date.now() + action.expiresInSeconds * 1000).toISOString(), status: 'pending' as const, usedBy: null };
      current.invites.unshift(invite);
      codes.set(link, { id, name: current.active! });
      result.invite = { invite, link, links: [link], localOnly: !current.network, code };
      break;
    }
    case 'revoke': current.invites.find(i => i.id === action.id)!.status = 'revoked'; break;
  }
  result.state = {
    ...current, service: service(), agents, device, addresses: current.hosted && current.network ? ['http://192.0.2.42:' + new URL(current.url).port] : [],
    workspaces: Array.from(workspaces, ([name, {url, user}]) => ({ name, url, user })),
    sessions: current.sessions.map(s => ({ ...s, work: current.shareWork && (s.user !== current.user || device.shareWork) ? s.work : null })),
    checks: [
      { id: 'hub.reachable', status: current.online ? 'ok' : 'fail', message: current.online ? 'Hub is reachable' : 'Start your hub in Hub settings.' },
      ...Object.entries(agents).map(([name, agent]) => ({ id: 'agent.' + name, status: agent.state === 'ours' ? 'ok' as const : 'warn' as const,
        message: name + (agent.state === 'ours' ? ' integration installed' : ' integration available in Agents') })),
    ],
  };
  return result;
};
void showDesktop(simulate, true);
