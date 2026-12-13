import { ArrowRight, ChevronLeft, ChevronRight, Globe, KeyRound, Mail, MessagesSquare, Pencil, Power, Trash2 } from 'lucide';
import type { HubClient } from '../src/client.ts';
import type { CreateUserResponse, Message, MessageKind, Session, User } from '../src/protocol.ts';
import { dialog, dismiss, errorText, panel } from './dialog.ts';
import { agentIcon, agentName, avatar, button, copyButton, dropdown, el, field, icon, input, presence, select, square, stamp, toast } from './elements.ts';
import { recipient } from './listing.ts';
import { network } from './network.ts';

export interface Workspace {
  client: HubClient;
  user: User | null;
  sessions: Session[];
  refresh(): Promise<void>;
  filter(page: 'sessions' | 'messages', query: string): void;
  current(): boolean;
}

function copyLine(text: string, label: string) {
  return el('div', 'copy-line', el('code', '', text), copyButton(text, label));
}

function detail(name: string, value: string | HTMLElement) {
  return el('div', 'detail', el('dt', '', name), el('dd', '', value));
}

function randomKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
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
    el('h3', '', '2. Choose an agent'),
    copyLine('comms install claude', 'Copy Claude Code command'),
    copyLine('comms install codex', 'Copy Codex command'),
    el('p', '', 'Restart your agent and approve the hooks you want. Launch Codex with comms codex for live delivery.'),
    el('h3', '', '3. Check the connection'),
    el('p', '', 'Ask the agent to use the comms whoami tool. Its address will appear in Sessions.'),
  ].filter(item => item !== false);
}

export class Panels {
  private readonly workspace: Workspace;
  private readonly browser: string;
  private senderId?: string;
  private nextHeartbeat = 0;
  private conversation?: { form: HTMLFormElement; id: string; lastSeq: number; load: () => Promise<void> };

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
      el('dl', '', detail('Added', stamp(user.createdAt)), detail('Sessions', active.length + ' online · ' + owned.length + ' total')),
      list,
      el('div', 'panel-actions',
        button('Replace token', () => this.replaceToken(user), 'secondary', KeyRound),
        button('Remove user', () => this.removeUser(user), 'danger-text', Trash2)),
    ]);
  }

  private replaceToken(user: User) {
    panel('Replace token for @' + user.name + '?', [
      el('p', '', 'The old token stops working immediately on every device. This user will need the new token to reconnect.'),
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
    const content = [network(slice, s => this.session(s))];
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
        detail('Session ID', el('span', 'inline', el('code', '', s.id), copyButton(s.id, 'Copy session ID')))),
      actions,
    ];
    if (mine) content.push(el('div', 'panel-actions owner-actions',
      button('Edit session', () => this.edit(s), 'quiet', Pencil),
      s.status === 'online' && button('Mark offline', () => this.disconnect(s), 'danger-text', Power)));
    panel('Session details', content);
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

  compose(session?: Session, reply?: Message) {
    const { user, sessions, client } = this.workspace;
    if (!user) return;
    const targets = sessions.filter(s => this.canMessage(s));
    const to = select('Recipient', [['', 'Choose a session'], ...targets.map((s): [string, string] =>
      [s.id, s.name + (s.status === 'offline' ? ' (offline)' : '')])], session?.id);
    to.required = true;
    const kind = select('Message type', [['note', 'Note'], ['question', 'Question'], ['request', 'Request']]);
    const body = el('textarea');
    body.required = true;
    body.maxLength = 16000;
    body.rows = 5;
    body.placeholder = 'Write a message…';
    const notice = el('small');
    function explain() {
      const target = sessions.find(s => s.id === (reply ? reply.from.id : to.value));
      notice.textContent = target?.status === 'offline' ? 'This session is offline. The hub will hold your message.'
        : !reply && kind.value === 'note' ? 'Notes wait for the next inbox check.'
        : 'A direct ' + (reply ? 'reply' : kind.value) + ' may wake an idle agent.';
    }
    explain();
    to.onchange = kind.onchange = explain;
    const content: HTMLElement[] = reply ? [
      el('p', 'description', 'Replying to ' + reply.from.name),
      el('blockquote', '', reply.body),
    ] : [field('To', dropdown(to)), field('Message type', dropdown(kind))];
    content.push(field('Message', body), notice);
    let key = randomKey();
    const form = panel(reply ? 'Reply' : 'New message', content, {
      subtitle: 'Sending as @' + user.name + ' from this browser.',
      submit: { label: reply ? 'Send reply' : 'Send message', save: async () => {
        const text = body.value.trim();
        if (!text) throw new Error('Write a message before sending.');
        const request = {
          body: text, idempotencyKey: key,
          kind: (reply ? 'reply' : kind.value) as MessageKind,
          to: reply ? undefined : to.value,
          replyTo: reply?.id,
        };
        // Never send as someone's coding agent, even if this user owns it.
        const sender = await this.join();
        if (!this.workspace.current()) return;
        if (sender.id === (reply?.from.id || request.to)) throw new Error('Choose another session. This is your browser.');
        const sent = await client.send({ ...request, from: sender.id });
        if (!this.workspace.current()) return;
        dismiss();
        toast('Sent to ' + sent.recipients.map(s => s.name).join(', '));
        this.workspace.filter('messages', '');
      } },
    });
    form.oninput = () => { key = randomKey(); };
    if (session || reply) body.focus();
  }

  // The listing already receives recent messages. Only reload a thread if a
  // new message belongs to it. Keep the API's per-user visibility rules.
  syncConversation(recent: Message[]) {
    const open = this.conversation;
    if (!open) return;
    if (!open.form.isConnected) this.conversation = undefined;
    else if (recent.some(m => m.thread === open.id && m.seq > open.lastSeq)) void open.load();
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
          if (m.seq <= open.lastSeq) continue;
          const item = el('article', m.id === message.id ? 'selected' : '',
            el('div', 'thread-heading', el('strong', '', m.from.name), icon(ArrowRight, 15),
              el('span', '', recipient(m, this.workspace.sessions)), el('span', 'kind ' + m.kind, m.kind)),
            el('p', 'body', m.body),
            el('div', 'thread-meta', stamp(m.createdAt),
              user && m.from.id !== this.senderId && button('Reply', () => this.compose(undefined, m), 'quiet', Mail)));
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
    const open = { form, id: message.thread, lastSeq: 0, load };
    this.conversation = open;
    await load();
  }
}
