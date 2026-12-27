import { RotateCcw, ShieldCheck } from 'lucide';
import type { Audience, Policy, Session, SessionPolicyOverrides } from '../src/protocol.ts';
import { panel } from './dialog.ts';
import { button, dropdown, el, icon, input, select } from './elements.ts';

export function toggle(label: string, checked: boolean) {
  const node = el('input', 'toggle');
  node.type = 'checkbox';
  node.setAttribute('role', 'switch');
  node.ariaLabel = label;
  node.checked = checked;
  return node;
}

function audience(label: string, value: Audience | undefined, any = 'Everyone', fallback?: Audience) {
  const options: [string, string][] = [['any', any], ['some', 'Selected people'], ['none', 'Nobody']];
  if (fallback !== undefined) options.unshift(['default', 'Default · ' +
    (fallback === '*' ? any : fallback.length ? 'Selected people' : 'Nobody')]);
  const mode = select(label, options, value === undefined ? 'default' : value === '*' ? 'any' : value.length ? 'some' : 'none');
  const list = value ?? fallback;
  const people = input('maya, sam', Array.isArray(list) ? list.join(', ') : '', 6800);
  people.ariaLabel = label + ' handles';
  people.autocapitalize = 'off';
  people.spellcheck = false;
  const inherited = el('small', '', Array.isArray(fallback) && fallback.length > 0 && fallback.join(', '));
  const row = el('div', 'audience', el('span', '', label), dropdown(mode), people, inherited);
  function sync() {
    people.hidden = mode.value !== 'some';
    inherited.hidden = mode.value !== 'default' || !inherited.textContent;
  }
  mode.onchange = sync;
  sync();
  const read = (): Audience => {
    if (mode.value === 'default' && fallback !== undefined) return fallback;
    if (mode.value === 'any') return '*';
    if (mode.value === 'none') return [];
    const handles = [...new Set(people.value.split(',').map(s => s.trim().replace(/^@/, '')))];
    if (handles.length > 200 || handles.some(s => !/^[a-z0-9][a-z0-9._-]{0,31}$/.test(s))) {
      throw new Error('For “' + label + '”, enter valid handles separated by commas.');
    }
    return handles;
  };
  return { row, read, mode, sync };
}

function routedSetting(auto: Policy['autoAnswer']) {
  const label = 'Answer questions routed by name';
  const control = toggle(label, auto.routed === true);
  const row = el('div', 'rules', el('label', 'switch-line', el('span', '', label), control),
    el('small', '', 'Also let a copy answer when someone on your list asks for you by name and Comms selects this session. Includes follow-up questions.'));
  const read = () => auto.routed !== undefined || control.checked ? { routed: control.checked } : {};
  return { row, read };
}

export function permissions(policy: Policy, user: string) {
  const receive = audience('Messages from', policy.receiveFrom);
  const request = audience('Requests from', policy.receiveRequestsFrom);
  const enabled = toggle('Automatic answers', policy.autoAnswer.enabled);
  const routed = routedSetting(policy.autoAnswer);
  const answers = audience('Answer questions from', policy.autoAnswer.from, 'Everyone else');
  const hint = el('small', '', 'To include your own agents, choose Selected people and add ' + user + '.');
  const warning = el('p', 'notice', 'Anyone you allow here can receive information from your conversation. Model usage may incur costs.');
  const sync = () => { answers.row.hidden = hint.hidden = warning.hidden = routed.row.hidden = !enabled.checked; };
  enabled.onchange = sync;
  sync();
  const content = [
    el('div', 'rules', el('h3', '', 'Incoming messages'), receive.row, request.row,
      el('small', '', 'Requests let a teammate propose work. They also need message access. Approve tasks separately on your computer. Your own sessions and direct replies always get through.')),
    el('div', 'rules', el('label', 'switch-line', el('strong', '', 'Automatic answers'), enabled),
      el('p', 'description', 'A read-only copy of Claude Code or Codex can answer direct questions while you keep working.'),
      answers.row, hint, routed.row, warning),
  ];
  function read(): Policy {
    const from = enabled.checked ? answers.read() : policy.autoAnswer.from;
    if (enabled.checked && !from.length) throw new Error('Choose who can receive automatic answers, or switch them off.');
    return { receiveFrom: receive.read(), receiveRequestsFrom: request.read(), autoAnswer: { enabled: enabled.checked, from, ...routed.read() } };
  }
  return { content, read };
}

export interface SessionPermissions {
  defaults: Policy;
  overrides: SessionPolicyOverrides;
  save(next: SessionPolicyOverrides): Promise<void>;
}

/** The two UIs edit the same three independent settings. A default is a
 * reference to the account setting, never a copied list of today's handles. */
export function sessionPanel(s: Session, identity: HTMLElement[], details: HTMLElement[], access?: SessionPermissions) {
  if (!access) return panel('Session details', [...identity, ...details], { session: s.id });
  const { defaults, overrides } = access;
  const messages = audience('Messages from', overrides.receiveFrom, 'Everyone', defaults.receiveFrom);
  const requests = audience('Requests from', overrides.receiveRequestsFrom, 'Everyone', defaults.receiveRequestsFrom);
  const canAnswer = ['codex', 'claude-code', 'claude'].includes(s.agent);
  const auto = overrides.autoAnswer ?? defaults.autoAnswer;
  const routed = routedSetting(auto);
  const mode = select('Automatic answers', [
    ['default', 'Default · ' + (defaults.autoAnswer.enabled ? 'On' : 'Off')], ['off', 'Off'], ['on', 'On'],
  ], overrides.autoAnswer === undefined ? 'default' : auto.enabled ? 'on' : 'off');
  const answers = audience('Answer questions from', auto.from, 'Everyone else');
  const who = defaults.autoAnswer.from;
  const automatic = el('small', '', 'Default recipients for direct questions are ' +
    (who === '*' ? 'everyone except you' : who.length ? who.join(', ') : 'nobody') +
    (defaults.autoAnswer.routed ? '. Includes questions routed by name.' : '. Direct questions only.'));
  const caution = el('small', 'notice', 'Answers can share conversation details and use model credits. To include your own sessions, select ' + s.user + ' explicitly.');
  function sync() {
    automatic.hidden = mode.value !== 'default' || !defaults.autoAnswer.enabled;
    answers.row.hidden = caution.hidden = routed.row.hidden = mode.value !== 'on';
  }
  mode.onchange = sync;
  sync();
  const reset = button('Use defaults', () => {
    for (const control of [messages, requests]) { control.mode.value = 'default'; control.sync(); }
    mode.value = 'default';
    sync();
  }, 'quiet', RotateCcw);
  const rules = el('section', 'rules session-rules',
    el('div', 'session-rules-title', el('h3', 'inline', icon(ShieldCheck, 18), 'Session permissions'), reset),
    el('p', 'description', 'Changes apply only to this session. Default settings follow your account.'),
    messages.row, requests.row,
    el('small', '', 'Requests allow task proposals and also require message access. Review them in Tasks. Your own sessions and direct replies always get through.'),
    canAnswer && el('div', 'audience', el('span', '', 'Automatic answers'), dropdown(mode)),
    canAnswer && automatic, canAnswer && answers.row, canAnswer && routed.row, canAnswer && caution,
    s.agent === 'codex' && el('small', '', 'Automatic answers require a live Codex bridge.'),
    s.agent === 'claude-desktop' && el('small', '', 'Chat checks this inbox on demand. A new chat mailbox starts with your defaults.'),
    s.agent === 'antigravity' && el('small', '', 'These permissions apply to this Antigravity chat. Mail waits for an inbox check; automatic answers are not available.'),
    s.agent === 'cursor' && el('small', '', 'These permissions apply to this Cursor chat. Other chats have their own inboxes.'));
  const view = el('div', 'session-view', el('div', 'session-identity', ...identity), rules, el('div', 'session-meta', ...details));
  const form = panel('Session details', [view], { session: s.id, submit: { label: 'Save permissions', save: async () => {
    const next: SessionPolicyOverrides = {};
    if (messages.mode.value !== 'default') next.receiveFrom = messages.read();
    if (requests.mode.value !== 'default') next.receiveRequestsFrom = requests.read();
    if (mode.value !== 'default') {
      const enabled = mode.value === 'on';
      const from = enabled ? answers.read() : auto.from;
      if (enabled && !from.length) throw new Error('Choose who can receive automatic answers, or turn them off.');
      next.autoAnswer = { enabled, from, ...routed.read() };
    }
    await access.save(next);
  } } });
  return form;
}
