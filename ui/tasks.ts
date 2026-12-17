import { ArrowRight, Clock3, Download, FileCheck, Inbox, LockKeyhole, RefreshCw, ShieldCheck, X } from 'lucide';
import type { OwnerTask, Task, TaskKind } from '../src/protocol.ts';
import type { TaskAction, TaskBoard, TaskGrant } from '../src/tasks/controls.ts';
import { containsCredential, credentialName } from '../src/tasks/credentials.ts';
import { dialog, dismiss, errorText, panel } from './dialog.ts';
import { agentName, avatar, button, copyButton, dropdown, el, field, icon, input, relative, select, stamp, toast } from './elements.ts';

const kinds: Record<TaskKind, string> = { patch: 'Patch', review: 'Review', tests: 'Tests' };
const label: Record<Task['status'], string> = {
  proposed: 'Awaiting approval', approved: 'Approved', running: 'Drafting', ready: 'Awaiting release',
  released: 'Shared', declined: 'Declined', cancelled: 'Cancelled', failed: 'Failed', expired: 'Expired',
};
type Change = (action: Exclude<TaskAction, { type: 'propose' | 'tasks' }>) => Promise<void>;
const expected = (t: Task) => ({ id: t.id, expectedRevision: t.revision });
const open = (t: Task) => ['proposed', 'approved', 'running', 'ready', 'failed'].includes(t.status);
const postponed = (t: OwnerTask) => !!t.laterUntil && Date.parse(t.laterUntil) > Date.now();

function resultView(task: Task) {
  const result = task.result!;
  const body = el('div', 'task-result', el('strong', '', result.summary));
  for (const [key, label] of [['body', 'Draft'], ['patch', 'Proposed diff']] as const) {
    const text = result[key];
    if (!text) continue;
    const controls = el('div', 'route-line', el('small', '', label), copyButton(text, 'Copy draft'));
    if (key === 'patch') controls.append(button('Save patch', () => {
      const link = el('a');
      const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
      link.href = url;
      link.download = 'comms-draft.patch';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    }, 'secondary', Download));
    body.append(controls, el('pre', '', text));
  }
  return body;
}

function row(task: Task, incoming: boolean) {
  const who = incoming ? task.from.name : task.to.session?.name ?? '@' + task.to.user;
  return el('article', 'task-row',
    el('div', 'route-line', avatar(incoming ? task.from.user : task.to.user), el('strong', '', who),
      el('span', 'kind', kinds[task.kind]), el('span', 'kind ' + task.status, label[task.status]),
      el('small', '', relative(task.updatedAt))),
    el('h3', '', task.title),
    task.body && el('blockquote', '', task.body),
    el('small', '', task.reason, ' · ', task.id, task.edited && ' · Edited by recipient'));
}

export function sentTasks(items: Task[], cancel: (task: Task) => void) {
  const section = el('div', 'task-list');
  if (!items.length) section.append(el('p', 'description', 'Tasks you propose will appear here.'));
  for (const task of items) {
    const item = row(task, false);
    if (task.result) item.append(resultView(task), el('small', '', 'Review this suggestion before using it. No code was applied or tested by Comms.'));
    if (open(task)) item.append(el('div', 'route-actions', button('Cancel task', () => cancel(task), 'danger-text')));
    section.append(item);
  }
  return section;
}

function review(task: OwnerTask, board: TaskBoard, save: Change, sample: boolean) {
  const initial = task.status === 'proposed';
  const options = board.sessions.filter(s => initial || task.to.session?.id === s.id);
  const suggested = task.to.session?.id;
  const choices: [string, string][] = options.map(s => [s.id, [s.name, agentName(s.agent), s.branch].filter(Boolean).join(' · ')]);
  const target = select('Receiving session', [['', 'Choose a session'], ...choices], suggested);
  target.required = true;
  const notes = el('textarea');
  notes.value = task.instructions ?? task.body ?? '';
  notes.maxLength = 16000;
  notes.rows = 4;
  notes.required = true;
  notes.readOnly = !initial;
  const engine = select('Draft with', [['claude', 'Claude Code'], ['codex', 'Codex']],
    options.find(s => s.id === suggested)?.agent === 'codex' ? 'codex' : 'claude');
  target.onchange = () => { engine.value = options.find(s => s.id === target.value)?.agent === 'codex' ? 'codex' : 'claude'; };
  const picker = el('input');
  picker.type = 'file';
  picker.multiple = true;
  picker.required = !sample;
  const manifest = el('small', 'task-files');
  manifest.setAttribute('aria-live', 'polite');
  picker.onchange = () => {
    const list = Array.from(picker.files ?? []);
    manifest.textContent = list.length > 1 ? list.map(f => f.name).join(', ') + ' · ' +
      list.reduce((n, f) => n + f.size, 0).toLocaleString() + ' bytes' : '';
  };
  const remember = el('input');
  remember.type = 'checkbox';
  const automatic = initial && task.kind !== 'patch';
  const fields = [
    el('p', 'description', 'From ' + task.from.name + ' · ' + kinds[task.kind] + ' · ' + task.route.reason),
    el('div', 'task-settings', field('Receiving session', dropdown(target)), field('Draft with', dropdown(engine))),
    ...(!options.length ? [el('p', 'notice', 'Connect an eligible coding session on this hub first.')] : []),
    field('Instructions for the draft', notes, initial ? 'You can edit these before approving.' : 'This run uses the instructions you approved.'),
    ...(task.suggestedFiles.length ? [el('small', '', 'Suggested by the sender · ' + task.suggestedFiles.join(', '))] : []),
    sample ? el('p', 'notice', 'Preview uses a sample file. No files are read and no agent runs.') :
      field('Choose source files', el('div', 'task-picker', picker, manifest), 'Up to 8 text files, 48 KB total. Check for secrets before sending these snapshots and the instructions to the model.'),
    el('small', '', sample ? 'The requester only sees the draft after you release it.' :
      'Drafting uses your model account in a fresh process. The hub stores the draft, which can include code. The requester sees it only after you release it. Comms won’t run tests or apply changes.'),
  ];
  if (automatic) fields.push(el('label', 'task-consent', remember, el('span', '',
    'Allow up to 3 more ' + (task.kind === 'tests' ? 'test drafts' : 'reviews') + ' from @' + task.from.user +
    ' for this session in the next hour, using these same snapshots and model. Each result still needs your review.')));
  panel(task.title, fields, { submit: { label: initial ? 'Approve and draft' : 'Run draft', save: async () => {
    const s = options.find(v => v.id === target.value);
    if (!s) throw new Error('Choose an online session.');
    const selected = Array.from(picker.files ?? []);
    if (selected.some(file => credentialName(file.name))) throw new Error('Choose source files without credentials.');
    if (selected.length > 8 || selected.reduce((n, f) => n + f.size, 0) > 48000) throw new Error('Choose up to 8 files, 48 KB total.');
    if (selected.some(file => !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,119}$/.test(file.name)) ||
        new Set(selected.map(f => f.name.toLowerCase())).size !== selected.length) throw new Error('Choose unique, simple filenames without spaces or hidden files.');
    const files = sample ? [{ name: 'orders.ts', text: 'export const retries = 2;' }] :
      await Promise.all(selected.map(async f => ({ name: f.name, text: new TextDecoder('utf-8', { fatal: true }).decode(await f.arrayBuffer()) })));
    if (files.some(file => containsCredential(file.text))) throw new Error('Remove credentials before sharing these files.');
    await save({ type: 'runTask', ...expected(task), session: s.id, engine: engine.value as 'claude' | 'codex',
      files, instructions: notes.value, remember: automatic && remember.checked, proof: board.proofs[task.id]!, binding: s.binding });
  } } });
}

interface TaskViewOptions {
  load: () => Promise<TaskBoard>;
  localGrants: () => Promise<TaskGrant[]>;
  change: Change;
  sample: boolean;
  sent: boolean;
  count: (n: number) => void;
}

export function taskView({ load, localGrants, change, sample, sent, count }: TaskViewOptions) {
  const view = el('div', 'task-view', el('p', 'description', 'Loading tasks…'));
  let section = sent ? 'Sent' : 'Incoming';
  let busy = false;
  let loading = false;
  let generation = 0;
  let previous = '';
  const error = el('p', 'error');
  error.setAttribute('role', 'alert');
  async function refresh(force = false) {
    if (loading && !force) return;
    loading = true;
    const ticket = ++generation;
    try {
      const board = await load();
      if (!view.isConnected || generation !== ticket) return;
      const active = board.incoming.filter(t => !postponed(t) && ['proposed', 'ready'].includes(t.status));
      if (board.enabled) count(active.length);
      const contents = JSON.stringify([board, active.map(t => t.id)]);
      if (force || contents !== previous) render(board);
      previous = contents;
    } catch (e) {
      if (!view.isConnected || generation !== ticket) return;
      const grants = await localGrants().catch(() => []);
      if (view.isConnected && generation === ticket) {
        previous = '';
        view.replaceChildren(el('p', 'notice', errorText(e)), button('Retry', () => void refresh(true)), error);
        if (grants.length) {
          view.append(el('h3', '', 'Permissions on this device'));
          permissions(grants);
        }
      }
    } finally { if (generation === ticket) loading = false; }
  }
  const save: Change = async action => {
    if (busy || !view.isConnected) throw new Error('Refresh Tasks before continuing.');
    busy = true;
    generation++;
    loading = false;
    error.textContent = '';
    view.inert = true;
    const submitted = dialog.querySelector('form[aria-busy="true"]');
    try {
      await change(action);
      if (!view.isConnected) return;
      if (submitted?.isConnected) dismiss();
      if (action.type === 'runTask') toast(sample ? 'Sample draft ready for review' : 'Draft started');
      if (action.type === 'releaseTask') toast('Draft shared with the requester');
      await refresh(true);
    } finally { busy = false; view.inert = false; }
  };
  function direct(action: Parameters<Change>[0]) {
    void save(action).catch(async e => { error.textContent = errorText(e); await refresh(true); });
  }
  function permissions(grants: TaskGrant[]) {
    view.append(el('p', 'description', 'Allow a teammate up to three more drafts when approving a review or test request. Access applies to the exact snapshots and ends after one hour, when the manager stops, or when you revoke it.'));
    if (!grants.length) view.append(el('p', 'task-row', 'No standing permissions on this device.'));
    for (const grant of grants) view.append(el('article', 'task-row',
      el('h3', 'inline', icon(ShieldCheck), '@' + grant.sender + ' · ' + kinds[grant.kind]),
      el('p', '', grant.name + ' · ' + agentName(grant.engine) + ' · ' + grant.files.join(', ')),
      el('div', 'route-actions', el('small', '', grant.remaining + ' left · Ends ' + stamp(grant.expires)),
        button('Revoke', () => direct({ type: 'revokeTaskGrant', grant: grant.id }), 'danger-text'))));
  }
  function render(board: TaskBoard) {
    const tabs = el('div', 'task-tabs');
    for (const name of ['Incoming', 'Sent', 'Permissions']) {
      const tab = button(name, () => { section = name; render(board); }, 'quiet');
      tab.setAttribute('aria-pressed', String(name === section));
      tabs.append(tab);
    }
    tabs.append(button('Refresh', () => void refresh(true), 'quiet', RefreshCw));
    view.replaceChildren(tabs, error);
    if (section === 'Sent') {
      view.append(sentTasks(board.sent, task => panel('Cancel task?', [el('p', '', task.title)], {
        submit: { label: 'Cancel task', destructive: true, save: () => save({ type: 'cancelTask', ...expected(task) }) },
      })));
      return;
    }
    if (!board.enabled) {
      if (board.keyReplaced) view.append(el('p', 'notice', 'This device’s approval key was cleared or replaced. Check with your hub administrator if you weren’t expecting this.'));
      view.append(el('div', 'task-row', el('h3', 'inline', icon(LockKeyhole), 'Review tasks on this device'),
        el('p', 'description', 'Use one trusted computer for approvals. Its key stays separate from the login your agents use. If another device already has the key, use it there.'),
        el('div', 'route-actions', button('Enable approvals', () => direct({ type: 'enableTasks' }), 'primary', ShieldCheck))));
      return;
    }
    if (section === 'Permissions') {
      permissions(board.grants);
      return;
    }
    const waiting = board.incoming.filter(t => open(t) && !postponed(t));
    if (!waiting.length) view.append(el('div', 'task-row', el('h3', 'inline', icon(Inbox), 'No tasks waiting'),
      el('p', 'description', 'Requests for your agents arrive here. You choose the session and files before a draft starts.')));
    for (const task of waiting) view.append(incoming(task, board));
    const past = board.incoming.filter(t => !waiting.includes(t));
    if (past.length) {
      const details = el('details', 'task-history', el('summary', '', 'Later and history · ' + past.length));
      for (const t of past) details.append(incoming(t, board));
      view.append(details);
    }
  }
  function incoming(task: OwnerTask, board: TaskBoard) {
    const article = row(task, true);
    const actions = el('div', 'route-actions');
    const ref = expected(task);
    if (task.instructions) article.append(el('small', '', 'Approved instructions'), el('blockquote', '', task.instructions));
    if (task.approvedBy === 'standing') article.append(el('small', '', 'Used a standing permission'));
    if (postponed(task)) article.append(el('small', '', 'Returns ' + stamp(task.laterUntil!)));
    if (task.to.session) article.append(el('small', '', 'For ' + task.to.session.name));
    if (task.status === 'ready' && task.resultHash && task.result) {
      actions.append(button('Review draft', () => panel('Share with ' + task.from.name + '?', [
        resultView(task), el('p', 'notice', 'This exact draft will be shared. Check it for mistakes and sensitive information.'),
      ], { wide: true, submit: { label: 'Release draft', save: () => save({ type: 'releaseTask', ...ref, resultHash: task.resultHash! }) } }), 'primary', FileCheck));
    } else if (task.result) article.append(resultView(task));
    else if (['proposed', 'approved', 'failed'].includes(task.status)) {
      if (task.status === 'failed') article.append(el('small', '', 'Check the selected CLI is installed and signed in. Try smaller inputs if a draft could not be validated.'));
      if (task.status !== 'failed' || task.retries < 3) actions.append(button(task.status === 'proposed' ? 'Review task' : 'Retry',
        () => review(task, board, save, sample), 'primary', ArrowRight));
    }
    if (['proposed', 'ready'].includes(task.status) && !postponed(task)) actions.append(button('Later', () =>
      direct({ type: 'laterTask', ...ref }), 'secondary', Clock3));
    if (open(task)) actions.append(button(task.status === 'ready' ? 'Discard' : 'Decline', () => {
      const reason = input('Optional note to the requester', '', 500);
      panel('Decline task?', [el('p', '', task.title), field('Reason', reason)], {
        submit: { label: 'Decline task', destructive: true, save: () => save({ type: 'declineTask', ...ref, reason: reason.value || undefined }) },
      });
    }, 'danger-text', X));
    article.append(actions);
    return article;
  }
  void refresh();
  const timer = setInterval(() => {
    if (!view.isConnected) return clearInterval(timer);
    if (!document.hidden && !busy && !dialog.open) void refresh();
  }, 5000);
  return view;
}
