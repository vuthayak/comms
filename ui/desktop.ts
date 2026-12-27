import {
  Activity, ArrowRight, Blocks, Check, ChevronRight, ChevronsUpDown, CircleAlert, ClipboardList,
  CircleCheck, CirclePlus, CircleX, ExternalLink, Globe, HardDrive, Laptop, LayoutGrid, Link2,
  Monitor, Network, Play, Plus, Power, RefreshCw, RotateCcw, Route, PenLine, Search, Server, ShieldCheck, Terminal,
  Unplug, UserPlus, type IconNode,
} from 'lucide';
import type { Action, Agent, DesktopState, RequestAction } from '../src/cli/desktop-protocol.ts';
import type { Session, Tell } from '../src/protocol.ts';
import { agentIcon, agentName, avatar, button, byId, copyButton, el, field, icon, input, presence, square, toast } from './elements.ts';
import { dialog, dismiss, errorText, panel } from './dialog.ts';
import { compactMap, network } from './network.ts';
import { empty, sessionList } from './listing.ts';
import { handleInput, invitationRows, newInvite } from './invitations.ts';
import { decisions } from './decisions.ts';
import { compose } from './compose.ts';
import { routeActivity } from './activity.ts';
import { enter } from './motion.ts';
import { routingView } from './routing.ts';
import { taskView } from './tasks.ts';
import { permissions, sessionPanel, toggle } from './permissions.ts';

const pages = {
  overview: ['Overview', LayoutGrid], routing: ['Routing', Route], tasks: ['Tasks', ClipboardList], agents: ['Agents', Blocks], permissions: ['Permissions', ShieldCheck],
  invites: ['Invitations', Link2], hub: ['Hub settings', Server], computer: ['This computer', Monitor], checks: ['Diagnostics', Activity],
} as const;
type Section = keyof typeof pages;

function heading(title: string, description: string, ...actions: HTMLElement[]) {
  return el('div', 'desk-heading', el('div', '', el('h1', '', title), el('p', '', description)),
    actions.length > 0 && el('div', 'actions', ...actions));
}
function box(...nodes: (HTMLElement | false)[]) { return el('section', 'box', ...nodes); }
function item(symbol: IconNode | HTMLElement, title: string, description: string, ...actions: Element[]) {
  return el('div', 'item', symbol instanceof HTMLElement ? symbol : el('span', 'symbol', icon(symbol, 19)),
    el('div', 'item-label', el('strong', '', title), el('p', '', description)), ...actions);
}
function agentOption(name: string, description: string, control: HTMLElement) {
  const row = el('div', 'agent-option', el('div', 'item-label',
    el('strong', '', name), el('p', '', description)), control);
  row.setAttribute('role', 'group');
  row.ariaLabel = name;
  return row;
}
function claudeGroup(...rows: HTMLElement[]) {
  const group = el('section', 'item agent-family', agentIcon('claude'),
    el('div', 'agent-options', el('h2', '', 'Claude'), ...rows));
  group.ariaLabel = 'Claude';
  return group;
}
function workspaceInput() {
  const name = input('e.g. northstar', '', 32);
  name.pattern = '[a-z0-9][a-z0-9\\-]{0,31}';
  name.title = 'Use lowercase letters, digits and hyphens. Start with a letter or digit.';
  name.autocapitalize = 'off';
  return name;
}
function logo() {
  const img = el('img');
  img.src = '/mark.svg';
  img.alt = '';
  img.width = img.height = 30;
  return el('span', 'brand', img, 'comms');
}

type Examples = () => { label: string; body: string; run: () => Tell }[];
export async function showDesktop(request: RequestAction, examples?: Examples, initialPage: 'routing' | 'overview' | 'tasks' = 'overview') {
  const preview = !!examples;
  const root = byId('shell');
  let state: DesktopState;
  let page: Section = initialPage;
  let setup = false;
  let pending = false;
  let query = '';
  let mineOnly = false;
  let checking = false;
  let closed = false;
  let redrawSessions: ((changed: boolean) => void) | undefined;
  let overviewActivity: ReturnType<typeof routeActivity> | undefined;

  async function execute(action: Action, destination?: Section, message?: string) {
    if (pending) throw new Error('Another change is still in progress. Try again in a moment.');
    pending = true;
    root.setAttribute('aria-busy', 'true');
    root.inert = true;
    try {
      const result = await request(action, state?.revision ?? '');
      if ('closing' in result) {
        closed = true;
        root.replaceChildren(el('div', 'welcome', logo(), heading('Service stopped',
          'Your hubs are still running. You can close this window. Run comms open to start the service again.')));
        return;
      }
      if (!('state' in result)) throw new Error('Missing desktop state. Refresh and try again.');
      state = result.state;
      if (['create', 'join', 'switch'].includes(action.type)) mineOnly = false;
      if (destination) { page = destination; query = ''; setup = false; }
      render();
      if (result.notice || message) toast(result.notice || message!);
      return result;
    } finally {
      pending = false;
      root.inert = false;
      root.removeAttribute('aria-busy');
    }
  }
  function refresh() {
    if (pending || dialog.open) return;
    void execute({ type: 'status' }).catch(e => toast(errorText(e)));
  }
  // Sessions register independently of this window. Refresh just the visible
  // list, and discard an old response if a dialog, login or action intervenes.
  async function pollOverview() {
    const visible = () => !closed && state?.online && page === 'overview' && !setup && !pending && !document.hidden && !dialog.open;
    if (checking || !visible()) return;
    const before = state;
    checking = true;
    try {
      const result = await request({ type: 'overview' }, before.revision);
      if (before !== state || !visible() || !('overview' in result)) return;
      const changed = JSON.stringify(state.sessions) !== JSON.stringify(result.overview.sessions) ||
        JSON.stringify(state.overrides) !== JSON.stringify(result.overview.overrides);
      Object.assign(state, result.overview);
      root.querySelector('.overview-stale')?.remove();
      if (redrawSessions && state.sessions.length) redrawSessions(changed);
      else if (changed) render();
    } catch {
      if (before === state && visible() && !root.querySelector('.overview-stale')) {
        root.querySelector('.desk-content')?.prepend(el('p', 'notice overview-stale', 'Session updates paused. Refresh to check your connection.'));
      }
    } finally {
      checking = false;
    }
  }
  let monitoring = false;
  async function monitor() {
    if (closed || monitoring || !state || document.hidden || pending || dialog.open || setup) return;
    monitoring = true;
    const before = state;
    try {
      const response = await request({ type: 'service' }, before.revision);
      if (before !== state || pending || dialog.open || !('service' in response)) return;
      root.querySelector('.service-stale')?.remove();
      const previous = state.service;
      const next = response.service;
      state.service = next;
      const changed = response.revision !== before.revision;
      const sameHub = next.running && next.workspace === state.active && state.active !== 'Environment';
      // Never overwrite edits when another device or a terminal changes login.
      if (changed || (sameHub && next.state !== previous?.state && next.state !== 'starting' &&
        state.online !== (next.state === 'online'))) {
        if (page === 'overview' || page === 'computer' || !state.active) refresh();
        else if (!root.querySelector('.login-stale')) {
          root.querySelector('.desk-content')?.prepend(el('p', 'notice login-stale', 'Connection or workspace changed. Refresh to see the latest settings.'));
        }
        return;
      }
      if (page === 'computer' && JSON.stringify(next) !== JSON.stringify(previous)) render();
      else updatePending();
    } catch {
      if (before === state && !root.querySelector('.service-stale')) {
        root.querySelector('.desk-content, .welcome')?.prepend(el('p', 'notice service-stale', 'Local controls unavailable. Run comms open to reconnect.'));
      }
    } finally {
      monitoring = false;
    }
  }
  function updatePending() {
    const tasks = root.querySelector<HTMLElement>('.task-count');
    if (tasks) {
      const n = state.service?.workspace === state.active ? state.service?.tasks ?? 0 : 0;
      tasks.hidden = !n;
      tasks.textContent = String(n);
      tasks.title = n + ' waiting for review';
    }
    const badge = root.querySelector<HTMLElement>('.routing-count');
    if (!badge) return;
    const count = state.service?.workspace === state.active ? state.service?.pending ?? 0 : 0;
    badge.hidden = !count;
    badge.textContent = String(count);
    badge.title = count + ' waiting for a session';
  }
  function go(next: Section) {
    if (dialog.open) dismiss();
    setup = false;
    page = next;
    query = '';
    render();
    window.scrollTo(0, 0);
    const main = root.querySelector<HTMLElement>('.desk-content');
    if (main) enter(main);
    const active = root.querySelector<HTMLElement>('.rail-link[aria-current]');
    active?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    active?.focus({ preventScroll: true });
  }
  function apply(action: Action, destination: Section, message: string) {
    return async () => { await execute(action, destination, message); dismiss(); };
  }
  function workspaceMenu() {
    const list = el('div', 'workspace-list');
    for (const w of state.workspaces) {
      const selected = state.active === w.name;
      const select = button('', () => {
        if (selected) return dismiss();
        panel('Switch to ' + w.name + '?', [el('p', '', 'New agent sessions will connect to ' + w.url + '. Existing sessions keep their current workspace.')],
          { submit: { label: 'Switch workspace', save: apply({ type: 'switch', workspace: w.name }, 'overview', 'Workspace changed') } });
      }, 'list-action');
      select.append(avatar(w.name), el('span', 'stack', el('strong', '', w.name), el('small', '', w.url)), icon(selected ? Check : ChevronRight));
      list.append(select);
    }
    panel('Workspaces', [list, button('Create workspace', createWorkspace, 'secondary', Plus),
      button('Join workspace', joinWorkspace, 'secondary', Link2)]);
  }
  function createWorkspace() {
    const name = workspaceInput();
    const user = handleInput(state.user);
    user.required = name.required = true;
    const lan = toggle('Allow network access', false);
    const share = toggle('Share work context', false);
    panel('Create workspace', [
      field('Workspace name', name, 'Use lowercase letters, numbers and hyphens.'),
      field('Your handle', user, 'You’ll be signed in as the owner.'),
      el('label', 'switch-line', el('strong', '', 'Allow network access'), lan),
      el('small', '', 'Off keeps the hub on this computer. On allows connections on all interfaces until it stops. Use a trusted network or VPN. HTTP traffic is unencrypted.'),
      el('label', 'switch-line', el('strong', '', 'Share work context'), share),
      el('small', '', 'Show changed file paths and commit subjects to people on the hub.'),
    ], { subtitle: 'Host a new hub in the background on this computer.', submit: { label: 'Create workspace', save: () =>
      apply({ type: 'create', workspace: name.value, user: user.value, network: lan.checked, shareWork: share.checked },
        'agents', 'Workspace created. Choose the agents to connect.')() } });
  }
  function joinWorkspace() {
    const link = input('https://…/#join=…', '', 2048);
    link.required = true;
    link.spellcheck = false;
    const user = handleInput(state.user);
    user.required = true;
    const alias = workspaceInput();
    const address = el('small', '', 'Only join a hub you trust. The operator can read messages on that hub.');
    link.oninput = () => {
      const url = URL.parse(link.value.trim());
      address.textContent = url ? 'Connecting to ' + url.origin + (url.protocol === 'http:' ? ' over unencrypted HTTP.' : '.') :
        'Paste the full invitation link, including the code.';
    };
    const sample = button('Use sample invite', () => {
      link.value = 'https://lattice.example/#join=sample';
      link.dispatchEvent(new Event('input'));
      user.value = 'vishvah';
    }, 'quiet', Link2);
    panel('Join workspace', [field('Invitation link', link), address, ...(preview ? [sample] : []),
      field('Your handle', user), field('Local workspace name (optional)', alias, 'Leave blank to pick an available name and keep your existing logins.')],
    { submit: { label: 'Join workspace', save: () =>
      apply({ type: 'join', link: link.value.trim(), user: user.value, workspace: alias.value || undefined },
        'agents', 'Joined workspace. New sessions will use this hub.')() } });
  }
  function welcome() {
    const choice = (title: string, text: string, glyph: IconNode, action: () => void) => {
      const b = button('', action, 'choice');
      b.append(item(glyph, title, text, icon(ChevronRight)));
      return b;
    };
    return el('div', 'welcome', logo(), heading('Set up comms', 'Connect the coding agents you already use.'),
      choice('Create workspace', 'Run a hub on this computer for yourself or a team.', CirclePlus, createWorkspace),
      choice('Join workspace', 'Use an invitation from your teammate.', Link2, joinWorkspace),
      !preview && state.workspaces.length > 0 && button('Open a saved workspace', workspaceMenu, 'quiet', ArrowRight),
      !state.active && button('This computer', () => go('computer'), 'quiet', Monitor),
      preview && button('Back to preview', () => go('overview'), 'quiet', ArrowRight));
  }

  function invite() {
    newInvite(async opts => (await execute({ type: 'invite', ...opts, expiresInSeconds: opts.expiresInSeconds! }))?.invite, preview);
  }

  let showSent = false;
  function newMessage(done: (tell: Tell) => void, startTask = false) {
    const login = state;
    compose({
      startTask,
      task: async proposal => {
        const res = await request({ type: 'propose', ...proposal }, login.revision);
        if (state !== login) return;
        if (!('task' in res)) throw new Error('Missing receipt. Check Tasks before retrying.');
        showSent = true;
        go('tasks');
        toast('Proposed to @' + res.task.to.user);
      },
      subtitle: preview ? 'Try Adam or Maya. Messages stay in this preview.' :
        'Sending as @' + login.user + ' in ' + login.active + '. Read replies with comms inbox.',
      tell: async message => {
        const result = await request({ type: 'tell', ...message }, login.revision);
        if (state !== login) return;
        if (!('tell' in result)) throw new Error('Missing delivery receipt. Check Routing before retrying.');
        dismiss();
        done(result.tell);
      },
    });
  }

  function tasks() {
    const login = state;
    const sent = showSent;
    showSent = false;
    const area = el('div', '', heading('Tasks', 'Review requests, choose what your agents can use and share finished drafts.',
      ...(login.online ? [button('New task', () => newMessage(() => go('routing'), true), 'primary', Plus)] : [])));
    area.append(taskView({
      sample: preview, sent,
      load: async () => {
        if (!login.online) throw new Error('Connect to your hub and refresh to see tasks.');
        const data = await request({ type: 'tasks' }, login.revision);
        if (!('tasks' in data)) throw new Error('Update the hub to manage tasks.');
        return data.tasks;
      },
      localGrants: async () => {
        const data = await request({ type: 'tasks', localOnly: true }, login.revision);
        return 'grants' in data ? data.grants : [];
      },
      change: async action => {
        if (login !== state) throw new Error('The workspace changed. Refresh and try again.');
        await request(action, login.revision);
      },
      count: n => {
        if (state === login && login.service) { login.service.tasks = n; updatePending(); }
      },
    }));
    return area;
  }

  function routing() {
    const login = state;
    const send = () => newMessage(tell => list.replaceChildren(load(tell)));
    const section = el('div', '', heading('Routing', 'Send by name and manage messages that need a session.',
      ...(login.online ? [button('Decisions', () => void decisions(async action => {
        if (state !== login) throw new Error('The workspace changed. Refresh and try again.');
        return request(action, login.revision);
      }), 'secondary', ShieldCheck), button('New message', send, 'primary', PenLine)] : [])));
    const load = (receipt?: Tell) => routingView(async () => {
      const data = await request({ type: 'routing' }, login.revision);
      if (!('routing' in data)) throw new Error('Update the hub to view routing.');
      if (state === login && login.service?.running && login.service.workspace === login.active) {
        login.service.pending = data.routing.pending.length;
        updatePending();
      }
      return data.routing;
    }, async change => {
      if (login !== state) throw new Error('The workspace changed. Refresh and try again.');
      await request(change, login.revision);
    }, tell => {
      if (login !== state) return;
      mineOnly = false;
      go('overview');
      overviewActivity?.show(tell);
    }, receipt);
    const list = el('div');
    if (!login.online) section.append(el('p', 'notice', 'Connect to your hub to see routing.'));
    else {
      list.append(load());
      section.append(list);
    }
    return section;
  }

  function overview() {
    const map = el('div');
    const activity = routeActivity(map, state.recent);
    overviewActivity = activity;
    const send = () => newMessage(tell => activity.show(tell));
    const top = heading('Overview', state.online ? 'Sessions appear automatically. Select yours to edit permissions.' : 'Check the hub to reconnect your sessions.',
      button('Connect agents', () => go('agents'), 'secondary', Blocks),
      ...(state.owner && state.online ? [button('Invite teammate', invite, 'secondary', UserPlus)] : []),
      ...(state.online ? [button('New message', send, 'primary', PenLine)] : []));
    if (!state.online) return el('div', '', top, empty(state.stopped ? 'Hub stopped' : 'Hub unavailable',
      state.error || 'Your settings and inboxes are saved.', Unplug,
      button(state.stopped ? 'Start hub' : 'Run diagnostics', state.stopped ? startHub : () => go('checks'), 'primary', state.stopped ? Play : Activity)));
    if (!state.sessions.length) return el('div', '', top, activity.view, empty('Waiting for your first session',
      'Connect an agent once. Start a conversation in the desktop app or terminal and ask it to use comms.', Network,
      button('Choose agents', () => go('agents'), 'primary', Blocks)));
    const search = input('Search agents, files, people…', query);
    search.ariaLabel = 'Search sessions';
    const rows = el('div');
    const demos = examples?.() ?? [];
    const controls = el('div', 'try-routes', el('strong', 'inline', icon(Route, 16), 'Try routing to Adam'),
      ...demos.map(example => {
        const run = button(example.label, () => {
          if (mineOnly || search.value) {
            mineOnly = false;
            search.value = '';
            draw();
          }
          activity.show(example.run(), example.body);
        }, 'route-sample', Play);
        run.title = example.body;
        return run;
      }));
    const count = el('span', 'count');
    const mine = button('My sessions', () => { mineOnly = !mineOnly; draw(); }, 'mine-filter');
    let mapKey = '';
    const draw = () => {
      mine.setAttribute('aria-pressed', String(mineOnly));
      query = search.value;
      const matches = state.sessions.filter(s => (!mineOnly || s.user === state.user) &&
        [s.name, s.host, s.repo, s.branch, s.agent, agentName(s.agent), s.summary, ...(s.work?.files || [])]
        .some(str => str?.toLowerCase().includes(query.trim().toLowerCase())));
      const more = (n = 0) => {
        const pager = el('div', 'paging', button('Previous', () => more(n - 1)), el('span', '', (n + 1) + ' / ' + Math.ceil(matches.length / 6)),
          button('Next', () => more(n + 1)));
        (pager.firstChild as HTMLButtonElement).disabled = !n;
        (pager.lastChild as HTMLButtonElement).disabled = n * 6 + 6 >= matches.length;
        panel('Session map', [network(matches.slice(n * 6, n * 6 + 6), sessionInfo, undefined, state.user), ...(matches.length > 6 ? [pager] : [])], { wide: true });
      };
      count.textContent = String(matches.length);
      const next = JSON.stringify([compactMap.matches, matches.map(s => [s.id, s.name, s.agent, s.host, s.summary, s.status])]);
      const focus = document.activeElement?.closest<HTMLElement>('[data-session],tr')?.dataset;
      if (mapKey !== next) {
        mapKey = next;
        const open = (s: Session) => sessionInfo(state.sessions.find(current => current.id === s.id) ?? s);
        map.replaceChildren(network(matches, open, () => more(), state.user));
        activity.repaint();
        if (focus?.session) [...map.querySelectorAll<HTMLButtonElement>('.map-node')]
          .find(node => node.dataset.session === focus.session)?.focus({ preventScroll: true });
      }
      map.hidden = !matches.length;
      rows.replaceChildren(matches.length ? sessionList(matches, sessionInfo, state.overrides) : mineOnly && !query
        ? empty('No sessions of your own yet', 'Connect an agent, then open a conversation. It will appear here automatically.')
        : empty('No matching sessions', 'Try another name, branch or file.'));
      if (focus?.key) [...rows.querySelectorAll('tr')].find(row => row.dataset.key === focus.key)
        ?.querySelector('button')?.focus({ preventScroll: true });
    };
    search.oninput = draw;
    redrawSessions = changed => {
      if (changed) draw();
      activity.sync(state.recent);
    };
    draw();
    return el('div', '', top, el('div', 'map-block', map, !!demos.length && controls, activity.view),
      el('div', 'desk-tools', el('h2', 'inline', 'Sessions', count),
      el('div', 'session-filters', mine, el('div', 'search', icon(Search, 16), search))), rows);
  }

  function sessionInfo(s: Session) {
    const detail = (term: string, value: string) => el('div', 'detail', el('dt', '', term), el('dd', '', value));
    const mine = s.user === state.user;
    const expected = state.overrides?.[s.id] ?? {};
    const expectedDefaults = state.policy;
    sessionPanel(s, [
      el('div', 'person', agentIcon(s.agent), el('div', 'stack', el('strong', '', s.name), el('small', '', agentName(s.agent))),
        copyButton(s.name, 'Copy session address'), presence(s.status)),
      el('p', '', s.summary || 'No status update.'),
    ], [
      el('dl', '', detail('Device', s.host || '—'), detail('Repository', s.repo || s.dir || '—'),
        detail('Branch', s.branch || '—'), s.work && detail('Changing', s.work.files.join(', ') || '—'),
        s.work && detail('Commits', s.work.commits.join(' · ') || '—'), detail('Session ID', s.id)),
      ...(mine && !state.overrides ? [el('small', '', 'Update the hub to enable per-session permissions.')] : []),
    ], mine && expectedDefaults && state.overrides ? {
      defaults: expectedDefaults, overrides: expected,
      save: async overrides => {
        await execute({ type: 'sessionPolicy', id: s.id, overrides, expected, expectedDefaults }, undefined, 'Permissions saved for ' + s.name);
        dismiss();
      },
    } : undefined);
  }

  function agents() {
    function integration(agent: Agent, title: string, description: string, option?: string) {
      const { state: status, scope, needsHook } = state.agents[agent];
      const ours = status === 'ours';
      const blocked = status === 'error' || status === 'other' || scope === 'project';
      const manage = (install: boolean) => {
        const label = install ? (needsHook ? 'Update' : 'Connect') : 'Disconnect';
        const action = () => panel(label + ' ' + title + '?', [
          el('p', '', !install ? 'Remove this connection from your settings. Existing sessions can stay connected until they close.' :
            agent === 'cursor' || agent === 'antigravity'
              ? 'Install the comms server and local hooks that identify the chat on comms tool calls. Restart ' + title + ' afterward.' :
            'Register comms for your user account on this computer.' + (agent === 'claude-desktop' ? '' : ' This also adds comms hooks.') + ' Existing tool approval choices stay unchanged.'),
          el('p', 'description', description),
        ], { submit: { label, destructive: !install,
          save: apply({ type: 'integration', agent, install }, 'agents', title + (install ? ' configured' : ' disconnected')) } });
        return button(label, action, install ? 'primary' : 'secondary', install ? needsHook ? RefreshCw : Plus : Unplug);
      };
      const note = blocked ? scope === 'project' ? 'Project registration. Manage it from the project directory.' :
        'Settings need attention. Check Diagnostics for details.' : needsHook ? 'Update to give each chat its own inbox and permissions.' : description;
      const control = blocked ? button('Inspect', () => go('checks')) :
        needsHook ? el('div', 'actions', manage(true), manage(false)) : manage(!ours);
      return option ? agentOption(option, note, control) : item(agentIcon(agent), title, note, control);
    }
    const claude = claudeGroup(
      integration('claude', 'Claude Code', 'Desktop Code tab and terminal. One connection covers both.', 'Code'),
      integration('claude-desktop', 'Claude Chat', 'Optional. Use comms in the desktop Chat tab. Restart Claude after connecting.', 'Chat'));
    return el('div', '', heading('Agents', 'Choose the integrations on this computer. They apply across workspaces.'),
      box(claude,
        integration('antigravity', 'Antigravity', 'CLI and desktop app. One connection covers both. Restart Antigravity after connecting.'),
        integration('codex', 'Codex', 'Local chats in the desktop app and terminal. Use comms codex for live delivery and automatic answers.'),
        integration('cursor', 'Cursor', 'Enable comms in Customize → MCPs. Each chat opens its own inbox on first use.')),
      el('div', 'desk-tools', el('h2', '', 'After connecting')),
      box(item(Terminal, 'Restart your agent', 'Review the hooks and open a new conversation. Sessions appear across projects. If one is missing, ask the agent to use comms whoami.',
        button('Check sessions', () => go('overview'), 'quiet', ArrowRight))));
  }

  function deviceSwitch(key: 'shareWork' | 'autoAnswer', label: string) {
    const control = toggle(label + ' on this computer', state.device[key] && state.device.env[key] !== false);
    control.disabled = state.device.env[key] === false;
    if (control.disabled) control.title = 'Disabled by an environment variable';
    control.onclick = event => {
      event.preventDefault();
      const enabled = control.checked;
      panel((enabled ? 'Allow ' : 'Block ') + label.toLowerCase() + '?', [
        el('p', '', 'This choice applies to all workspaces on this device. Each hub’s permissions still apply.'),
      ], { submit: { label: 'Save preference', save: apply({ type: 'device', key, enabled }, 'permissions', 'Device preferences saved') } });
    };
    return control;
  }
  function account() {
    const area = el('div', '', heading('Permissions', 'Defaults for your sessions in ' + state.active + '. Change individual sessions in Overview. Custom settings stay in effect.'));
    if (state.policy) {
      const expected = state.policy;
      const editor = permissions(expected, state.user);
      const error = el('p', 'error');
      error.setAttribute('role', 'alert');
      const save = button('Save permissions', async () => {
        try { await execute({ type: 'policy', policy: editor.read(), expected }, 'permissions', 'Permissions saved'); }
        catch (reason) { error.textContent = errorText(reason); }
      }, 'primary', Check);
      area.append(box(...editor.content, el('div', 'save-policy', error, save)));
    } else area.append(el('p', 'notice', 'Connect to the hub to edit workspace permissions.'));
    area.append(el('div', 'desk-tools', el('h2', '', 'This computer')),
      box(item(HardDrive, 'Allow work sharing', 'Agents may share paths and commit subjects when their hub has work sharing enabled.', deviceSwitch('shareWork', 'Work sharing')),
        item(Blocks, 'Allow automatic answers', 'Agents may answer only when you also allow it in their workspace.', deviceSwitch('autoAnswer', 'Automatic answers'))),
      el('p', 'footnote', 'Device preferences apply across all workspaces. An environment variable can keep a switch off.'));
    return area;
  }

  function invites() {
    return el('div', '', heading('Invitations', 'Single-use links for people joining ' + state.active + '.',
      ...(state.owner && state.online ? [button('Invite teammate', invite, 'primary', UserPlus)] : [])),
      !state.online ? el('p', 'notice', 'Connect to your hub to manage invitations.') :
        !state.owner ? el('p', 'notice', 'Ask your workspace owner for an invitation link.') :
          el('div', '', state.hosted && !state.network && el('p', 'notice', 'This hub is local. Restart with network access in Hub settings to reach teammates on other devices.'),
            box(invitationRows(state.invites, async id => { await execute({ type: 'revoke', id }); }, () => toast('Invitation revoked')))));
  }

  function startHub() {
    const control = toggle('Allow network access', false);
    panel('Start hub', [el('label', 'switch-line', el('strong', '', 'Allow network access'), control),
      el('small', '', 'Off keeps the hub on this computer. On binds all interfaces for this run. Tokens and messages travel over plain HTTP. Only do this on a trusted network or VPN.')],
    { submit: { label: 'Start hub', save: () => apply({ type: 'start', network: control.checked }, 'hub', 'Hub started')() } });
  }
  function stopHub() {
    panel('Stop this hub?', [el('p', '', 'Everyone on ' + state.active + ' will lose access until the hub is started again. Agents will continue working. Messages and settings are kept.')],
      { submit: { label: 'Stop hub', destructive: true, save: apply({ type: 'stop' }, 'hub', 'Hub stopped') } });
  }
  function hub() {
    const share = toggle('Share work context', state.shareWork);
    share.disabled = !state.owner || !state.online;
    share.onclick = event => {
      event.preventDefault();
      const enabled = share.checked;
      panel(enabled ? 'Enable work sharing?' : 'Turn off work sharing?', [el('p', '', enabled ?
        'Agents on this hub may publish changed paths and commit subjects. Each person can opt out on their device.' :
        'All published work reports on the hub will be erased. Past overlap notices stay in message history.')],
      { submit: { label: enabled ? 'Enable' : 'Turn off', destructive: !enabled, save: apply({ type: 'share', enabled }, 'hub', 'Work sharing updated') } });
    };
    const address = state.url ? el('div', 'copy-line', el('code', '', state.url), copyButton(state.url, 'Copy hub address')) : null;
    return el('div', '', heading('Hub settings', 'Connection and hosting for ' + state.active + '.'),
      box(item(Server, state.hosted ? 'Hosted on this computer' : 'Remote hub',
        state.hosted ? 'Stopping the hub disconnects everyone. Network access must be selected again at each start.' : 'The host manages availability.',
        ...(state.hosted ? [state.stopped ? button('Start hub', startHub, 'primary', Play) : button('Stop hub', stopHub, 'secondary', Power)] : [])),
        state.hosted && !state.stopped && item(state.network ? Globe : Laptop, state.network ? 'Network access on' : 'This computer only',
          state.network ? 'Connections use plain HTTP. Keep the hub on a trusted network or VPN.' : 'To reach other devices, stop the hub and start it with network access.'),
        item(Network, 'Share work context', 'Show changed paths and commit subjects and flag overlapping edits.' +
          (state.owner ? '' : ' Only an owner can change this.'), share)),
      el('div', 'desk-tools', el('h2', '', 'Hub addresses')), address,
      ...state.addresses.filter(url => url !== state.url).map(url => el('div', 'copy-line', el('code', '', url), copyButton(url, 'Copy address'))));
  }
  function computer() {
    const service = state.service;
    const body = el('div', 'computer-settings', heading('This computer',
      'Manage the local service and how comms starts for your account.'));
    if (!service) {
      body.append(empty('Cannot check the service', 'Run comms service status for details.', CircleAlert, button('Retry', refresh)));
      return body;
    }
    const { running, login, pending: count, since, checkedAt, retryAt } = service;
    const control = toggle('Start at login', login);
    control.onclick = event => {
      event.preventDefault();
      panel(login ? 'Turn off launch at login?' : 'Start comms at login?', [
        el('p', '', login ? 'You can start comms whenever you need it. This leaves the current service running.' :
          'Comms will start in the background when you sign in to this computer. Starting or sharing a hub is always a separate choice.'),
      ], { submit: { label: login ? 'Turn off' : 'Enable', save: apply({ type: 'login', enabled: !login }, 'computer', 'Login preference saved') } });
    };
    const label = running ? 'Stop service' : 'Start service';
    const change = () => panel(label + '?', [el('p', '', running ?
      'This stops connection checks and closes the background controls. Any hubs you host keep running. Run comms open to start the service again.' :
      'Comms will check the saved workspace and keep local controls available after you close the window.')],
      { submit: { label, destructive: running, save: apply({ type: 'background', enabled: !running, expectedSince: since }, 'computer',
        running ? 'Service stopped' : 'Service started') } });
    body.append(box(
      item(Power, running ? 'Running in the background' : 'Background service stopped',
        running ? 'You can close this window. Comms will keep checking your connection.' :
          'Start the service to monitor your saved workspace while the window is closed.',
        button(label, change, running ? 'secondary' : 'primary', running ? Power : Play)),
      item(Monitor, 'Start at login', 'Run the service when you sign in to this computer. Hosted hubs stay off until you start them.', control)));
    if (running) {
      const title = { starting: 'Connecting', online: 'Connected', 'no-workspace': 'No workspace selected',
        'signed-out': 'Sign in again', 'hub-stopped': 'Hub stopped', offline: 'Reconnecting', stopped: 'Stopped' }[service.state];
      const time = (date: string) => new Date(date).toLocaleTimeString();
      const timing = retryAt ? 'Next attempt at ' + time(retryAt) : checkedAt ? 'Last checked at ' + time(checkedAt) : 'Checking now';
      body.append(el('div', 'desk-tools', el('h2', '', 'Workspace connection')), box(
        item(Activity, (service.workspace ? service.workspace + ' · ' : '') + title, timing,
          ...(state.active ? [button('Check connection', () => go('checks'), 'quiet', ArrowRight)] : [])),
        service.state === 'online' && service.workspace === state.active && item(Route, 'Waiting for a session',
          count ? count + (count === 1 ? ' message needs a destination.' : ' messages need a destination.') : 'No messages waiting.',
          button('Review routing', () => go('routing'), 'secondary', ArrowRight))));
    }
    return body;
  }
  function checks() {
    const claudeChecks = state.checks.filter(c => c.id === 'agent.claude' || c.id === 'agent.claude-desktop');
    const badge = (status: string) => el('span', 'kind', status === 'ok' ? 'Passed' : status === 'warn' ? 'Check' : 'Failed');
    const list = state.checks.map(check => {
      if (check === claudeChecks[0]) return claudeGroup(...claudeChecks.map(c => {
        const chat = c.id === 'agent.claude-desktop';
        const agent = state.agents[chat ? 'claude-desktop' : 'claude'];
        const optional = chat && agent.state === 'none';
        const detail = optional ? 'Connect in Agents to use comms in the desktop Chat tab.'
          : agent.state === 'ours' && c.status === 'ok' ? 'Connected for ' + (agent.scope === 'project' ? 'this project.' : 'this user.')
          : [c.message, c.fix].filter(Boolean).join(' ');
        return agentOption(chat ? 'Chat' : 'Code', detail, optional ? el('span', 'kind', 'Optional') : badge(c.status));
      }));
      if (claudeChecks.includes(check)) return false;
      return item(el('span', 'check-' + check.status, icon(
        check.status === 'ok' ? CircleCheck : check.status === 'warn' ? CircleAlert : CircleX, 21)),
      check.message, check.fix || check.id, badge(check.status));
    });
    return el('div', '', heading('Diagnostics', 'Check this device, your integrations and the active hub.', button('Run again', refresh, 'secondary', RefreshCw)),
      box(...list), el('p', 'footnote', 'Run the same checks in your terminal with comms doctor.'));
  }

  function render() {
    redrawSessions = undefined;
    overviewActivity = undefined;
    if (closed) return;
    if (!state.active && page === 'computer') {
      root.replaceChildren(el('div', 'desk-content', button('Back to setup', () => go('overview'), 'quiet'), computer()));
      return;
    }
    if (!state.active || setup) {
      root.replaceChildren(welcome());
      document.title = 'Set up comms' + (preview ? ' · Preview' : '');
      if (state.error) root.querySelector('.welcome')!.append(el('p', 'error', state.error));
      return;
    }
    const switcher = button('', workspaceMenu, 'workspace-switch');
    switcher.ariaLabel = 'Switch workspace';
    const role = state.online ? (state.owner ? 'Owner' : 'Member') : (state.hosted ? 'Hosted here' : 'Disconnected');
    switcher.append(el('span', 'workspace-logo', state.active.slice(0, 1).toUpperCase()),
      el('span', 'stack', el('strong', '', state.active), el('small', '', role)), icon(ChevronsUpDown, 16));
    const sidebar = el('aside', 'rail', logo(), switcher);
    const links = el('div', 'rail-links');
    for (const [id, [title, glyph]] of Object.entries(pages)) {
      const link = button(title, () => go(id as Section), 'rail-link', glyph);
      if (id === 'routing' || id === 'tasks') {
        const badge = el('span', id === 'tasks' ? 'task-count' : 'routing-count');
        badge.setAttribute('aria-hidden', 'true');
        link.append(badge);
      }
      if (page === id) link.setAttribute('aria-current', 'page');
      links.append(link);
    }
    sidebar.append(links, el('div', 'rail-end', button('Create workspace', createWorkspace, 'rail-link', Plus),
      button('Join workspace', joinWorkspace, 'rail-link', Link2),
      el('div', 'inline who', state.user ? avatar(state.user) : icon(Monitor),
        el('span', 'stack', el('strong', '', state.user ? '@' + state.user : 'Disconnected'), el('small', '', role)))));
    const bar = el('div', 'desk-bar', icon(Monitor, 16), el('span', 'crumb', state.active), icon(ChevronRight, 15), el('strong', '', pages[page][0]),
      el('span', 'spacer'));
    if (preview) bar.append(el('span', 'sample', 'Preview'),
      button('Setup', () => { setup = true; render(); window.scrollTo(0, 0); }, 'quiet'),
      button('Reset', () => location.reload(), 'quiet', RotateCcw));
    else if (state.online && /^https?:\/\//.test(state.url)) {
      const link = el('a', 'inline', 'Web dashboard', icon(ExternalLink, 14));
      link.href = state.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      bar.append(link);
    }
    bar.append(el('span', 'inline hub-state ' + (state.online ? 'online' : 'offline'), el('i', 'dot'), state.online ? 'Hub online' : state.stopped ? 'Stopped' : 'Offline'),
      square('Refresh', RefreshCw, refresh));
    const content = { overview, routing, tasks, agents, permissions: account, invites, hub, computer, checks }[page]();
    const main = el('div', 'desk-content' + (page === 'overview' ? ' full' : ''), content);
    const error = state.error && (state.online || page !== 'overview') ? el('p', 'notice', state.error) : null;
    if (error) main.prepend(error);
    root.replaceChildren(el('div', 'desktop-layout', sidebar, el('div', 'desk-main', bar, main)));
    updatePending();
    document.title = pages[page][0] + ' · ' + state.active + ' · comms';
  }
  compactMap.addEventListener('change', () => redrawSessions?.(true));
  if (!preview) {
    const check = () => { void monitor(); void pollOverview(); };
    window.setInterval(check, 5000);
    document.addEventListener('visibilitychange', check);
  }
  try { await execute({ type: 'status' }); }
  catch (reason) {
    root.replaceChildren(empty('Cannot open comms', errorText(reason), CircleAlert, button('Retry', () => location.reload())));
  }
}
