import type { CreateTaskRequest, Message, Session, TaskKind, TellKind, TellRequest } from '../src/protocol.ts';
import { panel } from './dialog.ts';
import { dropdown, el, field, input, select } from './elements.ts';

export function randomKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
}

interface ComposeOptions {
  subtitle: string;
  task: (request: Omit<CreateTaskRequest, 'from'>) => Promise<void>;
  startTask?: boolean;
  tell: (request: Omit<TellRequest, 'from'>) => Promise<void>;
  direct?: {
    user: string;
    targets: Session[];
    session?: Session;
    reply?: Message;
    send: (request: { body: string; idempotencyKey: string; kind: TellKind | 'reply'; to?: string; replyTo?: string; decisionTtlSeconds?: number }) => Promise<void>;
  };
}

// Person is always a single destination here, including @handle. The direct
// choices are actual session IDs. There is no fallback to a broadcast.
export function compose(options: ComposeOptions) {
  const { direct } = options;
  const { targets = [], session, reply } = direct ?? {};
  const to = select('Recipient', [['person', 'Person · match a session'], ...targets.map((s): [string, string] =>
    [s.id, s.name + (s.status === 'offline' ? ' (offline)' : '')])], session?.id ?? 'person');
  const person = input('Name or @handle', '', 80);
  const who = field('Person', person);
  const kind = select('Message type', [['note', 'Note'], ['question', 'Question'], ['decision', 'Decision'], ['request', 'Task request']], options.startTask ? 'request' : 'note');
  const ttl = select('Expires after', [
    ['900', '15 minutes'], ['3600', '1 hour'], ['86400', '24 hours'], ['259200', '3 days'],
    ['604800', '7 days'], ['2592000', '30 days'],
  ], '604800');
  const deadline = field('Expires after', dropdown(ttl), 'Time starts when you send the request.');
  const work = select('Task type', [['patch', 'Propose code changes'], ['review', 'Review code'], ['tests', 'Draft tests']]);
  const title = input('What should change?', '', 120);
  const taskFields = el('div', 'task-fields', field('Task type', dropdown(work)), field('Task title', title));
  const body = el('textarea');
  body.required = true;
  body.maxLength = 16000;
  body.rows = 5;
  body.placeholder = 'Write a message…';
  const notice = el('small');
  function explain() {
    const decision = !reply && kind.value === 'decision';
    const task = !reply && kind.value === 'request';
    targets.forEach((s, i) => {
      const option = to.options[i + 1]!;
      option.disabled = task && (s.user === direct?.user || ['human', 'claude-desktop', 'comms-hub'].includes(s.agent));
      if (option.disabled && option.selected) to.value = 'person';
    });
    const routed = !reply && to.value === 'person';
    deadline.hidden = !decision;
    taskFields.hidden = !task;
    title.required = task;
    body.placeholder = task ? 'Describe the objective, context and expected outcome…' : decision ? 'What choice do you need this person to make?' : 'Write a message…';
    const submit = form.querySelector('button[type=submit]')!;
    submit.textContent = task ? 'Propose task' : decision ? 'Ask for a decision' : reply ? 'Send reply' : 'Send message';
    who.hidden = !routed;
    person.required = routed;
    const target = targets.find(s => s.id === (reply ? reply.from.id : to.value));
    notice.textContent = task ? 'The recipient controls what runs. You’ll see the draft only when they share it.'
      : decision ? 'Only the person can answer or decline. Expired requests close without an answer.' +
        (routed && Number(ttl.value) > 604800 ? ' If no session receives it within 7 days, the request expires early.' : '')
      : routed ? 'Comms picks one session using the message and current work. If there’s no clear match, the message waits privately for up to 7 days.'
      : target?.status === 'offline' ? 'This session is offline. The hub will hold your message.'
      : !reply && kind.value === 'note' ? 'Notes wait for the next inbox check.'
      : 'A direct ' + (reply ? 'reply' : kind.value) + ' may wake an idle agent.';
  }
  to.onchange = kind.onchange = ttl.onchange = explain;
  const content: HTMLElement[] = reply ? [
    el('p', 'description', 'Replying to ' + reply.from.name),
    el('blockquote', '', reply.body),
  ] : [...(targets.length ? [field('To', dropdown(to))] : []), who, field('Message type', dropdown(kind)), deadline, taskFields];
  content.push(field('Message', body), notice);
  let key = randomKey();
  const form = panel(reply ? 'Reply' : options.startTask ? 'New task' : 'New message', content, {
    subtitle: options.subtitle,
    submit: { label: reply ? 'Send reply' : 'Send message', save: async () => {
      const text = body.value.trim();
      if (!text) throw new Error('Write a message before sending.');
      if (!reply && kind.value === 'request') {
        return options.task({ ...(to.value === 'person' ? { person: person.value } : { session: to.value }),
          kind: work.value as TaskKind, title: title.value.trim(), body: text, requestId: key });
      }
      const timing = !reply && kind.value === 'decision' ? { decisionTtlSeconds: Number(ttl.value) } : {};
      if (!reply && to.value === 'person') {
        if (!person.value.trim()) throw new Error('Enter a name or @handle.');
        return options.tell({ person: person.value, body: text, kind: kind.value as TellKind, requestId: key, ...timing });
      }
      if (!direct) throw new Error('Choose a person.');
      return direct.send({
        body: text, idempotencyKey: key, kind: reply ? 'reply' : kind.value as TellKind, ...timing,
        to: reply ? undefined : to.value, replyTo: reply?.id,
      });
    } },
  });
  form.oninput = () => { key = randomKey(); };
  explain();
  (session || reply ? body : person).focus();
}
