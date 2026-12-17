import { ArrowRight } from 'lucide';
import type { Action, ResponseData } from '../src/cli/desktop-protocol.ts';
import type { DecisionItem } from '../src/decisions.ts';
import { dismiss, errorText, panel } from './dialog.ts';
import { button, el, field, relative, toast } from './elements.ts';

type Act = (action: Extract<Action, { type: 'decisions' | 'answerDecision' | 'enableTasks' }>) => Promise<ResponseData>;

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
      el('div', 'route-line', el('strong', '', item.message.from.name), relative(item.message.createdAt)),
      el('blockquote', '', item.message.body),
      button('Answer', () => answer(item, act), 'secondary', ArrowRight))));
    if (!items.length) area.append(el('p', 'description', 'No decisions waiting for you.'));
  } catch (error) {
    area.replaceChildren(el('p', 'error', errorText(error)), button('Try again', () => void decisions(act), 'secondary'));
  }
}

function answer({ message, proof }: DecisionItem, act: Act) {
  const reply = el('textarea');
  reply.rows = 4;
  reply.maxLength = 16000;
  reply.autocomplete = 'off';
  reply.required = true;
  const recipient = '@' + message.from.user;
  const edit = () => panel('Decision for ' + recipient, [
    el('p', 'description', 'From ' + message.from.name), el('blockquote', '', message.body),
    field('Your answer', reply, 'Only your words will be sent. This does not authorize any work.'),
  ], { submit: { label: 'Review answer', save: async () => {
    const body = reply.value;
    if (!body.trim()) throw new Error('Enter your decision first.');
    panel('Send your decision to ' + recipient + '?', [
      el('p', 'description', message.from.name + ' asked'), el('blockquote', '', message.body),
      el('strong', '', 'Your answer'), el('blockquote', '', body),
      button('Edit answer', edit, 'quiet'),
    ], { submit: { label: 'Send to ' + recipient, save: async () => {
      const response = await act({ type: 'answerDecision', id: message.id, proof, body });
      if (!('changed' in response)) throw new Error('Check the thread before trying again.');
      dismiss();
      toast('Decision sent to ' + recipient);
    } } });
  } } });
  edit();
}
