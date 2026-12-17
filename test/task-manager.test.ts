import { randomUUID } from 'node:crypto';
import { chmodSync, linkSync, lstatSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HubClient } from '../src/client.ts';
import { loginFingerprint, type ClientConfig } from '../src/config.ts';
import type { Task, TaskKind, TaskResult } from '../src/protocol.ts';
import type { TaskAction } from '../src/tasks/controls.ts';
import { TaskManager } from '../src/tasks/manager.ts';
import { taskOwner } from '../src/tasks/owner.ts';
import type { Generate } from '../src/tasks/runner.ts';
import { agentFixture } from './agent-fixture.ts';

type Run = Extract<TaskAction, { type: 'runTask' }>;
const files = [{ name: 'approved.ts', text: 'const privateSnapshot = 123;' }];
const summary = 'Private draft';
const run = vi.fn<Generate>();
const guard = vi.fn<() => Promise<void>>();
let fx: Awaited<ReturnType<typeof agentFixture>>;
let login: ClientConfig;
let keyFile: string;
let admin: HubClient;
let manager: TaskManager;
let target: string;

beforeEach(async () => {
  fx = await agentFixture();
  vi.stubEnv('COMMS_HOME', fx.env.COMMS_HOME);
  login = { url: fx.hub.url, token: fx.env.COMMS_TOKEN };
  keyFile = join(fx.env.COMMS_HOME, 'owner', loginFingerprint(login) + '.key');
  admin = new HubClient({ url: fx.hub.url, token: fx.hub.adminToken });
  target = (await fx.client.registerSession({ key: 'ann', agent: 'codex', repo: 'team/api', branch: 'feature' })).id;
  run.mockReset().mockImplementation(async draft => ({ kind: draft.kind, summary }));
  guard.mockReset().mockResolvedValue(undefined);
  manager = new TaskManager(login, guard, run);
});

afterEach(async () => {
  manager?.close();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await fx?.close();
});

const enable = () => manager.act({ type: 'enableTasks' });
const propose = async (kind: TaskKind = 'review', session = target) => (await fx.other.createTask({
  from: fx.peer.id, session, kind, title: 'Check retry logic', body: 'Check retries', requestId: randomUUID(),
  suggestedFiles: ['do-not-open.ts'],
})).task;

async function consent(task: Task, remember = false): Promise<Run> {
  const board = await manager.board();
  const session = board.sessions.find(s => s.id === target)!;
  return {
    type: 'runTask', id: task.id, expectedRevision: task.revision, session: target, engine: 'codex', remember,
    binding: session.binding, proof: board.proofs[task.id]!, files, instructions: 'Focus on timeouts',
  };
}

async function waitForStatus(task: Task, status: Task['status']) {
  return vi.waitFor(async () => {
    const current = await taskOwner(login)!.ownerTask(task.id);
    expect(current.status).toBe(status);
    return current;
  }, { timeout: 3000, interval: 10 });
}

async function grant() {
  const first = await propose();
  await manager.act(await consent(first, true));
  await waitForStatus(first, 'ready');
  return (await manager.board()).grants[0]!;
}

describe('local approval and draft release', () => {
  it('requires explicit enrollment, runs only the edited instructions and chosen snapshot, and releases once', async () => {
    const task = await propose();
    expect(await manager.board()).toMatchObject({ enabled: false, incoming: [], proofs: {} });
    expect(taskOwner(login)).toBeNull();
    await expect(manager.act({ type: 'declineTask', id: task.id, expectedRevision: task.revision })).rejects.toThrow(/enable/i);
    await enable();
    const action = await consent(task);
    await manager.act(action);
    const ready = await waitForStatus(task, 'ready');
    expect(run).toHaveBeenCalledExactlyOnceWith({
      kind: 'review', engine: 'codex', files, instructions: action.instructions,
    }, expect.any(AbortSignal));
    expect(ready.result?.summary).toBe(summary);
    const before = JSON.stringify(await fx.other.getTask(task.id));
    for (const secret of [summary, action.instructions, files[0]!.text]) expect(before).not.toContain(secret);
    expect((await fx.client.inbox(target)).messages).toEqual([]);
    const release = { type: 'releaseTask', id: task.id, expectedRevision: ready.revision, resultHash: ready.resultHash! } as const;
    await expect(manager.act({ ...release, resultHash: '0'.repeat(64) })).rejects.toThrow();
    expect((await fx.other.getTask(task.id)).result).toBeNull();
    await manager.act(release);
    await expect(manager.act(release)).rejects.toThrow();
    expect((await fx.other.getTask(task.id)).result?.summary).toBe(summary);
    expect((await fx.other.inbox(fx.peer.id)).messages).toHaveLength(1);
  });

  it('rejects forged and cross-manager proofs, changed session and stale task revisions before running', async () => {
    await enable();
    const task = await propose();
    const sibling = await fx.client.registerSession({ key: 'other', agent: 'codex' });
    const action = await consent(task);
    const other = new TaskManager(login, guard, run);
    try { await expect(other.act(action)).rejects.toThrow(); } finally { other.close(); }
    await expect(manager.act({ ...action, proof: '0'.repeat(64) })).rejects.toThrow();
    await expect(manager.act({ ...action, binding: '0'.repeat(64) })).rejects.toThrow();
    await expect(manager.act({ ...action, session: sibling.id })).rejects.toThrow();
    await expect(manager.act({ ...action, session: fx.peer.id })).rejects.toThrow();
    await expect(manager.act({ ...action, expectedRevision: task.revision + 1 })).rejects.toThrow();
    await fx.client.updateSession(target, { branch: 'different' });
    await expect(manager.act(action)).rejects.toThrow();
    expect((await fx.other.getTask(task.id)).status).toBe('proposed');
    const fresh = await consent(task);
    await manager.act({ type: 'laterTask', id: task.id, expectedRevision: task.revision });
    await expect(manager.act(fresh)).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });

  it('rechecks the login and session request policy before running', async () => {
    await enable();
    const task = await propose();
    const action = await consent(task);
    guard.mockRejectedValueOnce(new Error('Workspace changed'));
    await expect(manager.act(action)).rejects.toThrow('Workspace changed');
    await fx.client.setSessionPolicy(target, { receiveRequestsFrom: [] });
    await expect(manager.act(action)).rejects.toMatchObject({ code: 'forbidden' });
    expect((await fx.other.getTask(task.id)).status).toBe('proposed');
    expect(run).not.toHaveBeenCalled();
  });

  it('stops sending credentials when the original connection becomes unsafe mid-run', async () => {
    await enable();
    const task = await propose();
    const pending = Promise.withResolvers<TaskResult>();
    run.mockReturnValueOnce(pending.promise);
    await manager.act(await consent(task));
    const failure = vi.spyOn(HubClient.prototype, 'failTask');
    const completion = vi.spyOn(HubClient.prototype, 'completeTask');
    try {
      guard.mockClear().mockRejectedValue(new Error('Hosted hub stopped'));
      pending.resolve({ kind: 'review', summary });
      await vi.waitFor(() => expect(guard).toHaveBeenCalled());
      expect(completion).not.toHaveBeenCalled();
      expect(failure).not.toHaveBeenCalled();
      // Leave the lease for the hub to expire. Never report to a reused port.
      expect((await fx.other.getTask(task.id)).status).toBe('running');
    } finally {
      failure.mockRestore();
      completion.mockRestore();
    }
  });

  it('does not treat a remote approved row as local consent, even with a matching grant', async () => {
    await enable();
    await grant();
    const task = await propose();
    await taskOwner(login)!.approveTask(task.id, { session: target, expectedRevision: task.revision });
    await manager.tick();
    expect(run).toHaveBeenCalledTimes(1);
    expect((await fx.other.getTask(task.id)).status).toBe('approved');
  });

  it('stops on requester cancellation at the next heartbeat and never publishes a late result', async () => {
    await enable();
    const task = await propose();
    const pending = Promise.withResolvers<TaskResult>();
    run.mockReturnValueOnce(pending.promise);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await manager.act(await consent(task));
    const signal = run.mock.calls[0]![1];
    const current = await fx.other.getTask(task.id);
    await fx.other.cancelTask(task.id, { from: fx.peer.id, expectedRevision: current.revision });
    await vi.advanceTimersByTimeAsync(5000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
    pending.resolve({ kind: 'review', summary });
    expect((await waitForStatus(task, 'cancelled')).result).toBeNull();
    expect((await fx.other.inbox(fx.peer.id)).messages).toEqual([]);
  });
});

describe('standing consent', () => {
  beforeEach(async () => { await enable(); });

  it('excludes old proposals, other senders, other sessions and other kinds', async () => {
    const old = await propose();
    const info = await grant();
    const sibling = await fx.client.registerSession({ key: 'sibling', agent: 'codex' });
    const { token } = await admin.adminCreateUser({ name: 'lee' });
    const lee = new HubClient({ url: login.url, token });
    const { id: from } = await lee.registerSession({ key: 'lee', agent: 'codex' });
    await lee.createTask({
      from, session: target, kind: 'review', title: 'Review', body: 'From Lee', requestId: randomUUID(),
    });
    await propose('review', sibling.id);
    await propose('tests');
    const patch = await propose('patch');
    await expect(manager.act(await consent(patch, true))).rejects.toThrow();
    await manager.tick();
    expect(run).toHaveBeenCalledTimes(1);
    expect((await fx.other.getTask(old.id)).status).toBe('proposed');
    expect(info).toMatchObject({ sender: 'jay', session: target, files: ['approved.ts'], remaining: 3 });
    expect(JSON.stringify(await manager.board())).not.toContain(files[0]!.text);
  });

  it('uses the approved snapshot for three more drafts at most and releases none automatically', async () => {
    await grant();
    for (let i = 0; i < 3; i++) {
      const next = await propose();
      await manager.tick();
      expect((await waitForStatus(next, 'ready')).approvedBy).toBe('standing');
      expect((await fx.other.getTask(next.id)).result).toBeNull();
      expect(run.mock.calls.at(-1)![0]).toEqual({ kind: 'review', files, engine: 'codex', instructions: next.body });
    }
    const last = await propose();
    await manager.tick();
    expect((await fx.other.getTask(last.id)).status).toBe('proposed');
    expect(run).toHaveBeenCalledTimes(4);
    expect((await manager.board()).grants).toEqual([]);
  });

  it('forgets permissions after a connection guard failure even if the login is restored', async () => {
    await grant();
    const task = await propose();
    guard.mockRejectedValueOnce(new Error('Login changed'));
    await expect(manager.tick()).rejects.toThrow('Login changed');
    await manager.tick();
    expect((await manager.board()).grants).toEqual([]);
    expect((await fx.other.getTask(task.id)).status).toBe('proposed');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('expires the permission after an hour', async () => {
    await grant();
    const task = await propose();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 3_601_000);
    await manager.tick();
    expect(run).toHaveBeenCalledTimes(1);
    expect((await fx.other.getTask(task.id)).status).toBe('proposed');
    expect((await manager.board()).grants).toEqual([]);
  });

  it('drops stale permission when the approved session switches branches', async () => {
    await grant();
    await fx.client.updateSession(target, { branch: 'different' });
    const task = await propose();
    await expect(manager.tick()).rejects.toThrow(/changed/);
    expect((await manager.board()).grants).toEqual([]);
    expect((await fx.other.getTask(task.id)).status).toBe('proposed');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('allows inspection and revocation without any network request', async () => {
    const info = await grant();
    guard.mockClear().mockRejectedValue(new Error('Offline'));
    expect(manager.permissions()).toEqual([info]);
    await manager.act({ type: 'revokeTaskGrant', grant: info.id });
    expect(manager.permissions()).toEqual([]);
    expect(guard).not.toHaveBeenCalled();
  });

  it('revoking a grant aborts its active run and discards late output', async () => {
    const info = await grant();
    const pending = Promise.withResolvers<TaskResult>();
    run.mockReturnValueOnce(pending.promise);
    const next = await propose();
    await manager.tick();
    const signal = run.mock.calls.at(-1)![1];
    expect(signal.aborted).toBe(false);
    await manager.act({ type: 'revokeTaskGrant', grant: info.id });
    expect(signal.aborted).toBe(true);
    pending.resolve({ kind: 'review', summary });
    expect((await waitForStatus(next, 'failed')).result).toBeNull();
    await propose();
    await manager.tick();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('stops an ongoing draft on decline and permits only one draft at a time', async () => {
    const pending = Promise.withResolvers<TaskResult>();
    run.mockReturnValueOnce(pending.promise);
    const first = await propose();
    await manager.act(await consent(first));
    const second = await propose();
    await expect(manager.act(await consent(second))).rejects.toThrow(/running/);
    const running = await waitForStatus(first, 'running');
    await manager.act({ type: 'declineTask', id: first.id, expectedRevision: running.revision });
    pending.resolve({ kind: 'review', summary });
    expect(run.mock.calls[0]![1].aborted).toBe(true);
    expect((await waitForStatus(first, 'declined')).result).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('owner key recovery', () => {
  it('refuses enrollment when a different device owns approvals', async () => {
    const { ownerKey } = await fx.client.claimOwnerKey();
    const elsewhere = new HubClient({ url: fx.hub.url, token: ownerKey });
    await expect(enable()).rejects.toThrow(/another device/i);
    expect(taskOwner(login)).toBeNull();
    expect((await manager.board()).enabled).toBe(false);
    expect(await elsewhere.ownerTasks()).toEqual([]);
  });

  it('keeps keys out of the board and replaces stale credentials only after explicit enrollment', async () => {
    await enable();
    const prior = readFileSync(keyFile, 'utf8');
    expect(prior).toMatch(/^comms_o_/);
    if (process.getuid) expect(lstatSync(keyFile).mode & 0o077).toBe(0);
    await enable();
    expect(readFileSync(keyFile, 'utf8')).toBe(prior);
    await grant();
    await admin.adminClearOwnerKey('ann');
    expect(await manager.board()).toMatchObject({ enabled: false, keyReplaced: true, grants: [], incoming: [], proofs: {} });
    await enable();
    expect(readFileSync(keyFile, 'utf8')).not.toBe(prior);
    const board = await manager.board();
    expect(board.enabled).toBe(true);
    expect(JSON.stringify(board)).not.toMatch(/comms_[uo]_/);
    expect(board.grants).toEqual([]);
  });

  it('does not carry consent across an admin reset and re-enrollment between refreshes', async () => {
    await enable();
    await grant();
    const stale = await consent(await propose());
    await admin.adminClearOwnerKey('ann');
    await enable();
    const next = await propose();
    await manager.tick();
    await expect(manager.act(stale)).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(1);
    expect((await fx.other.getTask(next.id)).status).toBe('proposed');
    expect((await manager.board()).grants).toEqual([]);
  });

  it.runIf(process.getuid)('refuses permissive, symlinked and multiply linked keys', async () => {
    await enable();
    chmodSync(keyFile, 0o644);
    expect(() => taskOwner(login)).toThrow();
    chmodSync(keyFile, 0o600);
    const alias = join(fx.home, 'key-alias');
    linkSync(keyFile, alias);
    expect(() => taskOwner(login)).toThrow();
    unlinkSync(keyFile);
    symlinkSync(alias, keyFile);
    expect(() => taskOwner(login)).toThrow();
  });
});
