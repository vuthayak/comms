import { Check, Clock3, Laptop, Maximize2, Monitor, Server } from 'lucide';
import type { Session, Tell } from '../src/protocol.ts';
import { agentIcon, agentName, button, el, icon, square } from './elements.ts';

export const compactMap = window.matchMedia('(max-width: 700px)');

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string>) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  return node;
}

export const deviceIcon = (name: string) => /server|linux|vm-|runner|ci-|ec2/i.test(name) ? Server
  : /desktop|studio|imac|mini|workstation/i.test(name) ? Monitor : Laptop;

type NodeInfo = Pick<Session, 'name' | 'agent' | 'host' | 'status'> & { id?: string; summary?: string | null };

function mapNode(session: NodeInfo, click?: () => void) {
  const node = click ? button('', click, 'map-node') : el('div', 'map-node');
  const { name, host, status, agent, summary } = session;
  node.classList.add(status);
  if (session.id) node.dataset.session = session.id;
  node.title = [name, summary, agentName(agent), host, status].filter(Boolean).join(' · ');
  node.append(agentIcon(agent), el('span', 'node-meta', el('strong', '', name),
    summary ? el('span', 'node-device node-task', el('span', '', summary)) :
      host && el('span', 'node-device', icon(deviceIcon(host), 13), el('span', '', host))), el('i', 'dot'));
  if (click) node.setAttribute('aria-description', agentName(agent) + ', ' + status);
  return node;
}

/** The paths run underneath the buttons, so resizing never detaches an endpoint. */
function diagram<T extends NodeInfo>(nodes: T[], select?: (session: T) => void) {
  const stage = el('div', 'diagram');
  const paths = svg('svg', { viewBox: '0 0 1000 300', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  stage.append(paths);
  const compact = compactMap.matches;
  const center = 150;
  const hub = el('div', 'center-node');
  const logo = el('img');
  logo.src = '/mark.svg';
  logo.alt = 'comms hub';
  hub.append(logo);
  for (let i = 0; i < nodes.length; i++) {
    const session = nodes[i]!;
    const right = i % 2 === 1;
    const count = Math.floor((nodes.length + (right ? 0 : 1)) / 2);
    const row = Math.floor(i / 2);
    const y = center + (row - (count - 1) / 2) * (count === 2 ? 130 : 99);
    const delta = Math.abs(y - center);
    const left = compact ? 205 : delta ? 225 : 185;
    const x = right ? 1000 - left : left;
    const sign = right ? -1 : 1;
    // Narrow cards reach further into the middle in proportion to the map.
    // Bend their lines in the gap, clear of the next card down.
    const mid = x + (500 - x) * (compact ? .74 : .59);
    const d = 'M' + x + ' ' + y + ' H' + (mid - sign * 42) +
      ' C' + (mid + sign * 28) + ' ' + y + ' ' + (mid - sign * 22) + ' ' + center +
      ' ' + (mid + sign * 55) + ' ' + center + ' H500';
    const line = svg('path', { d, class: session.status, 'vector-effect': 'non-scaling-stroke' });
    if (session.id) line.dataset.session = session.id;
    paths.append(line);
    const node = mapNode(session, select && (() => select(session)));
    node.onpointerenter = node.onfocus = () => line.classList.add('pointed');
    node.onpointerleave = node.onblur = () => line.classList.remove('pointed');
    node.style.left = x / 10 + '%';
    node.style.top = y / 3 + '%';
    stage.append(node);
  }
  stage.append(hub);
  return stage;
}

/** A route is an actual sender receipt. Both SVG curves run from a card to
 * the hub, so the second leg always travels backwards along its curve. */
export function traceRoute(map: HTMLElement, tell: Tell | null, play: boolean) {
  const stage = map.querySelector<HTMLElement>('.diagram');
  if (!stage) return;
  for (const transient of stage.querySelectorAll('.trace')) transient.remove();
  for (const endpoint of stage.querySelectorAll('[data-leg]')) endpoint.removeAttribute('data-leg');
  stage.classList.remove('playing');
  delete stage.dataset.outcome;
  if (!tell || (tell.status !== 'delivered' && tell.status !== 'queued')) return;
  const paths = stage.querySelector('svg')!;
  const hub = stage.querySelector('.center-node')!;
  const cards = [...stage.querySelectorAll<HTMLElement>('.map-node')];
  const curves = [...paths.querySelectorAll('path')];
  function leg({ id, name }: { id: string; name: string }, direction: 'in' | 'out') {
    const card = cards.find(n => n.dataset.session === id);
    const line = curves.find(n => n.dataset.session === id);
    if (!card || !line) {
      // People sending from the UI, filtered sessions and sessions on other
      // map pages need an endpoint without changing the user's filters.
      const endpoint = el('span', 'trace map-endpoint ' + direction, name);
      endpoint.title = name;
      stage!.append(endpoint);
      paths.append(svg('path', { class: 'trace', 'data-leg': direction, d: direction === 'in' ? 'M500 272V150' : 'M500 28V150' }));
      return;
    }
    card.dataset.leg = line.dataset.leg = direction;
    if (direction === 'out') card.append(el('span', 'trace route-check', icon(Check, 13)));
  }
  leg(tell.from, 'in');
  if (tell.status === 'delivered' && tell.to) leg(tell.to, 'out');
  if (tell.status === 'queued') hub.append(el('span', 'trace route-clock', icon(Clock3, 16)));
  stage.dataset.outcome = tell.status;
  if (!play || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  // Start a fresh single pass, even on repeated plays of the same route.
  void stage.offsetWidth;
  stage.classList.add('playing');
  for (const path of paths.querySelectorAll<SVGPathElement>('path[data-leg]')) {
    paths.append(svg('path', { class: 'trace packet ' + path.dataset.leg, d: path.getAttribute('d')!, pathLength: '100' }));
  }
}

export function loginDiagram() {
  return diagram(['claude', 'codex', 'antigravity', 'cursor', 'human'].map(agent => ({
    agent, host: null, status: 'online', name: agent === 'human' ? 'Terminal' : agentName(agent),
  })));
}

export function network(sessions: Session[], open: (s: Session) => void, expand?: () => void, owner?: string) {
  const online = sessions.filter(s => s.status === 'online').length;
  const devices = new Set(sessions.map(s => s.host).filter(Boolean)).size;
  const stats = el('div', 'legend',
    el('span', 'online', el('i', 'dot'), online + ' online'),
    el('span', 'offline', el('i', 'dot'), (sessions.length - online) + ' offline'),
    devices > 0 && el('span', 'devices', icon(Laptop, 15), devices + (devices === 1 ? ' device' : ' devices')));
  const view = el('section', 'network', stats);
  view.setAttribute('aria-label', 'Session map');
  if (expand) view.append(square('Expand map', Maximize2, expand));
  if (expand && sessions.length > 6) view.append(button('+' + (sessions.length - 6) + ' more', expand, 'more-nodes'));
  // Keep my sessions together on the left when both columns can fit.
  const first = sessions.slice(0, 6);
  const mine = first.filter(s => s.user === owner);
  const others = first.filter(s => s.user !== owner);
  const ordered = mine.length === Math.ceil(first.length / 2)
    ? first.map((_, i) => (i % 2 ? others : mine)[Math.floor(i / 2)]!) : first;
  view.append(diagram(ordered, open));
  return view;
}
