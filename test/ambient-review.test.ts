import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli/main.ts';
import { reviewOne } from '../src/cli/review.ts';
import { TaskManager } from '../src/tasks/manager.ts';
import { enableTasks } from '../src/tasks/owner.ts';
import { HubClient } from '../src/client.ts';
import type { Generate } from '../src/tasks/runner.ts';
import { agentFixture } from './agent-fixture.ts';

let fx: Awaited<ReturnType<typeof agentFixture>>;
let manager: TaskManager;
let session: string;
let root: string;
const source = 'export const attempts = 3;\n';
const result = { kind: 'review', summary: 'Retry review', body: 'One edge case.\nThe last retry lacks a timeout.' } as const;
const generate = vi.fn<Generate>();

beforeEach(async () => {
  fx = await agentFixture();
  for (const [key, value] of Object.entries(fx.env)) vi.stubEnv(key, value);
  vi.stubEnv('COMMS_CONFIG', undefined);
  root = join(fx.home, 'project');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'retry.ts'), source);
  writeFileSync(join(root, 'other.ts'), 'not selected');
  session = (await fx.client.registerSession({ key: 'api', label: 'api', agent: 'codex', branch: 'main' })).id;
  generate.mockReset().mockResolvedValue(result);
  manager = new TaskManager({ url: fx.hub.url, token: fx.env.COMMS_TOKEN }, async () => {}, generate);
});

afterEach(async () => {
  manager?.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fx?.close();
});

const enable = () => manager.act({ type: 'enableTasks' });
const propose = async () => (await fx.other.createTask({
  from: fx.peer.id, session, kind: 'review', title: 'Check retries', body: 'Check the retry loop.',
  suggestedFiles: ['other.ts'], requestId: randomUUID(),
})).task;

type Answer = string | ((prompt: string, shown: string) => string | Promise<string>);
function terminal(...answers: Answer[]) {
  const output: string[] = [];
  return {
    say(text: string) { output.push(text); },
    async ask(prompt: string) {
      const answer = answers.shift();
      if (answer === undefined) throw new Error('Unexpected prompt: ' + prompt);
      output.push(prompt);
      return typeof answer === 'string' ? answer : answer(prompt, output.join('\n'));
    },
    done() { expect(answers).toHaveLength(0); },
  };
}

function confirm(verb: 'ENABLE' | 'RUN' | 'SHARE' | 'DECLINE') {
  return (prompt: string) => {
    const match = prompt.match(new RegExp(verb + ' [0-9]{6}\\b'));
    expect(match, prompt).not.toBeNull();
    return match![0];
  };
}

describe('terminal task review', () => {
  it('requires fresh review after another process replaces the approval key', async () => {
    await enable();
    const task = await propose();
    const io = terminal('decline', async prompt => {
      const admin = new HubClient({ url: fx.hub.url, token: fx.hub.adminToken });
      await admin.adminClearOwnerKey('ann');
      await enableTasks({ url: fx.hub.url, token: fx.env.COMMS_TOKEN });
      return confirm('DECLINE')(prompt);
    });
    await expect(reviewOne(manager, io, root, task.id)).rejects.toThrow('approval key changed');
    expect((await fx.other.getTask(task.id)).status).toBe('proposed');
  });
  it('requires a real terminal even when a CLI caller claims to be interactive', async () => {
    const io = { out: vi.fn(), err: vi.fn(), stdin: vi.fn(async () => 'ENABLE 000000'), interactive: true };
    expect(await runCli(['review'], io)).not.toBe(0);
    expect(io.err).toHaveBeenCalledWith(expect.stringMatching(/terminal|tty/i));
    expect(io.stdin).not.toHaveBeenCalled();
    expect((await manager.board()).enabled).toBe(false);
  });

  it('treats blank enrollment, action and run confirmations as no consent', async () => {
    const task = await propose();
    const enrollment = terminal('');
    await reviewOne(manager, enrollment, root);
    enrollment.done();
    expect((await manager.board()).enabled).toBe(false);
    await enable();
    for (const io of [terminal(''), terminal('draft', '1', '', 'codex', 'src/retry.ts', '')]) {
      await reviewOne(manager, io, root, task.id);
      io.done();
      expect((await fx.other.getTask(task.id)).status).toBe('proposed');
    }
    expect(generate).not.toHaveBeenCalled();
    expect(manager.permissions()).toEqual([]);
  });

  it('captures only the chosen snapshot and shares the exact reviewed draft with the requester', async () => {
    const task = await propose();
    const act = vi.spyOn(manager, 'act');
    const edited = 'Focus on the last attempt.';
    const io = terminal(confirm('ENABLE'), '1', 'draft', '1', edited, 'codex', 'src/retry.ts',
      (prompt, shown) => {
        for (const text of [task.title, task.body!, 'ann/api', edited, 'retry.ts']) expect(shown).toContain(text);
        expect(generate).not.toHaveBeenCalled();
        writeFileSync(join(root, 'src', 'retry.ts'), 'changed after review');
        return confirm('RUN')(prompt);
      }, 'share', async (prompt, shown) => {
        for (const text of [result.summary, ...result.body.split('\n')]) expect(shown).toContain('  | ' + text);
        expect(shown.slice(shown.indexOf(result.summary))).toContain('@jay (' + fx.peer.name + ')');
        expect(await fx.other.getTask(task.id)).toMatchObject({ status: 'ready', result: null });
        expect((await fx.other.inbox(fx.peer.id)).messages).toEqual([]);
        return confirm('SHARE')(prompt);
      });
    await reviewOne(manager, io, root);
    io.done();
    expect(generate).toHaveBeenCalledExactlyOnceWith({
      kind: 'review', engine: 'codex', files: [{ name: 'retry.ts', text: source }], instructions: edited,
    }, expect.any(AbortSignal));
    expect(manager.permissions()).toEqual([]);
    const released = await fx.other.getTask(task.id);
    const resultHash = createHash('sha256').update(JSON.stringify([result.kind, result.summary, result.body, null])).digest('hex');
    expect(act).toHaveBeenCalledWith({
      type: 'releaseTask', id: task.id, expectedRevision: released.revision - 1, resultHash,
    });
    expect(released).toMatchObject({ status: 'released', result, edited: true });
    expect((await fx.other.inbox(fx.peer.id)).messages).toMatchObject([{ task: task.id, body: 'Task ' + task.id + ' is ready for you.' }]);
    expect((await fx.client.inbox(session)).messages).toEqual([]);
  });

  it('keeps a finished draft private on a mismatched share confirmation', async () => {
    await enable();
    const task = await propose();
    const io = terminal('draft', '1', '', 'claude', 'src/retry.ts', confirm('RUN'), 'share', prompt =>
      confirm('SHARE')(prompt).replace(/\d$/, digit => digit === '0' ? '1' : '0'));
    await reviewOne(manager, io, root, task.id);
    io.done();
    expect(generate.mock.calls[0]?.[0]).toMatchObject({ instructions: task.body, engine: 'claude' });
    expect(await fx.other.getTask(task.id)).toMatchObject({ status: 'ready', result: null });
    expect((await fx.other.inbox(fx.peer.id)).messages).toEqual([]);
    expect((await manager.board()).incoming[0]?.result).toEqual(result);
  });

  it.each(['draft', 'requester'])('stops before offering to share if the refreshed %s is inconsistent', async field => {
    await enable();
    const task = await propose();
    const load = manager.board.bind(manager);
    vi.spyOn(manager, 'board').mockImplementation(async () => {
      const board = await load();
      const ready = board.incoming.find(t => t.status === 'ready');
      if (ready) {
        if (field === 'draft') ready.result!.body = 'Replaced after hashing';
        else ready.from.id = 's_another_session';
      }
      return board;
    });
    // Any further prompt, including an offer to share, fails the test.
    const io = terminal('draft', '1', '', 'codex', 'src/retry.ts', confirm('RUN'));
    const review = reviewOne(manager, io, root, task.id);
    if (field === 'draft') await expect(review).rejects.toThrow(/hash/i);
    else await review;
    io.done();
    expect(await fx.other.getTask(task.id)).toMatchObject({ status: 'ready', result: null });
    expect((await fx.other.inbox(fx.peer.id)).messages).toEqual([]);
  });

  it('refuses to start after the approved session switches branches during confirmation', async () => {
    await enable();
    const task = await propose();
    const io = terminal('draft', '1', '', 'codex', 'src/retry.ts', async prompt => {
      await fx.client.updateSession(session, { branch: 'another-branch' });
      return confirm('RUN')(prompt);
    });
    await expect(reviewOne(manager, io, root, task.id)).rejects.toThrow(/changed/i);
    io.done();
    expect(generate).not.toHaveBeenCalled();
    expect((await fx.other.getTask(task.id)).status).toBe('proposed');
  });

  it('does not publish if the requester cancels while the share prompt is open', async () => {
    await enable();
    const task = await propose();
    const io = terminal('draft', '1', '', 'codex', 'src/retry.ts', confirm('RUN'), 'share', async prompt => {
      const ready = await fx.other.getTask(task.id);
      await fx.other.cancelTask(task.id, { from: fx.peer.id, expectedRevision: ready.revision });
      return confirm('SHARE')(prompt);
    });
    await expect(reviewOne(manager, io, root, task.id)).rejects.toMatchObject({ code: 'conflict' });
    io.done();
    expect(await fx.other.getTask(task.id)).toMatchObject({ status: 'cancelled', result: null });
    expect((await fx.other.inbox(fx.peer.id)).messages).toEqual([]);
  });

  it('requires a separate decline confirmation and never starts a draft', async () => {
    await enable();
    const task = await propose();
    const cancel = terminal('decline', '');
    await reviewOne(manager, cancel, root, task.id);
    cancel.done();
    expect((await fx.other.getTask(task.id)).status).toBe('proposed');
    const decline = terminal('decline', confirm('DECLINE'));
    await reviewOne(manager, decline, root, task.id);
    decline.done();
    expect((await fx.other.getTask(task.id)).status).toBe('declined');
    expect(generate).not.toHaveBeenCalled();
  });

  it('defers the proposal without approving or running it', async () => {
    await enable();
    const task = await propose();
    const io = terminal('later');
    await reviewOne(manager, io, root, task.id);
    io.done();
    const deferred = (await manager.board()).incoming[0]!;
    expect(deferred.status).toBe('proposed');
    expect(Date.parse(deferred.laterUntil!)).toBeGreaterThan(Date.now());
    expect(generate).not.toHaveBeenCalled();
  });
});
