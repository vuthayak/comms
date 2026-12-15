import type { Message, Session, Tell, TellKind, TellRequest } from '../src/protocol.ts';
import { panel } from './dialog.ts';
import { dropdown, el, field, input, select } from './elements.ts';

export function randomKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
}

export function deliveryNotice(tell: Tell) {
  if (tell.status === 'delivered') return 'Delivered to ' + tell.to?.name;
  if (tell.status === 'queued') return 'Waiting for a session · @' + tell.person;
  return 'Message ' + tell.status;
}

interface ComposeOptions {
  subtitle: string;
  tell: (request: Omit<TellRequest, 'from'>) => Promise<void>;
  direct?: {
    targets: Session[];
    session?: Session;
    reply?: Message;
    send: (request: { body: string; idempotencyKey: string; kind: TellKind | 'reply'; to?: string; replyTo?: string }) => Promise<void>;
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
  const kind = select('Message type', [['note', 'Note'], ['question', 'Question'], ['request', 'Request']]);
  const body = el('textarea');
  body.required = true;
  body.maxLength = 16000;
  body.rows = 5;
  body.placeholder = 'Write a message…';
  const notice = el('small');
  function explain() {
    const routed = !reply && to.value === 'person';
    who.hidden = !routed;
    person.required = routed;
    const target = targets.find(s => s.id === (reply ? reply.from.id : to.value));
    notice.textContent = routed ? 'Comms picks one session using the message and current work. If there’s no clear match, the message waits privately for up to 7 days.'
      : target?.status === 'offline' ? 'This session is offline. The hub will hold your message.'
      : !reply && kind.value === 'note' ? 'Notes wait for the next inbox check.'
      : 'A direct ' + (reply ? 'reply' : kind.value) + ' may wake an idle agent.';
  }
  explain();
  to.onchange = kind.onchange = explain;
  const content: HTMLElement[] = reply ? [
    el('p', 'description', 'Replying to ' + reply.from.name),
    el('blockquote', '', reply.body),
  ] : [...(targets.length ? [field('To', dropdown(to))] : []), who, field('Message type', dropdown(kind))];
  content.push(field('Message', body), notice);
  let key = randomKey();
  const form = panel(reply ? 'Reply' : 'New message', content, {
    subtitle: options.subtitle,
    submit: { label: reply ? 'Send reply' : 'Send message', save: async () => {
      const text = body.value.trim();
      if (!text) throw new Error('Write a message before sending.');
      if (!reply && to.value === 'person') {
        if (!person.value.trim()) throw new Error('Enter a name or @handle.');
        return options.tell({ person: person.value, body: text, kind: kind.value as TellKind, requestId: key });
      }
      if (!direct) throw new Error('Choose a person.');
      return direct.send({
        body: text, idempotencyKey: key, kind: reply ? 'reply' : kind.value as TellKind,
        to: reply ? undefined : to.value, replyTo: reply?.id,
      });
    } },
  });
  form.oninput = () => { key = randomKey(); };
  (session || reply ? body : person).focus();
}
