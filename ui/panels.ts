import { ArrowRight, ChevronLeft, ChevronRight, Crown, Globe, KeyRound, Mail, MessagesSquare, Pencil, Plus, Power, Trash2 } from 'lucide';
import { HubClient } from '../src/client.ts';
import type { CreateUserResponse, JoinResponse, Message, Session, Tell, User } from '../src/protocol.ts';
import { changeRouting, routingData } from '../src/routing-controls.ts';
import { compose, randomKey } from './compose.ts';
import { routingView } from './routing.ts';
import { sentTasks } from './tasks.ts';
import { handleInput, invitationRows, newInvite } from './invitations.ts';
import { permissions, sessionPanel, toggle } from './permissions.ts';
import { dialog, dismiss, errorText, panel } from './dialog.ts';
import { agentIcon, agentName, avatar, button, copyButton, el, field, icon, input, presence, square, stamp, toast } from './elements.ts';
import { isHubNotice, kindLabels, recipient } from './listing.ts';
import { network } from './network.ts';

export interface Workspace {
  client: HubClient;
  user: User | null;
  sessions: Session[];
  refresh(): Promise<void>;
  filter(page: 'sessions' | 'messages', query: string, receipt?: Tell): void;
  current(): boolean;
}

function copyLine(text: string, label: string) {
  return el('div', 'copy-line', el('code', '', text), copyButton(text, label));
}

function detail(name: string, value: string | HTMLElement) {
  return el('div', 'detail', el('dt', '', name), el('dd', '', value));
}

/** What the session's branch is changing, when the hub shares it. */
function workDetails(s: Session): HTMLElement[] {
  const work = s.work;
  if (!work) return [];
  const shown = work.files.slice(0, 12);
  const more = work.files.length - shown.length + (work.moreFiles ?? 0);
  const rows: HTMLElement[] = [];
  if (shown.length) {
    rows.push(detail('Changing', el('div', 'stack', ...shown.map(f => el('code', '', f)), more > 0 && el('small', '', 'and ' + more + ' more'))));
  }
  if (work.commits.length) rows.push(detail('Commits', el('div', 'stack', ...work.commits.map(c => el('span', '', c)))));
  return rows;
}

/** An http: address someone else would use: tokens to and from it cross the network unencrypted. */
function plainHttp(url: string) {
  const parsed = URL.parse(url);
  return parsed?.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
}

// Only opaque device and session IDs outlive the tab. Tokens and messages
// never go in localStorage. The server scopes each key to the signed-in user.
function browserKey() {
  const key = 'comms-browser-id';
  const id = randomKey();
  try {
    const existing = localStorage.getItem(key);
    if (existing && /^[0-9a-f]{32}$/.test(existing)) return 'web:' + existing;
    localStorage.setItem(key, id);
  } catch { /* A browser with storage disabled gets a temporary identity. */ }
  return 'web:' + id;
}

function instructions() {
  const local = ['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(location.hostname);
  return [
    el('h3', '', '1. Sign in on the device'),
    el('p', '', 'Install the comms CLI, then run this command and paste your personal user token when prompted.'),
    copyLine('comms login --url ' + location.origin + ' --token-stdin', 'Copy login command'),
    local && el('p', 'notice', 'This address works on this computer only. On another device, use a reachable hub address from the server’s startup output.'),
    el('h3', '', '2. Connect your agents'),
    el('p', '', 'Choose your agents during setup, or use the individual commands below.'),
    copyLine('comms init', 'Copy setup command'),
    el('section', 'connect-family', el('strong', '', 'Claude'),
      el('p', 'description', 'Code covers the desktop Code tab and the terminal.'),
      copyLine('comms install claude', 'Copy Claude Code command'),
      el('p', 'description', 'Chat is optional and connects the desktop Chat tab.'),
      copyLine('comms install claude-desktop', 'Copy Claude Chat command')),
    el('strong', '', 'Codex'),
    copyLine('comms install codex', 'Copy Codex command'),
    el('strong', '', 'Antigravity'),
    copyLine('comms install antigravity', 'Copy Antigravity command'),
    el('strong', '', 'Cursor'),
    copyLine('comms install cursor', 'Copy Cursor command'),
    el('p', '', 'Quit and reopen your app and review the hooks you want. Launch Codex with comms codex for live delivery.'),
    el('h3', '', '3. Check the connection'),
    el('p', '', 'Cursor, Antigravity and Claude Chat open an inbox when a conversation first uses comms. Ask the agent to use comms whoami or run this check.'),
    copyLine('comms doctor', 'Copy check command'),
  ].filter(item => item !== false);
}

export class Panels {
  private readonly workspace: Workspace;
  private readonly browser: string;
  private senderId?: string;
  private nextHeartbeat = 0;
  private conversation?: { form: HTMLFormElement; id: string; lastSeq: number; decisionStatus?: Message['decisionStatus']; load: () => Promise<void> };

  constructor(workspace: Workspace) {
    this.workspace = workspace;
    this.browser = workspace.user ? browserKey() : '';
  }

  canMessage(s: Session) {
    return !!this.workspace.user && s.id !== this.senderId;
  }

  // Never create a session just by opening the dashboard. Recognize a browser
  // which joined earlier, including after a reload or a label change.
  syncBrowser() {
    const { user, sessions, client } = this.workspace;
    if (!user) return;
    if (!this.senderId) {
      try {
        this.senderId = sessions.find(s => s.user === user.name && s.agent === 'human' &&
          localStorage.getItem('comms-browser-' + s.id) === this.browser)?.id;
      } catch { /* Storage disabled. Continue with an in-memory identity. */ }
    }
    if (!this.senderId || Date.now() < this.nextHeartbeat) return;
    if (sessions.find(s => s.id === this.senderId)?.status !== 'online') return;
    this.nextHeartbeat = Date.now() + 30_000;
    void client.heartbeat(this.senderId).catch(() => { /* The next refresh will retry. */ });
  }

  private async join() {
    const sender = await this.workspace.client.registerSession({
      key: this.browser, agent: 'human', label: this.senderId ? undefined : 'browser',
    });
    this.senderId = sender.id;
    this.nextHeartbeat = Date.now() + 30_000;
    try { localStorage.setItem('comms-browser-' + sender.id, this.browser); } catch { /* Optional. */ }
    return sender;
  }

  setup() {
    const { user, sessions } = this.workspace;
    const content = instructions();
    if (user) {
      const self = sessions.find(s => s.id === this.senderId);
      const active = self?.status === 'online';
      const join = button(active ? 'Connected' : 'Join from this browser', async () => {
        join.disabled = true;
        try {
          const sender = await this.join();
          if (join.isConnected) this.done('Connected as ' + sender.name);
          else if (this.workspace.current()) void this.workspace.refresh();
        } catch (reason) {
          error.textContent = errorText(reason);
          join.disabled = false;
        }
      }, 'secondary', Globe);
      join.disabled = active;
      const error = el('p', 'error');
      error.setAttribute('role', 'alert');
      content.unshift(el('div', 'browser-join', el('h3', '', 'Use this browser'),
        el('p', '', active ? 'Your address is ' + self.name + '.' :
          'Get an address for messages without installing an agent.'), join, error), el('h2', '', 'Connect an agent'));
    }
    panel('Connect a device', content);
  }

  private done(message: string) {
    if (!this.workspace.current()) return;
    dismiss();
    toast(message);
    void this.workspace.refresh();
  }

  private showToken(result: CreateUserResponse, title: string) {
    if (!this.workspace.current()) return;
    const token = input('', result.token);
    token.readOnly = true;
    token.spellcheck = false;
    token.setAttribute('aria-label', 'New token');
    token.onclick = () => token.select();
    panel(title, [
      el('p', '', 'Copy this token now and share it privately with @' + result.user.name + '. It can only be shown once.'),
      el('div', 'copy-line', token, copyButton(result.token, 'Copy token')),
      el('p', 'description', 'They can use the token in this dashboard or with the login command below.'),
      copyLine('comms login --url ' + location.origin + ' --token-stdin', 'Copy login command'),
    ], { secret: true });
    void this.workspace.refresh();
  }

  addUser() {
    const handle = input('e.g. alex', '', 32);
    handle.pattern = '[a-z0-9][a-z0-9._\\-]{0,31}';
    handle.title = 'Start with a lowercase letter or number. Use only lowercase letters, digits, dots, hyphens and underscores.';
    handle.required = true;
    handle.autocapitalize = 'off';
    handle.spellcheck = false;
    const display = input('e.g. Alex Chen', '', 80);
    panel('Add user', [
      field('Handle', handle, 'Lowercase letters, numbers, dots, underscores and hyphens. Handles are permanent.'),
      field('Display name (optional)', display),
    ], {
      subtitle: 'Create a personal access token for someone on your team.',
      submit: { label: 'Create user', save: async () => {
        const user = await this.workspace.client.adminCreateUser({ name: handle.value, displayName: display.value.trim() || undefined });
        this.showToken(user, 'User created');
      } },
    });
  }

  manageUser(user: User) {
    const owned = this.workspace.sessions.filter(s => s.user === user.name);
    const active = owned.filter(s => s.status === 'online');
    const list = el('div', 'user-sessions');
    for (const s of owned) {
      const item = button('', () => this.session(s), 'list-action');
      item.append(agentIcon(s.agent), el('span', '', s.name), presence(s.status), icon(ChevronRight, 16));
      list.append(item);
    }
    panel('Manage user', [
      el('div', 'person', avatar(user.name, user.displayName),
        el('div', 'stack', el('strong', '', user.displayName || user.name), el('small', '', '@' + user.name))),
      el('dl', '', detail('Added', stamp(user.createdAt)), detail('Role', user.role === 'owner' ? 'Owner' : 'Member'),
        detail('Sessions', active.length + ' online · ' + owned.length + ' total')),
      list,
      el('div', 'panel-actions',
        button(user.role === 'owner' ? 'Make member' : 'Make owner', () => this.changeRole(user), 'secondary', Crown),
        button('Replace token', () => this.replaceToken(user), 'secondary', KeyRound),
        button('Remove user', () => this.removeUser(user), 'danger-text', Trash2)),
    ]);
  }

  private changeRole(user: User) {
    const promote = user.role !== 'owner';
    panel((promote ? 'Make @' + user.name + ' an owner?' : 'Make @' + user.name + ' a member?'), [
      el('p', '', promote
        ? 'Owners can invite people, revoke invitations and change hub settings such as work sharing.'
        : 'They will no longer be able to invite people or change hub settings. Invitations they created stay valid until revoked.'),
    ], { submit: { label: promote ? 'Make owner' : 'Make member', save: async () => {
      await this.workspace.client.adminSetRole(user.name, promote ? 'owner' : 'member');
      this.done('@' + user.name + ' is now ' + (promote ? 'an owner' : 'a member'));
    } } });
  }

  // -- invitations, permissions and hub settings ------------------------------

  private get admin() {
    return !this.workspace.user;
  }

  newInvitation() {
    newInvite(async request => {
      const result = await this.workspace.client.invite(request, this.admin);
      return this.workspace.current() ? result : undefined;
    });
  }

  async invitations() {
    const { client } = this.workspace;
    let invites;
    try {
      invites = await client.listInvites(this.admin);
    } catch (reason) {
      toast(errorText(reason));
      return;
    }
    if (!this.workspace.current()) return;
    panel('Invitations', [
      el('p', 'description', 'Each link lets one person join as a member. Revoke a link you no longer need.'),
      invitationRows(invites, id => client.revokeInvite(id, this.admin).then(() => {}), () => {
        toast('Invitation revoked');
        void this.invitations();
      }),
      el('div', 'panel-actions', button('New invitation', () => this.newInvitation(), 'primary', Plus)),
    ]);
  }

  async permissions() {
    const { client, user } = this.workspace;
    if (!user) return;
    let policy;
    try {
      policy = await client.getPolicy();
    } catch (reason) {
      toast(errorText(reason));
      return;
    }
    if (!this.workspace.current()) return;
    const view = permissions(policy, user.name);
    panel('Permissions', view.content, {
      subtitle: 'These are your defaults. Open one of your sessions to customize it. Custom settings stay in effect when you change defaults.',
      submit: { label: 'Save permissions', save: async () => {
        await client.setPolicy(view.read(), policy);
        this.done('Permissions saved');
      } },
    });
  }

  async hubSettings() {
    const { client } = this.workspace;
    let settings;
    try {
      settings = await client.hubSettings(this.admin);
    } catch (reason) {
      toast(errorText(reason));
      return;
    }
    if (!this.workspace.current()) return;
    const share = toggle('Share work context', settings.shareWork);
    const content: (HTMLElement | false)[] = [
      el('dl', '',
        detail('Workspace', settings.workspace ?? '—'),
        detail('Access', settings.network ? 'Your network' : 'This computer only'),
        detail('Addresses', el('div', 'stack', ...settings.urls.map(url => el('code', '', url))))),
      !settings.network && el('p', 'notice', 'Teammates on other computers cannot reach this hub yet. On the hub computer, run comms hub stop, then comms hub start --network.'),
      settings.network && settings.urls.some(plainHttp) && el('p', 'notice', 'Teammates reach this hub over plain HTTP, so tokens and messages can be read on the network. Use a private network or VPN, or put HTTPS in front of the hub.'),
      el('div', 'rules', el('label', 'switch-line', el('strong', '', 'Share work context'), share),
        el('p', 'description', 'Sessions publish the files their branch changes and their commit subjects, so people can find who works on what and get notified about overlapping work. Turning this off erases what was shared.')),
    ];
    panel('Hub settings', content.filter((item): item is HTMLElement => !!item), {
      submit: { label: 'Save settings', save: async () => {
        if (share.checked !== settings.shareWork) await client.setHubSettings({ shareWork: share.checked }, this.admin);
        this.done('Hub settings saved');
      } },
    });
  }

  private replaceToken(user: User) {
    panel('Replace token for @' + user.name + '?', [
      el('p', '', 'The old token and task approval key stop working immediately on every device. This user will need the new token to reconnect and can enable task approvals again on one trusted computer.'),
    ], { submit: { label: 'Replace token', destructive: true, save: async () => {
      this.showToken(await this.workspace.client.adminRotateToken(user.name), 'Token replaced');
    } } });
  }

  private removeUser(user: User) {
    const confirm = input(user.name);
    confirm.required = true;
    panel('Remove @' + user.name + '?', [
      el('p', '', 'This revokes access and closes all their sessions. Their message history stays in the audit log. This handle cannot be reused.'),
      field('Type ' + user.name + ' to confirm', confirm),
    ], { submit: { label: 'Remove user', destructive: true, save: async () => {
      if (confirm.value !== user.name) throw new Error('The handle does not match.');
      await this.workspace.client.adminRemoveUser(user.name);
      this.done('Removed @' + user.name);
    } } });
  }

  map(sessions: Session[], page = 0) {
    const slice = sessions.slice(page * 6, (page + 1) * 6);
    const pages = Math.ceil(sessions.length / 6);
    const previous = square('Previous sessions', ChevronLeft, () => this.map(sessions, page - 1));
    const next = square('Next sessions', ChevronRight, () => this.map(sessions, page + 1));
    previous.disabled = page === 0;
    next.disabled = page + 1 === pages;
    const content = [network(slice, s => this.session(s), undefined, this.workspace.user?.name)];
    if (pages > 1) content.push(el('div', 'paging', previous, 'Page ' + (page + 1) + ' of ' + pages, next));
    panel('Session map', content, { wide: true });
  }

  session(s: Session) {
    const { user, filter } = this.workspace;
    const mine = user?.name === s.user;
    const actions = el('div', 'panel-actions');
    if (this.canMessage(s)) actions.append(button('Message', () => this.compose(s), 'primary', Mail));
    actions.append(button('View messages', () => {
      dismiss();
      filter('messages', s.name);
    }, 'secondary', MessagesSquare));
    const content = [
      el('div', 'person', agentIcon(s.agent),
        el('div', 'stack', el('strong', '', s.name), el('small', '', agentName(s.agent))), copyButton(s.name, 'Copy address'), presence(s.status)),
      el('dl', '',
        detail('Device', s.host || '—'), detail('Repository', s.repo || s.dir || '—'), detail('Branch', s.branch || '—'),
        detail('Last seen', stamp(s.lastSeenAt)), detail('Status update', s.summary || '—'),
        ...workDetails(s),
        detail('Session ID', el('span', 'inline', el('code', '', s.id), copyButton(s.id, 'Copy session ID')))),
      actions,
    ];
    if (mine) content.push(el('div', 'panel-actions owner-actions',
      button('Edit session', () => this.edit(s), 'quiet', Pencil),
      s.status === 'online' && button('Mark offline', () => this.disconnect(s), 'danger-text', Power)));
    const form = panel('Session details', content, { session: s.id });
    if (!mine) return;
    const loading = el('small', '', 'Loading session permissions…');
    form.querySelector('.dialog-body')!.append(loading);
    const { client } = this.workspace;
    void client.getSessionPolicy(s.id).then(({ defaults, overrides }) => {
      if (!form.isConnected || !dialog.open || !this.workspace.current()) return;
      sessionPanel(s, content.slice(0, 1), content.slice(1), {
        defaults, overrides, save: async next => {
          await client.setSessionPolicy(s.id, next, overrides, defaults);
          this.done('Permissions saved for ' + s.name);
        },
      });
    }).catch(reason => {
      if (form.isConnected) loading.textContent = 'Could not load session permissions. ' + errorText(reason);
    });
  }

  private edit(s: Session) {
    const original = s.name.slice(s.user.length + 1);
    const label = input('', original, 48);
    label.required = true;
    // Automatic collision suffixes on the hub can extend a 48-character label.
    label.oninput = () => { label.pattern = label.value === original ? '.*' : '[a-z0-9][a-z0-9._\\-]{0,47}'; };
    const summary = input('What are you working on?', s.summary || '', 280);
    panel('Edit session', [
      field('Label', label, 'Your address starts with ' + s.user + '/. Use lowercase letters, numbers, dots, underscores or hyphens.'),
      field('Status update', summary, 'Everyone on the hub can see this.'),
    ], { submit: { label: 'Save changes', save: async () => {
      const text = summary.value.trim() || null;
      if (original === label.value && text === s.summary) return dismiss();
      const updated = await this.workspace.client.updateSession(s.id, {
        label: original === label.value ? undefined : label.value,
        summary: text === s.summary ? undefined : text,
      });
      this.done('Updated ' + updated.name);
    } } });
  }

  private disconnect(s: Session) {
    panel('Mark ' + s.name + ' offline?', [
      el('p', '', 'This disconnects the session from the hub. The agent keeps running on its device and can reconnect. Its messages are kept.'),
    ], { submit: { label: 'Mark offline', destructive: true, save: async () => {
      await this.workspace.client.closeSession(s.id);
      this.done('Marked ' + s.name + ' offline');
    } } });
  }

  routing(receipt?: Tell) {
    const { user, client } = this.workspace;
    if (!user) return;
    const view = routingView(() => routingData(client, user.name), action => changeRouting(client, action), tell => {
      dismiss();
      this.workspace.filter('sessions', '', tell);
    }, receipt);
    panel('Routing', [view], { subtitle: 'Messages sent by name to or from @' + user.name + '.' });
  }

  tasks() {
    const { client } = this.workspace;
    const area = el('div', '', el('p', 'description', 'Loading…'));
    panel('Tasks', [el('p', 'description', 'Run comms open on your computer to review incoming requests. Your approval key stays on that device.'),
      button('New task', () => this.compose(undefined, undefined, true), 'secondary', Plus), area], { wide: true });
    void client.tasks(50).then(tasks => {
      if (!this.workspace.current() || !area.isConnected) return;
      area.replaceChildren(sentTasks(tasks, task => panel('Cancel task?', [el('p', '', task.title)], {
        submit: { label: 'Cancel task', destructive: true, save: async () => {
          if (!this.workspace.current()) return;
          await client.cancelTask(task.id, { from: task.from.id, expectedRevision: task.revision });
          if (this.workspace.current()) this.tasks();
        } },
      })));
    }).catch(e => area.replaceChildren(el('p', 'error', errorText(e))));
  }

  compose(session?: Session, reply?: Message, startTask = false) {
    const { user, sessions, client } = this.workspace;
    if (!user) return;
    compose({
      startTask,
      task: async request => {
        const sender = await this.join();
        if (!this.workspace.current()) return;
        const { task } = await client.createTask({ ...request, from: sender.id });
        if (!this.workspace.current()) return;
        toast('Proposed to @' + task.to.user);
        this.tasks();
      },
      subtitle: 'Sending as @' + user.name + ' from this browser.',
      tell: async request => {
        const sender = await this.join();
        if (!this.workspace.current()) return;
        const { tell } = await client.tell({ ...request, from: sender.id });
        if (!this.workspace.current()) return;
        dismiss();
        if (tell.status === 'delivered') this.workspace.filter('messages', '', tell);
        else this.routing(tell);
      },
      direct: {
        user: user.name, targets: sessions.filter(s => this.canMessage(s)), session, reply,
        send: async request => {
          // Never send as someone's coding agent, even if this user owns it.
          const sender = await this.join();
          if (!this.workspace.current()) return;
          if (sender.id === (reply?.from.id || request.to)) throw new Error('Choose another session. This is your browser.');
          const sent = await client.send({ ...request, from: sender.id });
          if (!this.workspace.current()) return;
          dismiss();
          toast('Sent to ' + sent.recipients.map(s => s.name).join(', '));
          this.workspace.filter('messages', '');
        },
      },
    });
  }

  // The listing already receives recent messages. Expiration changes the
  // original decision without sending another message.
  syncConversation(recent: Message[]) {
    const open = this.conversation;
    if (!open) return;
    if (!open.form.isConnected) this.conversation = undefined;
    else if (recent.some(m => m.thread === open.id && (m.seq > open.lastSeq ||
      (m.kind === 'decision' && m.decisionStatus !== open.decisionStatus)))) void open.load();
  }

  async thread(message: Message) {
    const { user, client } = this.workspace;
    const list = el('div', 'thread', 'Loading conversation…');
    list.setAttribute('aria-live', 'polite');
    const form = panel('Conversation', [list], {
      subtitle: user ? 'Messages your sessions sent or received in this thread.' : 'Admin view of the full thread.',
    });
    let pending = false;
    const load = async () => {
      if (pending) return;
      pending = true;
      try {
        const messages = await (user ? client.thread(message.id) : client.adminThread(message.id));
        if (!form.isConnected) return;
        const atBottom = dialog.scrollHeight - dialog.clientHeight - dialog.scrollTop < 30;
        const first = open.lastSeq === 0;
        if (first) list.replaceChildren();
        const ids: string[] = [];
        for (const m of messages) {
          const decision = m.kind === 'decision';
          const update = m.seq <= open.lastSeq;
          if (update && (!decision || m.decisionStatus === open.decisionStatus)) continue;
          const waiting = decision && (!m.decisionStatus || m.decisionStatus === 'pending');
          const item = el('article', m.id === message.id ? 'selected' : '',
            el('div', 'thread-heading', el('strong', '', m.from.name), icon(ArrowRight, 15),
              el('span', '', recipient(m, this.workspace.sessions)), kindLabels(m)),
            el('p', 'body', m.body),
            el('div', 'thread-meta', stamp(m.createdAt),
              waiting && m.decisionExpiresAt && el('small', '', 'Expires ' + stamp(m.decisionExpiresAt)),
              user && waiting && m.from.user !== user.name && el('small', '', 'Answer or decline with comms decide or in the local app under Routing → Decisions.'),
              user && m.kind !== 'decision' && m.from.id !== this.senderId && !isHubNotice(m) && button('Reply', () => this.compose(undefined, m), 'quiet', Mail)));
          if (decision) open.decisionStatus = m.decisionStatus;
          if (update) {
            // A decision always starts its own thread.
            list.firstElementChild?.replaceWith(item);
            continue;
          }
          list.append(item);
          open.lastSeq = m.seq;
          ids.push(m.id);
        }
        if (first) list.querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
        else if (atBottom) dialog.scrollTop = dialog.scrollHeight;
        // Only the browser's deliveries can be marked read, never the agent's.
        if (this.senderId && user) {
          for (let i = 0; i < ids.length; i += 200) {
            await client.ack(this.senderId, { ids: ids.slice(i, i + 200) }).catch(() => {});
          }
        }
      } catch (reason) {
        if (!open.lastSeq) list.textContent = errorText(reason);
      } finally {
        pending = false;
      }
    };
    const open = { form, id: message.thread, lastSeq: 0, decisionStatus: undefined as Message['decisionStatus'], load };
    this.conversation = open;
    await load();
  }
}

/**
 * Joining from an invite link, before anyone signs in. The code stays in
 * memory only; the address bar was already cleared.
 */
export async function joinFromLink(code: string, signIn: (token: string) => void) {
  const client = new HubClient({
    url: location.origin, token: '', timeoutMs: 10_000,
    fetch: (url, init) => fetch(url, { ...init, cache: 'no-store', redirect: 'error' }),
  });
  let check;
  try {
    check = await client.checkInvite(code);
  } catch (reason) {
    panel('Invitation unavailable', [el('p', '', errorText(reason))]);
    return;
  }
  if (!check.valid) {
    panel('Invitation unavailable', [el('p', '', 'This invitation is invalid, expired, revoked or already used. Ask the person who invited you for a new link.')]);
    return;
  }
  const where = check.workspace ?? location.host;
  const handle = handleInput(check.name ?? '');
  handle.required = true;
  if (check.name) handle.readOnly = true;
  const display = input('e.g. Alex Chen', '', 80);
  const link = location.origin + '/#join=' + code;
  const content: (HTMLElement | false)[] = [
    el('p', 'description', (check.invitedBy ? '@' + check.invitedBy + ' invited you' : 'You were invited') +
      '. This link works once and expires ' + stamp(check.expiresAt!) + '.'),
    plainHttp(location.href) && el('p', 'notice', 'This hub uses plain HTTP, so your new token can be read by others on this network. Join only on a network you trust, such as an office network or VPN.'),
    field('Your handle', handle, check.name ? 'This invitation is for this handle.' : 'Lowercase letters, numbers, dots, underscores and hyphens. Handles are permanent.'),
    field('Display name (optional)', display),
    el('details', '', el('summary', '', 'Join from a terminal instead'),
      el('p', '', 'Run this and paste the link when asked. It connects your agents on that computer.'),
      copyLine('comms join --stdin', 'Copy join command'),
      el('div', 'copy-line', el('code', '', 'Invitation link'), copyButton(link, 'Copy invitation link'))),
  ];
  panel('Join ' + where, content.filter((item): item is HTMLElement => !!item), {
    subtitle: 'Create your account on this hub.',
    submit: { label: 'Join', save: async () => {
      const joined = await client.join({ code, name: check.name ?? handle.value, displayName: display.value.trim() || undefined });
      joinedPanel(joined, signIn);
    } },
  });
}

function joinedPanel(joined: JoinResponse, signIn: (token: string) => void) {
  const token = input('', joined.token);
  token.readOnly = true;
  token.spellcheck = false;
  token.setAttribute('aria-label', 'Your token');
  token.onclick = () => token.select();
  const workspace = joined.workspace ? ' --workspace ' + joined.workspace : '';
  panel('Welcome, @' + joined.user.name, [
    el('p', '', 'This is your personal token. Copy it now: it is shown only once and the invitation is used up.'),
    el('div', 'copy-line', token, copyButton(joined.token, 'Copy token')),
    el('h3', '', 'Connect this computer’s agents'),
    copyLine('comms login --url ' + location.origin + ' --token-stdin' + workspace, 'Copy login command'),
    copyLine('comms init', 'Copy setup command'),
    el('div', 'panel-actions', button('Open dashboard', () => { dismiss(); signIn(joined.token); }, 'primary', ArrowRight)),
  ], { secret: true });
}
