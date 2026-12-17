import { type ClientConfig } from '../config.ts';
import { Decisions } from '../decisions.ts';
import { DECISION_DECLINE_TEXT } from '../protocol.ts';
import { enableTasks } from '../tasks/owner.ts';
import { confirm, interactive, label, numbered, quote, type Prompt } from './approval.ts';
import { UsageError } from './client.ts';

/** Only the person types an answer. Never accept answer text, yes flags or pipes. */
export async function decideOne(io: Prompt, login: ClientConfig, guard: () => Promise<void>, id?: string) {
  const desk = new Decisions(login, guard);
  io.say('Decisions on ' + label(login.url));
  let list = await desk.list(id);
  if (!list.enabled) {
    if (list.keyReplaced) io.say('Your approval key was replaced. Verify the change with your hub administrator first.');
    io.say('Enable personal decisions and task approvals on this computer? Only your OS account should have access to the approval key.');
    if (!await confirm(io, 'ENABLE')) return;
    await guard();
    await enableTasks(login);
    list = await desk.list(id);
    if (!list.enabled) throw new Error('Could not enable approvals.');
  }
  const { items } = list;
  if (!items.length) { io.say('No decisions waiting for you.'); return; }
  if (!id) items.forEach(({ message: m }, index) => io.say(
    (index + 1) + '. @' + m.from.user + ' · ' + m.id + (m.decisionExpiresAt ? ' · expires ' + label(m.decisionExpiresAt) : '') +
    '\n' + quote(m.body.replace(/\s+/g, ' ').slice(0, 100))));
  const choice = id ? items[0] : numbered(items, await io.ask('Decision number (Enter to exit) '));
  if (!choice) return;
  const { message, proof } = choice;
  io.say('Decision requested by ' + label(message.from.name) + ' · ' + message.id);
  if (message.decisionExpiresAt) io.say('Expires ' + label(message.decisionExpiresAt));
  io.say(quote(message.body));
  const canDecline = message.decisionStatus === 'pending';
  const answer = await io.ask('Your answer (' + (canDecline ? '/decline to decline, ' : '') + 'Enter to leave pending) ');
  if (!answer.trim()) return;
  if (answer.trim() === '/decline') {
    if (!canDecline) throw new Error('Update the hub to decline a decision.');
    io.say('Close this request? @' + message.from.user + ' will receive only “' + DECISION_DECLINE_TEXT + '”');
    if (!await confirm(io, 'DECLINE')) return;
    await desk.decline(message.id, proof);
    io.say('Declined the request from @' + message.from.user + '.');
    return;
  }
  io.say('Send only these words to @' + message.from.user + '? This does not approve work.');
  io.say(quote(answer));
  if (!await confirm(io, 'SEND')) return;
  await desk.answer(message.id, proof, answer);
  io.say('Decision sent to @' + message.from.user + '.');
}

export function decide(args: string[]) {
  if (args.length > 1 || (args.length && !/^m_[\w-]{1,118}$/.test(args[0]!))) throw new UsageError('Usage: comms decide [<message-id>]');
  return interactive('decide', (io, login, guard) => decideOne(io, login, guard, args[0]));
}
