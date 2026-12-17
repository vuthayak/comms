import {
  ArrowRight, ChevronDown, Eye, EyeOff, ListFilter, LockKeyhole, ClipboardList,
  LogOut, MessagesSquare, MonitorUp, PanelsTopLeft, PenLine, Plus, RefreshCw, Route, Search,
  Server, Settings2, ShieldCheck, UserPlus, UsersRound,
} from 'lucide';
import { HubClient, HubRequestError } from '../src/client.ts';
import type { Message, Session, Tell, User } from '../src/protocol.ts';
import { routeActivity } from './activity.ts';
import { enter } from './motion.ts';
import { dialog, dismiss, errorText } from './dialog.ts';
import { agentName, avatar, button, byId, dropdown, el, icon, toast } from './elements.ts';
import { empty, emptyHub, messageList, recipient, sessionList, userList } from './listing.ts';
import { compactMap, loginDiagram, network } from './network.ts';
import { joinFromLink, Panels } from './panels.ts';

const app = byId('app');
const login = byId('login');
const token = byId<HTMLInputElement>('token');
const reveal = byId('reveal');
const identity = byId('identity');
const account = byId('account');
const input = byId<HTMLInputElement>('search');
const refreshButton = byId<HTMLButtonElement>('refresh');
const nav = Array.from(document.querySelectorAll<HTMLAnchorElement>('nav a'));
const pages = { sessions: 'Sessions', messages: 'Messages', users: 'Users' };
type Page = keyof typeof pages;
const key = 'comms-token';
const pageSize = 30;
let workspace: Dashboard | undefined;
let timer: number;
let revealed = false;

function setAccount(open: boolean) {
  account.hidden = !open;
  identity.setAttribute('aria-expanded', String(open));
}

function setVisible(visible: boolean) {
  revealed = visible;
  token.type = visible ? 'text' : 'password';
  reveal.setAttribute('aria-label', visible ? 'Hide token' : 'Show token');
  reveal.replaceChildren(icon(visible ? EyeOff : Eye));
}

function logout(message = '') {
  workspace?.abort.abort();
  workspace = undefined;
  window.clearTimeout(timer);
  try { sessionStorage.removeItem(key); } catch { /* Private browsing with storage disabled. */ }
  setAccount(false);
  dismiss();
  toast('');
  app.hidden = true;
  for (const id of ['listing', 'map', 'activity', 'actions', 'filters', 'profile', 'account-actions', 'identity', 'foot', 'health']) byId(id).replaceChildren();
  input.value = '';
  token.value = '';
  setVisible(false);
  login.hidden = false;
  byId('login-error').textContent = message;
  document.title = 'Sign in · comms';
  if (location.hash) history.replaceState(null, '', location.pathname);
}

async function connect(value: string) {
  const submit = byId<HTMLButtonElement>('sign-in');
  if (!value || submit.disabled) return;
  submit.disabled = true;
  submit.replaceChildren('Connecting…');
  byId('login-error').textContent = '';
  const abort = new AbortController();
  const client = new HubClient({
    url: location.origin, token: value, timeoutMs: 10_000,
    fetch: (url, init) => fetch(url, {
      ...init, cache: 'no-store', redirect: 'error',
      signal: init?.signal ? AbortSignal.any([abort.signal, init.signal]) : abort.signal,
    }),
  });
  try {
    let user: User | null = null;
    // The prefix is just a hint. Only a successful API request grants access.
    if (value.startsWith('comms_u_')) {
      try {
        user = await client.me();
      } catch (reason) {
        if (!(reason instanceof HubRequestError && reason.status === 401)) throw reason;
      }
    }
    if (!user) await client.adminListUsers();
    try { sessionStorage.setItem(key, value); } catch { /* Keep it in memory only. */ }
    token.value = '';
    setVisible(false);
    login.hidden = true;
    app.hidden = false;
    workspace = new Dashboard(client, user, abort);
    workspace.show();
  } catch (reason) {
    const denied = reason instanceof HubRequestError && [401, 403].includes(reason.status);
    if (denied) logout('That token was not accepted. Check it and try again.');
    else {
      // An interrupted connection says nothing about the token. Allow a retry.
      setVisible(false);
      token.value = value;
      byId('login-error').textContent = errorText(reason);
    }
    token.focus();
  } finally {
    submit.disabled = false;
    submit.replaceChildren('Connect', icon(ArrowRight));
  }
}

function matches(query: string, ...fields: (string | null)[]) {
  return fields.some(value => value?.toLowerCase().includes(query));
}

function statusFilter(online: boolean, value: string) {
  return !value || (value === 'online') === online;
}

class Dashboard {
  readonly client: HubClient;
  readonly user: User | null;
  readonly abort: AbortController;
  private readonly panels: Panels;
  sessions: Session[] = [];
  private messages: Message[] = [];
  private users: User[] = [];
  private page: Page = 'sessions';
  private kind = '';
  private status = '';
  private currentPage = 1;
  private mapKey = '';
  private activity = routeActivity(byId('map'));
  private lastSync = 0;
  private renderKey = '';
  private fetching = 0;
  private ready = false;

  constructor(client: HubClient, user: User | null, abort: AbortController) {
    this.client = client;
    this.user = user;
    this.abort = abort;
    this.panels = new Panels(this);
    const name = user?.displayName || user?.name || 'Admin';
    nav[2]!.hidden = !!user;
    identity.replaceChildren(avatar(user?.name || 'admin', name), el('span', 'account-name', name), icon(ChevronDown, 15));
    byId('profile').replaceChildren(el('strong', '', user ? '@' + user.name : 'Hub admin'),
      el('small', '', (user?.role === 'owner' ? 'Owner · ' : '') + location.host));
    const menu = (label: string, glyph: Parameters<typeof icon>[0], action: () => void) => {
      const item = el('button', '', icon(glyph), label);
      item.type = 'button';
      item.onclick = () => { setAccount(false); action(); };
      return item;
    };
    byId('account-actions').replaceChildren(...[
      user && menu('Routing', Route, () => this.panels.routing()),
      user && menu('Tasks', ClipboardList, () => this.panels.tasks()),
      user && menu('Permissions', ShieldCheck, () => void this.panels.permissions()),
      this.manages && menu('Invitations', UserPlus, () => void this.panels.invitations()),
      this.manages && menu('Hub settings', Settings2, () => void this.panels.hubSettings()),
    ].filter((item): item is HTMLButtonElement => !!item));
  }

  /** Owners and the admin can invite people and change the hub's settings. */
  get manages() {
    return !this.user || this.user.role === 'owner';
  }

  current = () => workspace === this;

  setup = () => this.panels.setup();

  filter = (page: Page, query: string, receipt?: Tell) => {
    if (page !== this.page) history.pushState(null, '', '#' + page);
    this.show(query, receipt);
  };

  show(query = '', receipt?: Tell) {
    const hash = location.hash.slice(1);
    const previous = this.page;
    this.page = hash === 'messages' || (hash === 'users' && !this.user) ? hash : 'sessions';
    this.kind = this.status = this.mapKey = this.renderKey = '';
    this.currentPage = 1;
    this.ready = false;
    this.lastSync = 0;
    const title = pages[this.page];
    document.title = title + ' · comms';
    setAccount(false);
    for (const link of nav) {
      if (link.hash === '#' + this.page) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    byId('title').replaceChildren(title, el('span', 'count'));
    const actions = byId('actions');
    actions.replaceChildren();
    if (this.page === 'sessions') actions.append(button('Connect device', this.setup, 'secondary', MonitorUp));
    if (this.manages && this.page !== 'messages') actions.append(button('Invite', () => this.panels.newInvitation(), 'secondary', UserPlus));
    if (!this.user && this.page !== 'messages') actions.append(button('Add user', () => this.panels.addUser(), 'primary', Plus));
    if (this.user) {
      if (this.page === 'messages') actions.append(button('Routing', () => this.panels.routing(), 'secondary', Route));
      const compose = button('New message', () => this.panels.compose(), 'primary', PenLine);
      compose.disabled = true;
      actions.append(compose);
    }
    if (this.page === 'messages' && !this.user) actions.append(el('span', 'audit', icon(LockKeyhole, 14), 'Admin audit log'));
    input.value = query;
    input.placeholder = 'Search ' + title.toLowerCase() + '…';
    input.setAttribute('aria-label', 'Search ' + title.toLowerCase());
    byId('map').hidden = true;
    byId('map').replaceChildren();
    this.activity = routeActivity(this.page === 'sessions' ? byId('map') : undefined);
    byId('activity').replaceChildren(this.activity.view);
    if (previous !== this.page) enter(byId('main'));
    byId('listing').replaceChildren(el('div', 'loading', 'Loading ' + title.toLowerCase() + '…'));
    byId('toolbar').hidden = true;
    byId('filters').replaceChildren();
    byId('foot').replaceChildren();
    byId('updated').textContent = '';
    window.scrollTo(0, 0);
    const activity = this.activity;
    void this.refresh().then(() => {
      if (receipt && this.current() && activity === this.activity) activity.show(receipt);
    });
  }

  async refresh() {
    const request = ++this.fetching;
    window.clearTimeout(timer);
    refreshButton.disabled = true;
    try {
      const [sessions, messages, users, receipts] = await Promise.all([
        this.user ? this.client.listSessions({ all: true }) : this.client.adminListSessions(),
        this.page !== 'messages' ? [] : this.user ? this.client.myMessages(200)
          : this.client.adminMessages({ recent: true, limit: 200 }).then(r => r.messages),
        this.page === 'users' ? this.client.adminListUsers() : [],
        this.page === 'sessions' && this.user ? this.client.tells(10).catch(() => undefined) : undefined,
      ]);
      if (!this.current() || request !== this.fetching) return;
      // Keep nodes stable across heartbeats, even if timestamps change.
      this.sessions = sessions.sort((a, b) => a.status === b.status
        ? a.name.localeCompare(b.name) : a.status === 'online' ? -1 : 1);
      this.panels.syncBrowser();
      this.users = users;
      this.messages = messages.reverse();
      this.panels.syncConversation(this.messages);
      this.ready = true;
      const compose = document.querySelector<HTMLButtonElement>('#actions button.primary');
      if (compose && this.user) compose.disabled = false;
      this.lastSync = Date.now();
      byId('health').className = 'online';
      byId('health').replaceChildren(el('i', 'dot'), 'Hub online');
      byId('offline').hidden = true;
      byId('updated').textContent = 'Updated just now';
      this.filters();
      this.render();
      this.activity.sync(receipts);
    } catch (reason) {
      if (!this.current() || request !== this.fetching) return;
      if (reason instanceof HubRequestError && [401, 403].includes(reason.status)) {
        logout('Your token no longer works. Sign in with a new token.');
        return;
      }
      byId('health').className = 'offline';
      byId('health').replaceChildren(el('i', 'dot'), 'Reconnecting');
      const notice = byId('offline');
      notice.hidden = false;
      notice.textContent = 'Cannot reach the hub. Retrying automatically.';
      byId('updated').textContent = this.lastSync ? 'Last updated ' + new Date(this.lastSync).toLocaleTimeString() : '';
      if (!this.ready) byId('listing').replaceChildren(empty('Connection interrupted', errorText(reason), Server,
        button('Try again', () => void this.refresh(), 'secondary', RefreshCw)));
    } finally {
      if (this.current() && request === this.fetching) {
        refreshButton.disabled = false;
        if (!document.hidden) timer = window.setTimeout(() => void this.refresh(), 5000);
      }
    }
  }

  // Retain native select focus, even when live refresh changes the table.
  private filters() {
    const box = byId('filters');
    const agents = [...new Set(this.sessions.map(s => s.agent))].sort();
    const kinds = this.page === 'sessions' ? agents : ['note', 'question', 'decision', 'request', 'reply'];
    const key = JSON.stringify(kinds);
    if (box.childElementCount && box.dataset.key === key) return;
    box.dataset.key = key;
    if (!kinds.includes(this.kind)) this.kind = '';
    box.replaceChildren();
    if (this.page !== 'messages') {
      const status = el('select');
      status.setAttribute('aria-label', 'Filter by status');
      for (const [id, label] of [['', 'All statuses'], ['online', 'Online'], ['offline', 'Offline']] as const) {
        status.add(new Option(label, id, false, this.status === id));
      }
      status.onchange = () => { this.status = status.value; this.search(); };
      box.append(dropdown(status, ListFilter));
    }
    if (this.page !== 'users') {
      const kind = el('select');
      const agents = this.page === 'sessions';
      kind.setAttribute('aria-label', agents ? 'Filter by agent' : 'Filter by message type');
      kind.add(new Option(agents ? 'All agents' : 'All types', ''));
      for (const name of kinds) {
        kind.add(new Option(agents ? agentName(name) : name[0]!.toUpperCase() + name.slice(1), name, false, this.kind === name));
      }
      kind.onchange = () => { this.kind = kind.value; this.search(); };
      box.append(dropdown(kind, !agents ? ListFilter : undefined));
    }
  }

  search() {
    this.currentPage = 1;
    this.render();
  }

  resizeMap() {
    this.mapKey = '';
    this.render();
  }

  private render() {
    if (!this.ready) return;
    const query = input.value.trim().toLowerCase();
    const { sessions, page, panels } = this;
    const data = page === 'sessions' ? sessions : page === 'messages' ? this.messages : this.users;
    const title = pages[page].toLowerCase();
    const items = page === 'sessions' ? sessions.filter(s =>
      statusFilter(s.status === 'online', this.status) && (!this.kind || this.kind === s.agent) &&
      matches(query, s.id, s.name, s.host, s.repo, s.dir, s.branch, s.summary, agentName(s.agent), ...(s.work?.files ?? [])))
      : page === 'messages' ? this.messages.filter(m =>
        (!this.kind || m.kind === this.kind) && matches(query, m.body, m.from.name, m.to, m.thread, m.id, m.from.id,
          sessions.find(s => s.id === m.from.id)?.name ?? null, recipient(m, sessions)))
        : this.users.filter(u => matches(query, u.displayName, u.name, '@' + u.name) &&
          statusFilter(sessions.some(s => s.user === u.name && s.status === 'online'), this.status));

    const map = byId('map');
    byId('toolbar').hidden = !data.length && !this.status && !this.kind && !query;
    map.hidden = page !== 'sessions' || !items.length;
    if (!map.hidden) {
      const mapped = items as Session[];
      const signature = JSON.stringify(mapped.map(s => [s.id, s.name, s.status, s.host, s.agent, s.summary]));
      if (this.mapKey !== signature) {
        this.mapKey = signature;
        const open = (s: Session) => panels.session(this.sessions.find(row => row.id === s.id) || s);
        map.replaceChildren(network(mapped, open, () => panels.map(mapped), this.user?.name));
        this.activity.repaint();
      }
    }
    byId('title').querySelector('.count')!.textContent = String(items.length);
    const pagesTotal = Math.ceil(items.length / pageSize);
    this.currentPage = Math.min(this.currentPage, Math.max(1, pagesTotal));
    const start = (this.currentPage - 1) * pageSize;
    const visible = items.slice(start, start + pageSize);
    const listing = byId('listing');
    const footer = byId('foot');
    const signature = JSON.stringify([visible, items.length, data.length, start, Math.floor(this.lastSync / 30_000),
      page === 'users' && sessions.map(s => [s.id, s.status, s.lastSeenAt]), page === 'messages' && sessions.map(s => s.name)]);
    if (signature === this.renderKey) return;
    this.renderKey = signature;
    const focus = document.activeElement?.closest('tr')?.dataset.key;
    if (items.length) {
      listing.replaceChildren(page === 'sessions' ? sessionList(visible as Session[], s => panels.session(s))
        : page === 'users' ? userList(visible as User[], sessions, u => panels.manageUser(u))
          : messageList(visible as Message[], sessions, m => void panels.thread(m)));
      if (focus) {
        for (const row of listing.querySelectorAll('tr')) {
          if (row.dataset.key === focus) row.querySelector('button')?.focus({ preventScroll: true });
        }
      }
    } else if (!data.length) {
      listing.replaceChildren(emptyHub(page, !this.user));
    } else {
      listing.replaceChildren(empty('No matching ' + title, 'Try another search or clear the filters.', Search,
        button('Clear filters', () => { this.status = this.kind = input.value = ''; byId('filters').replaceChildren(); this.filters(); this.search(); }, 'secondary')));
    }
    footer.replaceChildren();
    if (!data.length || !items.length) return;
    const end = Math.min(start + pageSize, items.length);
    const label = page === 'messages' ? 'recent messages' : title;
    const count = (pagesTotal > 1 ? (start + 1) + '–' + end + ' of ' : '') + items.length;
    footer.append(el('span', '', count + (items.length === 1 ? ' ' + label.slice(0, -1) : ' ' + label) +
      (page === 'messages' && data.length === 200 ? ' · Showing the latest 200' : '')));
    if (pagesTotal > 1) {
      const move = (n: number) => {
        this.currentPage += n;
        this.render();
        byId('listing').scrollIntoView({ block: 'start' });
      };
      const prev = button('Previous', () => move(-1), 'secondary');
      const next = button('Next', () => move(1), 'secondary');
      prev.disabled = this.currentPage === 1;
      next.disabled = this.currentPage === pagesTotal;
      footer.append(el('div', 'actions', prev, next));
    }
  }
}

for (const [index, glyph] of [PanelsTopLeft, MessagesSquare, UsersRound].entries()) nav[index]!.prepend(icon(glyph));
byId('login-host').append(icon(Server, 16), location.host);
byId('login-privacy').prepend(icon(LockKeyhole, 14));
byId('sign-in').append(icon(ArrowRight));
byId('setup').prepend(icon(MonitorUp));
byId('logout').prepend(icon(LogOut));
refreshButton.append(icon(RefreshCw));
input.parentElement!.prepend(icon(Search, 18));
byId('illustration').append(loginDiagram());
reveal.onclick = () => setVisible(!revealed);
byId('login-form').onsubmit = event => {
  event.preventDefault();
  void connect(token.value.trim());
};
identity.onclick = () => setAccount(!!account.hidden);
byId('logout').onclick = () => logout();
byId('setup').onclick = () => { setAccount(false); workspace?.setup(); };
input.oninput = () => workspace?.search();
refreshButton.onclick = () => void workspace?.refresh();
document.addEventListener('click', event => {
  if (event.target instanceof Element && !event.target.closest('.account-tools')) setAccount(false);
});
document.addEventListener('keydown', event => {
  if (!workspace || dialog.open) return;
  if (event.key === 'Escape' && !account.hidden) { setAccount(false); identity.focus(); }
  if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey &&
      !(event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement)) {
    event.preventDefault();
    input.focus();
  }
});
document.querySelector<HTMLAnchorElement>('.skip')!.onclick = event => {
  event.preventDefault();
  byId('main').focus();
};
window.addEventListener('hashchange', () => workspace?.show());
compactMap.addEventListener('change', () => workspace?.resizeMap());
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void workspace?.refresh();
  else window.clearTimeout(timer);
});
setVisible(false);
// An invite's code arrives in the fragment. Take it out of the address bar and history at once.
const invited = /^#join=(ci_[A-Za-z0-9_-]{43})$/.exec(location.hash)?.[1];
if (location.hash.startsWith('#join=')) history.replaceState(null, '', location.pathname);
let saved = '';
try { saved = sessionStorage.getItem(key) || ''; } catch { /* Enter a token below. */ }
login.hidden = false;
if (invited) {
  logout();
  joinFromLink(invited, value => void connect(value));
} else if (saved) void connect(saved);
else logout();
