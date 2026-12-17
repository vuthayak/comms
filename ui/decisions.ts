import { ArrowRight } from 'lucide';
import type { Action, ResponseData } from '../src/cli/desktop-protocol.ts';
import type { DecisionItem } from '../src/decisions.ts';
import { dismiss, errorText, panel } from './dialog.ts';
import { button, el, field, relative, stamp, toast } from './elements.ts';

type Resolution = Extract<Action, { type: 'answerDecision' | 'declineDecision' }>;
type Act = (action: Resolution | Extract<Action, { type: 'decisions' | 'enableTasks' }>) => Promise<ResponseData>;

function deadline({ message }: DecisionItem) {
  return el('small', '', message.decisionExpiresAt ? 'Expires ' + stamp(message.decisionExpiresAt) : 'No deadline');
}

/** Fetch the private list on demand. Dismissing any step sends nothing. */
export async function decisions(act: Act) {
  const area = el('div', 'decision-list', el('p', 'description', 'Loading decisions…'));
  const form = panel('Decisions', [area], { subtitle: 'Choices waiting for your personal reply. You can also run comms decide in your terminal.' });
  try {
    const data = await act({ type: 'decisions' });
    if (!form.isConnected) return;
    if (!('decisions' in data)) throw new Error('Update the hub to review decisions.');
    const { enabled, keyReplaced, items } = data.decisions;
    if (!enabled) {
      const enable = button('Enable approvals', () => {
        panel('Enable approvals on this computer?', [
          el('p', '', 'This saves a private key for your decisions and task approvals. Other programs running under your OS account may be able to read it.'),
        ], { submit: { label: 'Enable on this computer', save: async () => {
          await act({ type: 'enableTasks' });
          await decisions(act);
        } } });
      }, 'primary');
      area.replaceChildren(el('p', 'notice', keyReplaced
        ? 'Your approval key was replaced. Verify this change with your hub administrator before continuing.'
        : 'Enable personal approvals on this computer to review decisions.'), enable);
      return;
    }
    area.replaceChildren(...items.map(item => el('article', 'route-mail',
      el('div', 'route-line', el('strong', '', item.message.from.name), relative(item.message.createdAt), deadline(item)),
      el('blockquote', '', item.message.body),
      el('div', 'route-actions',
        button('Answer', () => answer(item, act), 'secondary', ArrowRight),
        item.message.decisionStatus === 'pending' && button('Decline', () => decline(item, act), 'danger-text')))));
    if (!items.length) area.append(el('p', 'description', 'No decisions waiting for you.'));
  } catch (error) {
    area.replaceChildren(el('p', 'error', errorText(error)), button('Try again', () => void decisions(act), 'secondary'));
  }
}

// Only the hub can settle a decision. Another device can answer or decline,
// or the deadline can pass, while this form is open.
function review(title: string, content: HTMLElement[], label: string, action: Resolution, act: Act, success: string) {
  const refresh = button('Refresh decisions', () => void decisions(act), 'quiet');
  refresh.hidden = true;
  panel(title, [...content, refresh], { submit: { label, destructive: action.type === 'declineDecision', save: async () => {
    try {
      const response = await act(action);
      if (!('changed' in response)) throw new Error('Check the thread before trying again.');
      dismiss();
      toast(success);
    } catch (error) {
      refresh.hidden = false;
      throw error;
    }
  } } });
}

function decline(item: DecisionItem, act: Act) {
  const { message, proof } = item;
  const recipient = '@' + message.from.user;
  review('Decline this decision?', [
    el('p', 'description', message.from.name + ' asked'), el('blockquote', '', message.body), deadline(item),
    el('p', '', recipient + ' will see “Declined. No decision was made.” You can’t answer this request later.'),
  ], 'Decline decision', { type: 'declineDecision', id: message.id, proof }, act, 'Decision declined. ' + recipient + ' was notified.');
}

function answer(item: DecisionItem, act: Act) {
  const { message, proof } = item;
  const reply = el('textarea');
  reply.rows = 4;
  reply.maxLength = 16000;
  reply.autocomplete = 'off';
  reply.required = true;
  const recipient = '@' + message.from.user;
  const edit = () => panel('Decision for ' + recipient, [
    el('p', 'description', 'From ' + message.from.name), el('blockquote', '', message.body), deadline(item),
    field('Your answer', reply, 'Only your words will be sent. This does not authorize any work.'),
  ], { submit: { label: 'Review answer', save: async () => {
    const body = reply.value;
    if (!body.trim()) throw new Error('Enter your decision first.');
    review('Send your decision to ' + recipient + '?', [
      el('p', 'description', message.from.name + ' asked'), el('blockquote', '', message.body), deadline(item),
      el('strong', '', 'Your answer'), el('blockquote', '', body),
      button('Edit answer', edit, 'quiet'),
    ], 'Send to ' + recipient, { type: 'answerDecision', id: message.id, proof, body }, act, 'Decision sent to ' + recipient);
  } } });
  edit();
}
