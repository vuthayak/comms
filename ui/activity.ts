import { Check, Clock3, RotateCcw, X } from 'lucide';
import type { Tell } from '../src/protocol.ts';
import { el, icon, relative, square } from './elements.ts';
import { traceRoute } from './network.ts';

// A receipt contains no message body. Only the offline examples supply a quote.
// Keep this state local to the currently visible page and signed-in account.
export function routeActivity(map?: HTMLElement, initial?: Tell[]) {
  const view = el('div', 'route-activity');
  const label = el('div', 'route-label');
  label.setAttribute('aria-live', 'polite');
  label.setAttribute('aria-atomic', 'true');
  let current: Tell | undefined;
  const statuses = (items: Tell[]) => new Map(items.map(t => [t.id, t.status]));
  let previous = initial && statuses(initial);
  const replay = square('Replay route', RotateCcw, () => play(true));
  const close = square('Clear route', X, clear);
  view.hidden = true;
  view.append(label, replay, close);

  function clear() {
    current = undefined;
    view.hidden = true;
    label.replaceChildren();
    if (map) traceRoute(map, null, false);
  }
  function play(animate: boolean) {
    if (!current) return;
    if (map) traceRoute(map, current, animate);
    if (animate) {
      view.classList.remove('playing');
      void view.offsetWidth;
      view.classList.add('playing');
    }
  }
  function show(tell: Tell, example?: string) {
    // A locally confirmed send may come back on the next poll even after
    // the user cleared the animation. Only a change of outcome replays it.
    previous?.set(tell.id, tell.status);
    if (tell.status !== 'delivered' && tell.status !== 'queued') {
      clear();
      replay.hidden = true;
      label.append(el('strong', '', 'Message to @' + tell.person + ' ' + tell.status));
      view.hidden = false;
      return;
    }
    current = tell;
    replay.hidden = false;
    const queued = tell.status === 'queued';
    const mark = el('img');
    mark.src = '/mark.svg';
    mark.alt = 'via comms';
    const destination = queued ? '@' + tell.person : tell.to?.name;
    const outcome = queued ? 'Queued' : 'Delivered';
    const summary = queued ? 'Waiting for @' + tell.person + ' to choose a session.'
      : tell.reason.replace(/^sent to [^:]+: /, '');
    const path = el('div', 'route-path', el('strong', '', tell.from.name), el('i', 'leg'), mark,
      el('i', 'leg'), el('strong', '', destination), el('span', 'outcome', icon(queued ? Clock3 : Check, 14), outcome));
    label.replaceChildren(path, el('small', '', example ? '“' + example + '”' : relative(tell.updatedAt), ' · ', summary));
    view.dataset.outcome = tell.status;
    view.hidden = false;
    play(true);
  }

  // The first read is a baseline. A heartbeat or a new session timestamp
  // must never make an old message look like a new delivery.
  function sync(recent?: Tell[]) {
    if (!recent) return;
    const before = previous;
    previous = statuses(recent);
    if (!before) return;
    const changed = recent.filter(t => before.get(t.id) !== t.status &&
      (t.status === 'delivered' || t.status === 'queued' || t.id === current?.id));
    const update = changed.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (update) show(update);
  }
  return { view, show, sync, repaint: () => play(false) };
}
