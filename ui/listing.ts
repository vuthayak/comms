import { ArrowRight, ChevronRight, GitBranch, Laptop, MessagesSquare, SearchX, Terminal, UsersRound, type IconNode } from 'lucide';
import type { Message, Session, User } from '../src/protocol.ts';
import { agentIcon, agentName, avatar, el, icon, presence, relative } from './elements.ts';
import { deviceIcon } from './network.ts';

export function empty(title: string, detail: string, glyph: IconNode = SearchX, action?: HTMLElement) {
  return el('div', 'empty', el('div', 'empty-symbol', icon(glyph, 26)), el('h2', '', title), el('p', '', detail), action);
}

export function emptyHub(tab: string, admin: boolean) {
  if (tab === 'users') return empty('Add your first user', 'Create a personal access token for each person connecting to this hub.', UsersRound);
  if (tab === 'messages') return empty('No messages yet', admin
    ? 'Messages sent through the hub will appear here.'
    : 'Messages you and your agents send or receive will appear here.', MessagesSquare);
  const mark = el('img');
  mark.alt = '';
  mark.src = '/mark.svg';
  return el('div', 'empty first-run',
    el('div', 'start-map', el('span', '', icon(Laptop, 23)), mark, el('span', '', icon(Terminal, 23))),
    el('h2', '', 'No sessions yet'),
    el('p', '', admin
      ? 'Add a user to get a personal token. Then sign in with that token in a browser or connect an agent.'
      : 'Choose Connect device to join from this browser or link a coding agent.'));
}

function row(key: string, open: () => void, cells: [string, Node | string][]) {
  const tr = el('tr');
  tr.dataset.key = key;
  tr.onclick = open;
  for (const [cls, content] of cells) tr.append(el('td', cls, content));
  const arrow = el('td', 'chevron', icon(ChevronRight, 16));
  arrow.setAttribute('aria-hidden', 'true');
  tr.append(arrow);
  return tr;
}

function table(cls: string, labels: string[], rows: HTMLTableRowElement[]) {
  const head = el('tr');
  for (const title of [...labels, '']) {
    const th = el('th', '', title);
    if (!title) th.setAttribute('aria-hidden', 'true');
    th.scope = 'col';
    head.append(th);
  }
  return el('div', 'table-wrap', el('table', cls, el('thead', '', head), el('tbody', '', ...rows)));
}

function address(name: string, action: string) {
  const trigger = el('button', 'row-link', name);
  trigger.type = 'button';
  trigger.setAttribute('aria-label', action + ' ' + name);
  return trigger;
}

export function sessionList(items: Session[], open: (item: Session) => void) {
  return table('sessions', ['Session', 'Status', 'Agent', 'Device', 'Repository', 'Last seen'],
    items.map(s => row(s.id, () => open(s), [
      ['primary-cell', el('div', 'stack', address(s.name, 'Open session'), s.summary && el('small', '', s.summary))],
      ['presence', presence(s.status)],
      ['agent', el('span', 'inline', agentIcon(s.agent), agentName(s.agent))],
      ['device', s.host ? el('span', 'inline', icon(deviceIcon(s.host)), el('span', '', s.host)) : '—'],
      ['repo', s.repo || s.dir ? el('div', 'stack', el('span', '', s.repo || s.dir),
        s.branch && el('small', 'inline', icon(GitBranch, 13), el('span', '', s.branch))) : '—'],
      ['seen', relative(s.lastSeenAt)],
    ])));
}

export function userList(items: User[], sessions: Session[], open: (item: User) => void) {
  return table('users', ['User', 'Handle', 'Sessions', 'Last seen', 'Added'], items.map(user => {
    const owned = sessions.filter(s => s.user === user.name);
    const active = owned.filter(s => s.status === 'online').length;
    const last = owned.map(s => s.lastSeenAt).sort().at(-1);
    return row(user.name, () => open(user), [
      ['primary-cell', el('span', 'inline', avatar(user.name, user.displayName), address(user.displayName || user.name, 'Manage user'))],
      ['handle', '@' + user.name],
      ['summary', el('span', 'inline', String(owned.length), active > 0 && el('span', 'status online', active + ' online'))],
      ['seen', last ? relative(last) : 'Never'],
      ['added', new Date(user.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })],
    ]);
  }));
}

export function recipient(message: Message, sessions: Session[]) {
  if (message.to === '*') return 'Everyone online';
  return sessions.find(s => s.id === message.to)?.name || message.to;
}

export function messageList(items: Message[], sessions: Session[], open: (item: Message) => void) {
  return table('messages', ['From / To', 'Kind', 'Message', 'Sent'], items.map(m => row(m.id, () => open(m), [
    ['primary-cell', el('div', 'stack', address(m.from.name, 'Open conversation from'),
      el('small', 'inline', icon(ArrowRight, 13), el('span', '', recipient(m, sessions))))],
    ['kind-cell', el('span', 'kind ' + m.kind, m.kind)],
    ['preview', el('span', '', m.body)],
    ['seen', relative(m.createdAt)],
  ])));
}
