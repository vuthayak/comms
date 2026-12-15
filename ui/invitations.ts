import { Link2, History, ShieldCheck } from 'lucide';
import type { CreateInviteRequest, CreateInviteResponse, Invite } from '../src/protocol.ts';
import { button, copyButton, dropdown, el, field, icon, input, select, stamp } from './elements.ts';
import { dismiss, panel } from './dialog.ts';

export function handleInput(value = '') {
  const user = input('e.g. alex', value, 32);
  user.pattern = '[a-z0-9][a-z0-9._\\-]{0,31}';
  user.autocapitalize = 'off';
  user.spellcheck = false;
  user.title = 'Use lowercase letters, digits, hyphens, underscores or dots. Start with a letter or digit.';
  return user;
}

export function showInvite(result: CreateInviteResponse, preview = false) {
  const choices = [...new Set([result.link, ...result.links])];
  const line = el('div', 'copy-line');
  const update = (link: string) => {
    const value = input('', link, 2048);
    value.ariaLabel = 'Invitation link';
    value.readOnly = true;
    value.onclick = () => value.select();
    line.replaceChildren(value, copyButton(link, 'Copy invitation link'));
  };
  const steps: HTMLElement[] = [el('p', '', preview ? 'Sample link for this preview only.' :
    'Send this privately. It can be used once and the full link will only be shown here.')];
  if (result.localOnly) steps.push(el('p', 'notice', 'This link works on this computer only. For a teammate, start the hub with network access first.'));
  if (!result.localOnly && choices.some(url => url.startsWith('http:'))) {
    steps.push(el('p', 'notice', 'On plain HTTP, others on the network could read the invite and the new token. Use a trusted private network, VPN or HTTPS.'));
  }
  if (choices.length > 1) {
    const address = select('Hub address', choices.map(url => [url, url.split('#')[0]!]));
    address.onchange = () => update(address.value);
    steps.push(field('Choose a reachable address', dropdown(address)));
  }
  update(result.link);
  panel('Invitation ready', [...steps, line, el('small', 'inline', icon(ShieldCheck), 'Expires ' + stamp(result.invite.expiresAt))], { secret: true });
}

export function newInvite(issue: (request: CreateInviteRequest) => Promise<CreateInviteResponse | undefined>, preview = false) {
  const name = handleInput();
  const ttl = select('Expires after', [['1800', '30 minutes'], ['86400', '24 hours'], ['604800', '7 days']], '86400');
  panel('Invite a teammate', [
    el('p', 'description', 'Create a one-time link to join as a member. Anyone with the link can claim it before it expires.'),
    field('Handle (optional)', name, 'Leave blank to let your teammate pick a handle.'),
    field('Expires after', dropdown(ttl)),
  ], { submit: { label: 'Create link', save: async () => {
    const result = await issue({ name: name.value || undefined, expiresInSeconds: Number(ttl.value) });
    if (result) showInvite(result, preview);
  } } });
}

export function invitationRows(invites: Invite[], revoke: (id: string) => Promise<void>, done: () => void) {
  const rows = el('div', 'invitation-rows');
  if (!invites.length) rows.append(el('p', 'description', 'No invitations yet. Create a link to invite someone.'));
  for (const entry of invites) {
    const pending = entry.status === 'pending';
    const label = entry.usedBy || entry.name;
    const row = el('div', 'invite-row', icon(pending ? Link2 : History),
      el('span', 'stack', el('strong', '', label ? '@' + label : 'Open invitation'),
        el('small', '', pending ? 'Expires ' + stamp(entry.expiresAt) : entry.status + ' · Created ' + stamp(entry.createdAt))));
    if (pending) row.append(button('Revoke', () => panel('Revoke invitation?', [
      el('p', '', 'This link will stop working immediately. You can create another link later.'),
    ], { submit: { label: 'Revoke', destructive: true, save: async () => {
      await revoke(entry.id);
      dismiss();
      done();
    } } }), 'danger-text'));
    rows.append(row);
  }
  return rows;
}
