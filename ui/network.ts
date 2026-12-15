import { Laptop, Maximize2, Monitor, Server } from 'lucide';
import type { Session } from '../src/protocol.ts';
import { agentIcon, agentName, button, el, icon, square } from './elements.ts';

export const compactMap = window.matchMedia('(max-width: 700px)');

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string>) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  return node;
}

export const deviceIcon = (name: string) => /server|linux|vm-|runner|ci-|ec2/i.test(name) ? Server
  : /desktop|studio|imac|mini|workstation/i.test(name) ? Monitor : Laptop;

type NodeInfo = Pick<Session, 'name' | 'agent' | 'host' | 'status'> & { summary?: string | null };

function mapNode(session: NodeInfo, click?: () => void) {
  const node = click ? button('', click, 'map-node') : el('div', 'map-node');
  const { name, host, status, agent, summary } = session;
  node.classList.add(status);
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
  const motion = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const center = 150;
  for (let i = 0; i < nodes.length; i++) {
    const session = nodes[i]!;
    const right = i % 2 === 1;
    const count = Math.floor((nodes.length + (right ? 0 : 1)) / 2);
    const row = Math.floor(i / 2);
    const y = center + (row - (count - 1) / 2) * (count === 2 ? 130 : 99);
    const delta = Math.abs(y - center);
    const left = compact ? 205 : delta ? 244 : 155;
    const x = right ? 1000 - left : left;
    const sign = right ? -1 : 1;
    const mid = x + (500 - x) * .53;
    const d = 'M' + x + ' ' + y + ' H' + (mid - sign * 42) +
      ' C' + (mid + sign * 28) + ' ' + y + ' ' + (mid - sign * 22) + ' ' + center +
      ' ' + (mid + sign * 55) + ' ' + center + ' H500';
    const line = svg('path', { d, class: session.status, 'vector-effect': 'non-scaling-stroke' });
    paths.append(line);
    if (session.status === 'online') {
      const packet = svg('path', { d, class: 'packet', pathLength: '100', 'vector-effect': 'non-scaling-stroke' });
      if (motion) {
        packet.append(svg('animate', {
          attributeName: 'stroke-dashoffset', from: right ? '0' : '103', to: right ? '103' : '0',
          begin: '-' + (1 + i * .6) + 's', dur: (4 + i * .3) + 's', repeatCount: 'indefinite',
        }));
      } else packet.setAttribute('stroke-dashoffset', String(40 + i * 3));
      paths.append(packet);
    }
    const node = mapNode(session, select && (() => select(session)));
    node.style.left = x / 10 + '%';
    node.style.top = y / 3 + '%';
    stage.append(node);
  }
  const logo = el('img');
  logo.src = '/mark.svg';
  logo.alt = 'comms hub';
  stage.append(el('div', 'center-node', logo));
  return stage;
}

export function loginDiagram() {
  return diagram(['claude', 'codex', 'cursor', 'human'].map(agent => ({
    agent, host: null, status: 'online', name: agent === 'human' ? 'Terminal' : agentName(agent),
  })));
}

export function network(sessions: Session[], open: (s: Session) => void, expand?: () => void) {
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
  view.append(diagram(sessions.slice(0, 6), open));
  return view;
}
