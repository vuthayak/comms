import { ArrowRight, Check, Inbox, Route, Send } from 'lucide';
import type { RoutingChange, RoutingData } from '../src/routing-controls.ts';
import type { Tell } from '../src/protocol.ts';
import { decisionSummary, routeActivity } from './activity.ts';
import { errorText } from './dialog.ts';
import { agentName, avatar, button, copyButton, dropdown, el, icon, relative, select, stamp, toast } from './elements.ts';

/** Load private mail only while its owner is looking at the routing view.
 * Keep it out of global state, persistent storage and task descriptions. */
export function routingView(load: () => Promise<RoutingData>, update: (change: RoutingChange) => Promise<void>,
  showRoute: (tell: Tell) => void, receipt?: Tell) {
  const area = el('div', 'routing', el('p', 'description', 'Loading routing…'));
  const activity = routeActivity();
  if (receipt) activity.show(receipt);
  let busy = false;

  let revision = 0;
  let snapshot: string | undefined;
  async function refresh(notice?: string) {
    const reading = ++revision;
    try {
      const data = await load();
      if (!area.isConnected || reading !== revision) return;
      // Leave active session choices untouched on an unchanged refresh.
      const next = JSON.stringify([data.settings, data.sessions.map(s => [s.id, s.name, s.summary, s.repo]), data.pending, data.sent]);
      if (notice || next !== snapshot) render(data, notice);
      snapshot = next;
    } catch (error) {
      if (!area.isConnected || reading !== revision) return;
      snapshot = undefined;
      area.replaceChildren(activity.view, el('p', 'error', errorText(error)), button('Try again', () => void refresh()));
    }
  }

  function render({ settings, sessions, pending, sent }: RoutingData, problem?: string) {
    const error = el('p', 'error', problem);
    error.setAttribute('role', 'alert');
    async function change(action: RoutingChange, notice: string) {
      if (busy || !area.isConnected) return;
      busy = true;
      revision++;
      area.inert = true;
      try {
        await update(action);
        if (area.isConnected) await refresh();
        if (area.isConnected) toast(notice);
      } catch (reason) {
        if (area.isConnected) await refresh(errorText(reason));
      } finally {
        busy = false;
        area.inert = false;
      }
    }

    const choices = sessions.map((s): [string, string] =>
      [s.id, [s.name, agentName(s.agent), s.summary || s.repo].filter(Boolean).join(' · ')]);
    const waiting = el('section', 'route-section',
      el('h3', 'inline', icon(Inbox), 'Waiting for a session', el('span', 'count', String(pending.length))),
      el('p', 'description', pending.length
        ? 'Only you can see these messages. Choose a session or let comms try again when your work changes.'
        : 'All caught up. Messages without a clear match wait here for up to 7 days.'));
    for (const item of pending) {
      const available = choices.filter(([id]) => item.eligible.includes(id));
      const target = select('Session for ' + item.from.name, [['', available.length ? 'Choose a session' : choices.length ? 'No permitted sessions' : 'No online sessions'], ...available]);
      target.disabled = !available.length;
      const assign = button('Assign', () => {
        if (target.value) void change({ type: 'assign', id: item.id, session: target.value }, 'Assigned to ' +
          sessions.find(s => s.id === target.value)!.name);
      }, 'secondary', ArrowRight);
      assign.disabled = true;
      target.onchange = () => { assign.disabled = !target.value; };
      const actions = el('div', 'route-actions');
      const dismiss = button('Dismiss', () => {
        actions.replaceChildren(el('span', '', 'Discard this message?'),
          button('Cancel', controls), button('Dismiss message', () =>
            void change({ type: 'dismiss', id: item.id }, 'Message dismissed'), 'danger'));
      }, 'danger-text');
      function controls() { actions.replaceChildren(dropdown(target), assign, dismiss); }
      controls();
      waiting.append(el('article', 'route-mail',
        el('div', 'route-line', avatar(item.from.user), el('strong', '', item.from.name),
          el('span', 'kind ' + item.kind, item.kind), el('small', '', relative(item.createdAt))),
        el('blockquote', '', item.body), el('small', '', item.reason + ' · Expires ' + stamp(item.expiresAt)), actions));
    }

    const selected = settings.defaultSession;
    if (selected && !sessions.some(s => s.id === selected.id)) choices.unshift([selected.id, selected.name + ' (offline)']);
    const fallback = select('Fallback session', [['', 'Keep unmatched messages here'], ...choices], selected?.id);
    const save = button('Save fallback', () => void change({ type: 'fallback', session: fallback.value || null, expectedId: selected?.id ?? null },
      fallback.value ? 'Fallback saved' : 'Fallback cleared'), 'secondary', Check);
    save.disabled = true;
    fallback.onchange = () => { save.disabled = fallback.value === (selected?.id ?? ''); };
    const preference = el('section', 'route-section', el('h3', 'inline', icon(Route), 'Fallback session'),
      el('p', 'description', 'If there’s no clear match, send to this session when it’s online and allowed. Saving also checks messages already waiting.'),
      el('div', 'route-actions', dropdown(fallback), save));

    const history = el('section', 'route-section', el('h3', 'inline', icon(Send), 'Sent by you'),
      el('p', 'description', sent.length ? 'Delivered means the message reached a mailbox. The agent may still be working.' :
        'Messages you send by name will appear here.'));
    for (const tell of sent) {
      const decision = decisionSummary(tell);
      history.append(el('div', 'route-receipt',
        el('div', 'route-line', el('strong', '', '@' + tell.person), el('span', 'kind ' + tell.status, tell.status),
          el('small', '', relative(tell.updatedAt)),
          (tell.status === 'delivered' || tell.status === 'queued') &&
            button('Show on map', () => showRoute(tell), 'quiet', Route),
          copyButton(tell.id, 'Copy receipt ID ' + tell.id)),
        el('small', '', tell.from.name + ' · ' + tell.kind + ' · ' + tell.reason),
        decision && el('strong', '', decision)));
    }
    activity.sync(sent);
    area.replaceChildren(activity.view, error, waiting, preference, history);
    if (problem) error.scrollIntoView({ block: 'nearest' });
  }
  // Other devices and sessions can change a queue while it's open.
  // Stop all reads as soon as this view is dismissed or replaced.
  const check = () => { if (!busy && area.isConnected && !document.hidden) void refresh(); };
  const timer = window.setInterval(check, 60_000);
  window.addEventListener('focus', check);
  const removed = new MutationObserver(() => {
    if (area.isConnected) return;
    window.clearInterval(timer);
    window.removeEventListener('focus', check);
    removed.disconnect();
  });
  removed.observe(document.body, { childList: true, subtree: true });
  void refresh();
  return area;
}
