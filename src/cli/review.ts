/** Human-only, one decision at a time. No CLI flags or MCP inputs supply consent. */
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { confirm, interactive, label, numbered, quote, type Prompt } from './approval.ts';
import { ApproveTaskRequestSchema, type OwnerTask } from '../protocol.ts';
import type { TaskBoard } from '../tasks/controls.ts';
import { TaskManager } from '../tasks/manager.ts';
import { selectSnapshots } from '../tasks/selection.ts';
import { UsageError } from './client.ts';

async function draft(manager: TaskManager, io: Prompt, root: string, board: TaskBoard, task: OwnerTask) {
  const sessions = board.sessions.filter(s => task.status === 'proposed' || task.to.session?.id === s.id);
  if (!sessions.length) throw new Error('Open your coding session and try again.');
  sessions.forEach((s, i) => io.say((i + 1) + '. ' + label([s.name, s.agent, s.repo, s.branch].filter(Boolean).join(' · '))));
  const session = numbered(sessions, await io.ask('Your session number (Enter to cancel) '));
  if (!session) return false;
  const edited = task.status === 'proposed' ? await io.ask('Replace the instructions, or press Enter to keep them. ') : '';
  const instructions = edited.trim() || task.instructions || task.body;
  if (!instructions || !ApproveTaskRequestSchema.shape.instructions.safeParse(instructions).success) {
    throw new Error('Use visible, nonempty instructions within the task limit.');
  }
  const engine = await io.ask('Use claude or codex for this draft? ');
  if (engine !== 'claude' && engine !== 'codex') return false;
  io.say('Choose files under ' + label(root) + '. Check for secrets first. Only the selected text and instructions go to the model.');
  const paths = (await io.ask('Type 1–8 relative file paths separated by spaces (Enter to cancel) ')).trim();
  if (!paths) return false;
  const selected = paths.split(/\s+/);
  const files = selectSnapshots(root, selected);
  io.say('One ' + task.kind + ' draft with ' + engine + ' for ' + label(session.name) + '. Model usage may cost money.');
  io.say(quote(instructions));
  io.say('Selected text from ' + files.map((f, i) => selected[i] + ' (' + Buffer.byteLength(f.text) + ' bytes)').join(', '));
  io.say('The hub operator can read a draft that quotes your code. The requester only sees it after you share. No project commands run or changes are applied.');
  if (!await confirm(io, 'RUN')) return false;
  await manager.act({ type: 'runTask', id: task.id, expectedRevision: task.revision, proof: board.proofs[task.id]!,
    session: session.id, binding: session.binding, instructions, engine, files, remember: false });
  io.say('Preparing the draft…');
  await manager.waitForDraft();
  return true;
}

export async function reviewOne(manager: TaskManager, io: Prompt, root: string, id?: string): Promise<void> {
  let board = await manager.board();
  if (!board.enabled) {
    if (board.keyReplaced) io.say('Your task approval key was replaced. Verify the change with your hub administrator first.');
    io.say('Enable approvals on this device? The approval key is private to your OS account. Processes with the same file access can read it.');
    if (!await confirm(io, 'ENABLE')) return;
    await manager.act({ type: 'enableTasks' });
    board = await manager.board();
    if (!board.enabled) throw new Error('Could not enable approvals.');
  }
  const pending = board.incoming.filter(t => ['proposed', 'approved', 'failed', 'ready', 'running'].includes(t.status) &&
    (id ? t.id === id : !t.laterUntil || Date.parse(t.laterUntil) <= Date.now()));
  if (!pending.length) {
    io.say(id ? 'That task is no longer available to review.' : 'Nothing waiting for review.');
    return;
  }
  if (!id) pending.forEach((t, i) => io.say((i + 1) + '. ' + t.status + ' · @' + t.from.user + ' · ' + label(t.title) + ' · ' + label(t.id)));
  const selected = id ? pending[0] : numbered(pending, await io.ask('Task number (Enter to exit) '));
  if (!selected) return;
  let task: OwnerTask = selected;
  if (!/^k_[\w-]{1,118}$/.test(task.id)) throw new Error('Invalid task id.');
  const recipient = task.from;
  io.say('Untrusted ' + task.kind + ' request from @' + recipient.user + ' (' + label(recipient.name) + ')');
  io.say(quote(task.title + '\n' + (task.instructions ?? task.body ?? '')));
  if (task.suggestedFiles.length) io.say('Suggested only. No files selected.\n' + quote(task.suggestedFiles.join('\n')));
  for (;;) {
    const ref = { id: task.id, expectedRevision: task.revision };
    const ready = task.status === 'ready';
    const canDraft = ['proposed', 'approved', 'failed'].includes(task.status);
    const canDelay = (ready || task.status === 'proposed') && Date.parse(task.expiresAt) > Date.now() + 3605_000;
    io.say('Task ' + task.status + ' · expires ' + label(task.expiresAt));
    if (task.status === 'running') io.say('A draft is in progress. An interrupted run can take up to 30 minutes to become retryable.');
    if (ready) {
      const r = task.result;
      if (!r || createHash('sha256').update(JSON.stringify([r.kind, r.summary, r.body ?? null, r.patch ?? null])).digest('hex') !== task.resultHash) {
        throw new Error('The draft does not match its release hash. Reload before sharing.');
      }
      io.say('Private draft. Review every line before sharing with @' + recipient.user + '.');
      for (const text of [r.summary, r.body, r.patch]) if (text) io.say(quote(text));
    }
    const options = [canDraft && 'draft', ready && 'share', canDelay && 'later', 'decline'].filter(Boolean);
    const choice = await io.ask('Choose ' + options.join(' / ') + ' or press Enter to exit. ');
    if (choice === 'draft' && canDraft) {
      if (!await draft(manager, io, root, board, task)) return;
      board = await manager.board();
      const finished = board.incoming.find(t => t.id === ref.id);
      if (!finished || finished.status !== 'ready' || finished.from.id !== recipient.id || finished.from.user !== recipient.user) {
        io.say('No draft ready to share. Check the task again with comms review.');
        return;
      }
      task = finished;
      continue;
    }
    if (choice === 'share' && ready && task.resultHash) {
      io.say('Share the complete draft with @' + recipient.user + ' (' + label(recipient.name) + ')?');
      if (!await confirm(io, 'SHARE')) return;
      await manager.act({ type: 'releaseTask', ...ref, resultHash: task.resultHash });
      io.say('Shared with @' + recipient.user + '.');
    } else if (choice === 'later' && canDelay) {
      await manager.act({ type: 'laterTask', ...ref });
      io.say('Set aside for one hour.');
    } else if (choice === 'decline') {
      io.say('Declining ends this task and discards any draft.');
      if (!await confirm(io, 'DECLINE')) return;
      await manager.act({ type: 'declineTask', ...ref });
      io.say('Declined.');
    }
    return;
  }
}

export async function review(args: string[]): Promise<number> {
  if (args.length > 1 || (args.length && !/^k_[\w-]{1,118}$/.test(args[0]!))) throw new UsageError('Usage: comms review [<task-id>]');
  return interactive('review', async (io, login, guard, signal) => {
    const manager = new TaskManager(login, guard);
    signal.addEventListener('abort', () => manager.close(), { once: true });
    io.say('Reviewing tasks on ' + label(login.url));
    await reviewOne(manager, io, realpathSync.native(process.cwd()), args[0]);
  });
}
