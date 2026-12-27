/** An offline, in-memory driver. Never loads credentials or calls the desktop service. */
import type { DesktopState, RequestAction, Result } from '../src/cli/desktop-protocol.ts';
import { chooseRoute, resolvePerson } from '../src/hub/route.ts';
import { assignmentOptions, type RoutingData } from '../src/routing-controls.ts';
import { ROUTING_LIMITS } from '../src/routing-limits.ts';
import type { Session, Tell, TellKind, Task, OwnerTask } from '../src/protocol.ts';
import type { TaskBoard } from '../src/tasks/controls.ts';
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
      claude: { state: 'ours', scope: 'user' }, codex: { state: 'ours', scope: 'user' },
      antigravity: { state: 'ours', scope: 'user' }, cursor: { state: 'ours', scope: 'user' },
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
  data.sent = data.sent.map(t => {
    if (!t.decisionExpiresAt) return t;
    const deadline = Date.parse(t.decisionExpiresAt);
    if (t.status === 'queued' && t.queueExpiresAt && Date.parse(t.queueExpiresAt) <= Date.now()) {
      return { ...t, status: 'expired', reason: 'No session received it before it expired.' };
    }
    return t.decisionStatus === 'pending' && deadline <= Date.now() ? { ...t, decisionStatus: 'expired' } : t;
  });
  data.pending = assignmentOptions(data.pending, data.sessions, { policy: state.policy!, overrides: state.overrides });
  return data;
}

let current = make('northstar', 'vishvah', true, true, true, true);
make('personal', 'vishvah', true, false, false);
const { agents, device } = current;

const boards = new WeakMap<DesktopState, TaskBoard>();
function board() {
  const saved = boards.get(current);
  if (saved) return saved;
  const sessions = current.sessions.filter(s => s.user === current.user).map(s => ({ ...s, binding: 'preview' }));
  const data: TaskBoard = { enabled: true, sessions, incoming: [], sent: [], grants: [], proofs: {} };
  if (current.active === 'northstar') {
    data.sent.push({
      id: 'k_preview_redirect', from: { id: 's_3', user: current.user, name: current.user + '/web' },
      to: { user: 'adam', session: { id: 's_5', name: 'adam/accounts' } }, kind: 'patch',
      title: 'Keep the return path after sign-in', body: 'Preserve the intended page when redirecting to login.',
      status: 'released', reason: 'Shared by Adam', edited: false, revision: 5,
      result: { kind: 'patch', summary: 'Encode the return path as a query parameter.',
        patch: '--- a/signIn.ts\n+++ b/signIn.ts\n@@ -1,3 +1,3 @@\n function signIn(path: string) {\n-  return "/login";\n+  return "/login?next=" + encodeURIComponent(path);\n }\n' },
      createdAt: now(), updatedAt: now(), expiresAt: new Date(Date.now() + 30 * 86400000).toISOString(),
    });
    for (const [i, sender, kind, title, body] of [
      [1, 'maya/checkout', 'review', 'Check duplicate webhook deliveries', 'Could you check whether a retried payment sends a second receipt? I want to avoid two emails for the same order.'],
      [5, 'adam/accounts', 'tests', 'Cover expired sign-in links', 'Draft a test for the redirect when a customer opens an expired link.'],
    ] as const) {
      const id = 'k_preview_' + i;
      const t: OwnerTask = {
        id, from: { id: 's_' + i, user: sender.split('/')[0]!, name: sender },
        to: { user: current.user, session: sessions[i === 1 ? 0 : 1]! }, kind, title, body, status: 'proposed',
        reason: 'Waiting for review', edited: false, revision: 1, result: null, createdAt: now(), updatedAt: now(),
        expiresAt: new Date(Date.now() + 7 * 86400000).toISOString(), instructions: null, suggestedFiles: [],
        approvedBy: null, route: { reason: 'Matching work topic', candidates: sessions },
        run: null, resultHash: null, retries: 0, laterUntil: null,
      };
      data.incoming.push(t);
      data.proofs[id] = 'preview';
    }
  }
  boards.set(current, data);
  return data;
}

function simulateTell(person: string, body: string, kind: TellKind = 'note', source?: Session, ttl = 604800): Tell {
  const data = routing(current);
  const names = new Set([current.user, ...current.sessions.map(s => s.user)]);
  const account = resolvePerson(person, [...names].map(name => ({ name, createdAt: now(), displayName: null })));
  if (!account || account === 'ambiguous') throw new Error('Choose someone in this preview workspace. Try Adam or Maya in northstar.');
  const sender: Session = source ?? {
    id: 's_human', user: current.user, name: current.user + '/human', agent: 'human',
    repo: null, dir: null, host: null, branch: null, work: null, status: 'online', summary: null, createdAt: now(), lastSeenAt: now(),
  };
  const visibleWork = (s: Session) => ({
    ...s, work: current.shareWork && (s.user !== current.user || device.shareWork) ? s.work : null,
  });
  const candidates = current.sessions.filter(s => s.user === account.name).map(visibleWork);
  const { session, reason } = chooseRoute({ sender: visibleWork(sender), candidates, body,
    defaultSessionId: account.name === current.user ? data.settings.defaultSession?.id : null });
  const id = 't_preview_' + data.sent.length;
  const from = { id: sender.id, user: sender.user, name: sender.name };
  const tell: Tell = { id, from, kind, person: account.name, createdAt: now(), updatedAt: now(),
    status: session ? 'delivered' : 'queued', to: session && { id: session.id, name: session.name },
    messageId: session ? 'm_' + id : null, reason: session ? 'sent to ' + session.name + ': ' + reason : 'Waiting for a session' };
  if (kind === 'decision') {
    tell.decisionExpiresAt = new Date(Date.parse(tell.createdAt) + ttl * 1000).toISOString();
    if (session) tell.decisionStatus = 'pending';
    else tell.queueExpiresAt = new Date(Date.parse(tell.createdAt) + Math.min(ttl, ROUTING_LIMITS.queuedDays * 86400) * 1000).toISOString();
  }
  data.sent.unshift(tell);
  return tell;
}

function examples() {
  if (current.active !== 'northstar') return [];
  const source = current.sessions[0]!;
  return [
    { label: 'Auth fix', body: 'The sign-in redirect is fixed.' },
    { label: 'Deployment', body: 'The deployment workers are ready.' },
    { label: 'No clear topic', body: 'Thanks for the update!' },
  ].map(({ label, body }) => ({ label, body, run: () => simulateTell('Adam', body, 'note', source) }));
}

let started: string | null = now();
let login = false;
function service() {
  const state = !started ? 'stopped' : current.online ? 'online' : current.stopped ? 'hub-stopped' : 'offline';
  return {
    running: !!started, login, since: started, workspace: current.active, state: state as 'online' | 'offline' | 'stopped' | 'hub-stopped',
    checkedAt: started && now(), retryAt: null, pending: current.online && started ? routing(current).pending.length : 0,
    tasks: board().incoming.filter(t => !t.laterUntil && ['proposed', 'ready'].includes(t.status)).length,
  };
}
const codes = new Map<string, { name: string; id: string }>();
const pendingChoice = new Set([current]);
const choiceCreated = now();
const choiceDeadline = Date.now() + 86_400_000;
const simulate: RequestAction = async action => {
  const result: Result = { state: current };
  switch (action.type) {
    case 'decisions': return { decisions: {
      enabled: true, keyReplaced: false, items: pendingChoice.has(current) && Date.now() < choiceDeadline ? [{ proof: 'sample', message: {
        id: 'm_sample', seq: 1, thread: 'm_sample', replyTo: null, kind: 'decision', auto: false, routed: true, createdAt: choiceCreated,
        decisionExpiresAt: new Date(choiceDeadline).toISOString(), decisionStatus: 'pending',
        from: { id: 's_5', name: 'adam/accounts', user: 'adam', agent: 'claude-code' }, to: '@vishvah/api',
        body: 'Should we switch to cursor pagination before launch or keep offset for this release?',
      } }] : [],
    } };
    case 'declineDecision': case 'answerDecision':
      if (Date.now() >= choiceDeadline) throw new Error('This decision expired.');
      if (action.id !== 'm_sample' || !pendingChoice.delete(current)) throw new Error('Already resolved.');
      return { changed: true };
    case 'tasks': return action.localOnly ? { grants: board().grants } : { tasks: board() };
    case 'propose': {
      const name = resolvePerson(action.person || '', [...new Set(current.sessions.map(s => s.user))]
        .map(name => ({ name, displayName: null, createdAt: now() })));
      if (!name || name === 'ambiguous' || name.name === current.user) throw new Error('Try Adam or Maya in northstar.');
      const task: Task = { id: 'k_' + action.requestId, from: { id: 's_human', user: current.user, name: current.user + '/human' },
        to: { user: name.name, session: null }, kind: action.kind, title: action.title, body: action.body,
        status: 'proposed', reason: 'Waiting for ' + name.name, edited: false, revision: 1, result: null,
        createdAt: now(), updatedAt: now(), expiresAt: new Date(Date.now() + 7 * 86400000).toISOString() };
      board().sent.unshift(task);
      return { task };
    }
    case 'revokeTaskGrant':
      board().grants = board().grants.filter(g => g.id !== action.grant);
      return { changed: true };
    case 'cancelTask': {
      const task = board().sent.find(t => t.id === action.id)!;
      task.status = 'cancelled';
      task.body = null;
      task.reason = 'Withdrawn by you';
      return { changed: true };
    }
    case 'laterTask': case 'runTask': case 'declineTask': case 'releaseTask': {
      const task = board().incoming.find(t => t.id === action.id)!;
      task.revision++;
      task.laterUntil = null;
      if (action.type === 'laterTask') task.laterUntil = new Date(Date.now() + 3600_000).toISOString();
      if (action.type === 'declineTask') Object.assign(task, { status: 'declined', reason: action.reason || 'Declined', result: null, body: null, instructions: null });
      if (action.type === 'releaseTask') Object.assign(task, { status: 'released', reason: 'Shared with ' + task.from.name });
      if (action.type === 'runTask') {
        const session = board().sessions.find(s => s.id === action.session)!;
        task.to.session = session;
        task.status = 'ready';
        task.reason = 'Review before sending';
        task.instructions = action.instructions;
        task.resultHash = 'sample';
        task.result = task.kind === 'review'
          ? { kind: 'review', summary: 'Webhook retries can send two receipts', body: 'A second delivery queues another email. Store the event ID before queuing the receipt and skip IDs already processed.' }
          : { kind: 'tests', summary: 'Proposed regression test', body: 'it("redirects expired sign-in links", () => {\n  expect(redirect(expiredLink)).toBe("/login");\n});' };
        if (action.remember) board().grants.push({ id: task.id, kind: task.kind, session: session.id, name: session.name,
          engine: action.engine, sender: task.from.user, files: ['orders.ts'], expires: new Date(Date.now() + 3600_000).toISOString(), remaining: 3 });
      }
      return { changed: true };
    }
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
    case 'tell': return { tell: simulateTell(action.person, action.body, action.kind, undefined, action.decisionTtlSeconds) };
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
void showDesktop(simulate, examples, location.hash === '#tasks' ? 'tasks' : 'overview');
