import { mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HubClient, HubRequestError } from '../src/client.ts';
import { startHub } from '../src/hub/server.ts';
import type { RunningHub } from '../src/hub/server.ts';
import { DEFAULT_POLICY, HUB_SENDER, TASK_LIMITS } from '../src/protocol.ts';
import type { CreateTaskRequest, Policy, Session, TaskResult } from '../src/protocol.ts';
import { runHub } from '../src/hub/main.ts';

let hub: RunningHub;
let dir: string;
let admin: HubClient;
let ids = 0;

async function person(name: string) {
  const { token } = await admin.adminCreateUser({ name });
  const client = new HubClient({ url: hub.url, token });
  const session = (label: string, agent = 'claude-code'): Promise<Session> => client.registerSession({ key: label, label, agent });
  const owner = async () => new HubClient({ url: hub.url, token: (await client.claimOwnerKey()).ownerKey });
  return { client, session, owner, token };
}

async function code(promise: Promise<unknown>): Promise<string | null> {
  return promise.then(() => null, (e: unknown) => (e instanceof HubRequestError ? e.code : String(e)));
}

const policy = (over: Partial<Policy>): Policy => ({ ...DEFAULT_POLICY, ...over });
const requestId = () => `request_${String(++ids).padStart(4, '0')}`;
const hashOf = (r: TaskResult) =>
  createHash('sha256').update(JSON.stringify([r.kind, r.summary, r.body ?? null, r.patch ?? null])).digest('hex');
const db = () => hub.store.db;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'comms-delegation-'));
  hub = await startHub({ dataDir: dir, port: 0 });
  admin = new HubClient({ url: hub.url, token: hub.adminToken });
});

afterEach(async () => {
  await hub.close();
  rmSync(dir, { recursive: true, force: true });
});

/** ana's agent asks ben's agent; ben has two sessions and an owner key. */
async function setup() {
  const ana = await person('ana');
  const ben = await person('ben');
  const api = await ana.session('api');
  const web = await ben.session('web');
  const ops = await ben.session('ops');
  const owner = await ben.owner();
  const propose = (over: Partial<CreateTaskRequest> = {}) =>
    ana.client.createTask({
      from: api.id, person: 'ben', kind: 'review', title: 'Review the retry change',
      body: 'Please review src/retry.ts for races.', requestId: requestId(), ...over,
    } as CreateTaskRequest);
  return { ana, ben, api, web, ops, owner, propose };
}

describe('the whole way through', () => {
  it('keeps the text away from the person’s agents until they approve, and the result away from the requester until they release', async () => {
    const { ana, ben, api, web, ops, owner, propose } = await setup();
    const { task, replay } = await propose({ suggestedFiles: ['src/retry.ts', 'src/retry.ts'] });
    expect(replay).toBe(false);
    expect(task).toMatchObject({ status: 'proposed', from: { id: api.id, user: 'ana' }, to: { user: 'ben' }, result: null, revision: 1 });

    // Nothing reaches ben's sessions: no message, no unread count, no stream.
    for (const s of [web, ops]) expect((await ben.client.inbox(s.id, { unread: false })).messages).toEqual([]);
    expect((await ben.client.connectionStatus()).tasks).toBe(1);

    const seen = await owner.ownerTask(task.id);
    expect(seen.suggestedFiles).toEqual(['src/retry.ts']);
    expect(seen.route.candidates.map((c) => c.id).sort()).toEqual([web.id, ops.id].sort());

    expect(await code(owner.approveTask(task.id, { expectedRevision: 5, session: web.id }))).toBe('conflict');
    const approved = await owner.approveTask(task.id, { expectedRevision: 1, session: web.id, instructions: 'Only look at retry().' });
    expect(approved).toMatchObject({ status: 'approved', edited: true, approvedBy: 'owner', instructions: 'Only look at retry().' });
    // The requester learns it was edited, not how.
    const asSeen = await ana.client.getTask(task.id);
    expect(asSeen).toMatchObject({ status: 'approved', edited: true });
    expect(JSON.stringify(asSeen)).not.toContain('Only look at retry()');

    const claim = await owner.claimTask(task.id, { session: web.id, expectedRevision: approved.revision, runner: 'local' });
    expect(claim.task.status).toBe('running');
    // Only one runner gets it.
    expect(await code(owner.claimTask(task.id, { session: web.id, expectedRevision: approved.revision, runner: 'local' }))).toBe('conflict');
    expect((await owner.renewTask(task.id, { runId: claim.runId })).leaseUntil >= claim.leaseUntil).toBe(true);
    expect(await code(owner.renewTask(task.id, { runId: 'r_other' }))).toBe('conflict');

    expect(await code(owner.completeTask(task.id, { runId: claim.runId, result: { kind: 'tests', summary: 'x' } }))).toBe('invalid_request');
    const result: TaskResult = { kind: 'review', summary: 'One race in retry().', body: 'Line 40 reads state twice.' };
    const ready = await owner.completeTask(task.id, { runId: claim.runId, result });
    expect(ready).toMatchObject({ status: 'ready', result, resultHash: hashOf(result) });
    expect((await ana.client.getTask(task.id)).result).toBeNull();

    expect(await code(owner.releaseTask(task.id, { expectedRevision: ready.revision, resultHash: '0'.repeat(64) }))).toBe('conflict');
    const released = await owner.releaseTask(task.id, { expectedRevision: ready.revision, resultHash: hashOf(result) });
    expect(released.status).toBe('released');
    expect((await ana.client.sessionTask(api.id, task.id)).result).toEqual(result);

    // A fixed line from the hub, never the result itself, and never answered automatically.
    const notices = (await ana.client.inbox(api.id)).messages;
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      body: `Task ${task.id} is ready for you.`, task: task.id, kind: 'note', autoAnswer: false,
      from: { user: HUB_SENDER.user },
    });
    expect(await code(owner.releaseTask(task.id, { expectedRevision: released.revision, resultHash: hashOf(result) }))).toBe('conflict');
    expect((await ana.client.inbox(api.id, { unread: false })).messages).toHaveLength(1);
  });

  it('replays a retried proposal and refuses a reused request id with other content', async () => {
    const { ana, api, propose } = await setup();
    const req = {
      from: api.id, person: 'ben', kind: 'tests', title: 'Run tests', body: 'run them', requestId: 'same_request',
    } as const;
    const first = await ana.client.createTask(req);
    const again = await ana.client.createTask(req);
    expect(again).toMatchObject({ replay: true, task: { id: first.task.id } });
    expect(await code(ana.client.createTask({ ...req, body: 'run other ones' }))).toBe('conflict');
    expect((await propose()).task.id).not.toBe(first.task.id);
  });

  it('works with a session named by the requester, and refuses tasks to oneself or to non-agent sessions', async () => {
    const { ana, api, ops, propose } = await setup();
    const { task } = await propose({ person: undefined, session: 'ben/ops' });
    expect(task.to.session).toEqual({ id: ops.id, name: 'ben/ops' });
    await ana.session('mine');
    expect(await code(propose({ person: 'ana' }))).toBe('invalid_request');
    expect(await code(propose({ person: undefined, session: 'ana/mine' }))).toBe('invalid_request');
    expect(await code(propose({ person: 'nobody' }))).toBe('not_found');
    expect(await code(propose({ person: undefined, session: 'ben/nope' }))).toBe('not_found');
    expect(await code(ana.client.createTask({ from: api.id, person: 'ben', session: 'ben/ops', kind: 'review', title: 't', body: 'b', requestId: requestId() } as CreateTaskRequest))).toBe('invalid_request');
  });

  it('caps open tasks with one answer, and counts a retry against the same caps', async () => {
    const { owner, web, propose } = await setup();
    const tasks = [];
    for (let i = 0; i < TASK_LIMITS.openPerPair; i++) tasks.push((await propose()).task);
    expect(await code(propose())).toBe('rate_limited');

    // Fail one, then fill its place: a retry would reopen it past the cap.
    const t = await owner.approveTask(tasks[0]!.id, { expectedRevision: 1, session: web.id });
    const { runId } = await owner.claimTask(t.id, { session: web.id, expectedRevision: t.revision, runner: 'local' });
    const failed = await owner.failTask(t.id, { runId, reason: 'runner_error', detail: 'stack trace with secrets' });
    expect(failed).toMatchObject({ status: 'failed', reason: 'the run failed' });
    expect(JSON.stringify(failed)).not.toContain('secrets');
    await propose();
    expect(await code(owner.retryTask(t.id, { expectedRevision: failed.revision }))).toBe('rate_limited');
    await owner.declineTask(tasks[1]!.id, { expectedRevision: 1 });
    const again = await owner.retryTask(t.id, { expectedRevision: failed.revision });
    expect(again).toMatchObject({ status: 'approved', retries: 1 });
  });
});

describe('the owner key', () => {
  it('is separate from the account token, claimed once, and rotated or cleared', async () => {
    const ana = await person('ana');
    expect(await code(ana.client.ownerTasks())).toBe('owner_required');
    const key = (await ana.client.claimOwnerKey()).ownerKey;
    expect(key.startsWith('comms_o_')).toBe(true);
    expect(await code(ana.client.claimOwnerKey())).toBe('owner_key_exists');

    const owner = new HubClient({ url: hub.url, token: key });
    expect(await owner.ownerTasks()).toEqual([]);
    // The owner key opens nothing else.
    expect(await code(owner.me())).toBe('unauthorized');
    expect(await code(owner.listSessions())).toBe('unauthorized');
    expect(await code(new HubClient({ url: hub.url, token: 'comms_o_nope' }).ownerTasks())).toBe('unauthorized');

    const next = new HubClient({ url: hub.url, token: (await owner.rotateOwnerKey()).ownerKey });
    expect(await code(owner.ownerTasks())).toBe('unauthorized');
    expect(await next.ownerTasks()).toEqual([]);

    await admin.adminClearOwnerKey('ana');
    expect(await code(next.ownerTasks())).toBe('unauthorized');
    expect((await ana.client.claimOwnerKey()).ownerKey).toMatch(/^comms_o_/);
    expect(await code(admin.adminClearOwnerKey('nobody'))).toBe('not_found');
  });

  it('can be cleared from the hub’s own command line', async () => {
    const ana = await person('ana');
    const owner = await ana.owner();
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l) };
    expect(await runHub(['user', 'clear-owner-key', 'ana', '--data', dir], io)).toBe(0);
    expect(await code(owner.ownerTasks())).toBe('unauthorized');
    expect(await runHub(['user', 'clear-owner-key', 'ana', '--data', dir], io)).toBe(0);
    expect(out.at(-1)).toContain('has no owner key');
    expect(await runHub(['user', 'clear-owner-key', 'nobody', '--data', dir], io)).toBe(1);
  });

  it('only shows a person their own tasks, with one answer for missing and not yours', async () => {
    const { owner, propose } = await setup();
    const cy = await person('cy');
    const theirs = await cy.owner();
    const { task } = await propose();
    expect(await code(theirs.ownerTask(task.id))).toBe('not_found');
    expect(await code(theirs.declineTask(task.id, { expectedRevision: 1 }))).toBe('not_found');
    expect(await code(owner.ownerTask('k_missing'))).toBe('not_found');
    expect(await code(cy.client.getTask(task.id))).toBe('not_found');
  });
});

describe('the requester’s side', () => {
  it('keeps a task to the session that proposed it, which may cancel it even once closed', async () => {
    const { ana, api, propose } = await setup();
    const sibling = await ana.session('sibling');
    const { task } = await propose();
    expect(await code(ana.client.sessionTask(sibling.id, task.id))).toBe('not_found');
    expect(await ana.client.sessionTasks(sibling.id)).toEqual([]);
    expect(await code(ana.client.cancelTask(task.id, { from: sibling.id }))).toBe('not_found');
    expect((await ana.client.getTask(task.id)).status).toBe('proposed');

    await ana.client.closeSession(api.id);
    const cancelled = await ana.client.cancelTask(task.id, { from: api.id, expectedRevision: 1 });
    expect(cancelled).toMatchObject({ status: 'cancelled', body: null });
    expect(await code(ana.client.cancelTask(task.id, { from: api.id }))).toBe('conflict');
  });

  it('may close a failed task, as may the person', async () => {
    const { ana, api, owner, web, propose } = await setup();
    const fail = async () => {
      const { task } = await propose();
      const t = await owner.approveTask(task.id, { expectedRevision: 1, session: web.id });
      const { runId } = await owner.claimTask(t.id, { session: web.id, expectedRevision: t.revision, runner: 'local' });
      return owner.failTask(t.id, { runId, reason: 'stale' });
    };
    const one = await fail();
    expect((await ana.client.cancelTask(one.id, { from: api.id, expectedRevision: one.revision })).status).toBe('cancelled');
    const two = await fail();
    expect((await owner.declineTask(two.id, { expectedRevision: two.revision })).status).toBe('declined');
    expect(await code(owner.retryTask(two.id, { expectedRevision: two.revision + 1 }))).toBe('conflict');
  });
});

describe('the person’s choices', () => {
  it('declines from ready, discarding the result, and refuses standing approval for patches', async () => {
    const { ana, owner, web, propose } = await setup();
    const { task } = await propose({ kind: 'patch' });
    expect(await code(owner.approveTask(task.id, { expectedRevision: 1, session: web.id, standing: true }))).toBe('invalid_request');
    const t = await owner.approveTask(task.id, { expectedRevision: 1, session: web.id });
    const { runId } = await owner.claimTask(t.id, { session: web.id, expectedRevision: t.revision, runner: 'local' });
    const ready = await owner.completeTask(t.id, { runId, result: { kind: 'patch', summary: 'diff', patch: '--- a\n+++ b\n' } });
    const declined = await owner.declineTask(t.id, { expectedRevision: ready.revision, reason: 'not now' });
    expect(declined).toMatchObject({ status: 'declined', reason: 'not now', result: null, resultHash: null });
    expect(await ana.client.getTask(t.id)).toMatchObject({ status: 'declined', reason: 'not now', result: null, body: null });
  });

  it('puts a task off until later, out of the waiting count', async () => {
    const { ben, owner, propose } = await setup();
    const { task } = await propose();
    const until = new Date(Date.now() + 3_600_000).toISOString();
    expect(await code(owner.laterTask(task.id, { expectedRevision: 1, until: new Date(Date.now() - 1000).toISOString() }))).toBe('invalid_request');
    await owner.laterTask(task.id, { expectedRevision: 1, until });
    expect((await ben.client.connectionStatus()).tasks).toBe(0);
    expect(await owner.ownerTasks()).toEqual([]);
    expect((await owner.ownerTasks({ includeLater: true })).map((t) => t.id)).toEqual([task.id]);
  });

  it('accepts a result as large as the limit allows', async () => {
    const { owner, web, propose } = await setup();
    const { task } = await propose({ kind: 'patch' });
    const t = await owner.approveTask(task.id, { expectedRevision: 1, session: web.id });
    const { runId } = await owner.claimTask(t.id, { session: web.id, expectedRevision: t.revision, runner: 'local' });
    const patch = '"\n'.repeat(TASK_LIMITS.patch / 2);
    const ready = await owner.completeTask(t.id, { runId, result: { kind: 'patch', summary: 'big', patch } });
    expect(ready.status).toBe('ready');
  });
});

describe('rechecking permission', () => {
  it('stops at claim, renew, complete and release once the requester may no longer ask', async () => {
    const { ben, owner, web, propose } = await setup();
    const closed = policy({ receiveRequestsFrom: [] });

    const a = (await propose()).task;
    const approvedA = await owner.approveTask(a.id, { expectedRevision: 1, session: web.id });
    await ben.client.setPolicy(closed);
    expect(await code(owner.claimTask(a.id, { session: web.id, expectedRevision: approvedA.revision, runner: 'local' }))).toBe('forbidden');
    expect((await owner.ownerTask(a.id)).status).toBe('failed');
    await ben.client.setPolicy(DEFAULT_POLICY);

    const run = async () => {
      const { task } = await propose();
      const t = await owner.approveTask(task.id, { expectedRevision: 1, session: web.id });
      return { t, ...(await owner.claimTask(t.id, { session: web.id, expectedRevision: t.revision, runner: 'local' })) };
    };
    const b = await run();
    await ben.client.setPolicy(closed);
    expect(await code(owner.renewTask(b.t.id, { runId: b.runId }))).toBe('forbidden');
    expect((await owner.ownerTask(b.t.id)).status).toBe('failed');
    await ben.client.setPolicy(DEFAULT_POLICY);

    const c = await run();
    await ben.client.setPolicy(closed);
    expect(await code(owner.completeTask(c.t.id, { runId: c.runId, result: { kind: 'review', summary: 's' } }))).toBe('forbidden');
    expect(await owner.ownerTask(c.t.id)).toMatchObject({ status: 'failed', result: null });
    await ben.client.setPolicy(DEFAULT_POLICY);

    const d = await run();
    const result: TaskResult = { kind: 'review', summary: 'fine' };
    const ready = await owner.completeTask(d.t.id, { runId: d.runId, result });
    await ben.client.setPolicy(closed);
    expect(await code(owner.releaseTask(d.t.id, { expectedRevision: ready.revision, resultHash: hashOf(result) }))).toBe('forbidden');
    expect((await owner.ownerTask(d.t.id)).status).toBe('ready');
  });

  it('fails complete and release when the approved session is gone', async () => {
    const { owner, web, propose } = await setup();
    const { task } = await propose();
    const t = await owner.approveTask(task.id, { expectedRevision: 1, session: web.id });
    const { runId } = await owner.claimTask(t.id, { session: web.id, expectedRevision: t.revision, runner: 'local' });
    db().prepare('UPDATE tasks SET to_session = ? WHERE id = ?').run('s_gone', t.id);
    expect(await code(owner.completeTask(t.id, { runId, result: { kind: 'review', summary: 's' } }))).toBe('forbidden');
  });

  it('ends a removed person’s tasks', async () => {
    const { owner, propose } = await setup();
    const { task } = await propose();
    await admin.adminRemoveUser('ana');
    expect(await owner.ownerTask(task.id)).toMatchObject({ status: 'expired', body: null });
  });
});

describe('expiry', () => {
  it('clears text past its time, and fails a run whose lease ran out', async () => {
    const { ana, owner, web, propose } = await setup();
    const stale = (await propose()).task;
    const past = new Date(Date.now() - 1000).toISOString();
    db().prepare('UPDATE tasks SET expires_at = ? WHERE id = ?').run(past, stale.id);
    expect(await ana.client.getTask(stale.id)).toMatchObject({ status: 'expired', body: null });

    const { task } = await propose();
    const t = await owner.approveTask(task.id, { expectedRevision: 1, session: web.id });
    const { runId } = await owner.claimTask(t.id, { session: web.id, expectedRevision: t.revision, runner: 'local' });
    db().prepare('UPDATE tasks SET lease_until = ? WHERE id = ?').run(past, t.id);
    expect(await owner.ownerTask(t.id)).toMatchObject({ status: 'failed', reason: 'runner stopped', run: null });
    expect(await code(owner.completeTask(t.id, { runId, result: { kind: 'review', summary: 's' } }))).toBe('conflict');
  });
});

describe('the old way of asking', () => {
  it('refuses requests to other people on messages and tells, but not to one’s own sessions', async () => {
    const { ana, api } = await setup();
    const own = await ana.session('own');
    expect(await code(ana.client.send({ from: api.id, to: 'ben/web', kind: 'request', body: 'deploy' }))).toBe('use_task');
    expect(await code(ana.client.send({ from: api.id, to: '@ben', kind: 'request', body: 'deploy' }))).toBe('use_task');
    expect(await code(ana.client.send({ from: api.id, to: '*', kind: 'request', body: 'deploy' }))).toBe('use_task');
    expect(await code(ana.client.tell({ from: api.id, person: 'ben', kind: 'request', body: 'deploy' }))).toBe('use_task');
    expect((await ana.client.send({ from: api.id, to: 'ana/own', kind: 'request', body: 'run it' })).recipients.map((r) => r.id)).toEqual([own.id]);
    expect(await code(ana.client.send({ from: api.id, to: 'ben/web', body: 'hi', idempotencyKey: 'task:k_x' }))).toBe('invalid_request');
  });

  it('hides another person’s earlier requests from agent sessions, keeping them in the account’s own view', async () => {
    const { ana, ben, api, web } = await setup();
    const from = hub.store.getSession(api.id)!;
    const to = hub.store.getSession(web.id)!;
    const old = hub.store.addMessage({ from, to: 'ben/web', kind: 'request', body: 'old request', replyTo: null, recipients: [to] });
    expect((await ben.client.inbox(web.id, { unread: false })).messages).toEqual([]);
    expect(await code(ben.client.sessionThread(web.id, old.id))).toBe('not_found');
    expect(await code(ben.client.send({ from: web.id, replyTo: old.id, body: 'ok' }))).toBe('not_found');
    const account = await fetch(`${hub.url}/v1/messages`, { headers: { authorization: `Bearer ${ben.token}` } });
    expect(((await account.json()) as { messages: { id: string }[] }).messages.map((m) => m.id)).toContain(old.id);
    // The sender still sees what it sent.
    expect((await ana.client.sessionThread(api.id, old.id)).map((m) => m.id)).toEqual([old.id]);
  });
});

describe('what a person reviews', () => {
  it('refuses hidden, reordering and control characters, keeping newlines and tabs', async () => {
    const { owner, web, propose } = await setup();
    for (const hidden of ['\u202e', '\u2066', '\u200b', '\u0007', '\u0000', '\u2028', '\r']) {
      expect(await code(propose({ body: `look at this${hidden}` }))).toBe('invalid_request');
      expect(await code(propose({ title: `Review${hidden}` }))).toBe('invalid_request');
      expect(await code(propose({ suggestedFiles: [`src/a${hidden}.ts`] }))).toBe('invalid_request');
    }
    const { task } = await propose({ kind: 'patch', body: 'Line one\n\tindented line two' });
    expect(task.body).toBe('Line one\n\tindented line two');

    expect(await code(owner.approveTask(task.id, { expectedRevision: 1, session: web.id, instructions: 'run \u202eit' }))).toBe('invalid_request');
    expect(await code(owner.declineTask(task.id, { expectedRevision: 1, reason: 'no\u200b' }))).toBe('invalid_request');
    const t = await owner.approveTask(task.id, { expectedRevision: 1, session: web.id });
    const { runId } = await owner.claimTask(t.id, { session: web.id, expectedRevision: t.revision, runner: 'local' });
    const bad = (result: Partial<TaskResult>) => code(owner.completeTask(t.id, { runId, result: { kind: 'patch', summary: 's', ...result } }));
    expect(await bad({ summary: 'fine\u202e' })).toBe('invalid_request');
    expect(await bad({ body: 'ok\u2067' })).toBe('invalid_request');
    expect(await bad({ patch: '+const a = 1;\u202e\n' })).toBe('invalid_request');
    expect(await bad({ patch: '+bell\u0007\n' })).toBe('invalid_request');
    expect(await bad({ summary: 'fails', body: 'a\u0000' })).toBe('invalid_request');
    // Windows line endings in a diff are kept.
    const ready = await owner.completeTask(t.id, { runId, result: { kind: 'patch', summary: 'diff', patch: '--- a\r\n+++ b\r\n\t+x\r\n' } });
    expect(ready.status).toBe('ready');
  });

  it('answers use_task for any request to another person, online or not', async () => {
    const ana = await person('ana');
    await person('ben');
    const api = await ana.session('api');
    expect(await code(ana.client.send({ from: api.id, to: '@ben', kind: 'request', body: 'deploy' }))).toBe('use_task');
    expect(await code(ana.client.tell({ from: api.id, person: 'ben', kind: 'request', body: 'deploy' }))).toBe('use_task');
    expect(await code(ana.client.send({ from: api.id, to: '@nobody', kind: 'request', body: 'deploy' }))).toBe('not_found');
  });
});

describe('what the requester learns', () => {
  it('sees the session only once the person approved one, and keeps no suggested files after the end', async () => {
    const { ana, ben, owner, web, ops, propose } = await setup();
    // ben's private default decides; ana must not learn it from the proposal.
    await ben.client.setRouting(ops.id);
    const { task } = await propose({ suggestedFiles: ['src/secret.ts'] });
    expect(task.to.session).toBeNull();
    expect((await owner.ownerTask(task.id)).to.session?.id).toBe(ops.id);
    const approved = await owner.approveTask(task.id, { expectedRevision: 1, session: web.id });
    expect((await ana.client.getTask(task.id)).to.session).toEqual({ id: web.id, name: 'ben/web' });
    const declined = await owner.declineTask(task.id, { expectedRevision: approved.revision });
    expect(declined.suggestedFiles).toEqual([]);
    const other = (await propose({ suggestedFiles: ['a.ts'] })).task;
    expect((await ana.client.cancelTask(other.id, { from: other.from.id })).status).toBe('cancelled');
    expect((await owner.ownerTask(other.id)).suggestedFiles).toEqual([]);
  });
});

describe('lists', () => {
  it('put open tasks first, then failed ones, then history, so cancellations never hide a waiting task', async () => {
    const { ana, api, owner, web, propose } = await setup();
    const waiting = (await propose()).task;
    const t = (await propose()).task;
    const approved = await owner.approveTask(t.id, { expectedRevision: 1, session: web.id });
    const { runId } = await owner.claimTask(t.id, { session: web.id, expectedRevision: approved.revision, runner: 'local' });
    const failed = await owner.failTask(t.id, { runId, reason: 'stale' });
    for (let i = 0; i < 6; i++) {
      const { task } = await propose();
      await ana.client.cancelTask(task.id, { from: api.id });
    }
    const newest = (await propose()).task;
    expect((await ana.client.tasks(3)).map((x) => x.id)).toEqual([newest.id, waiting.id, failed.id]);
    expect((await ana.client.sessionTasks(api.id, 2)).map((x) => x.id)).toEqual([newest.id, waiting.id]);
    expect((await owner.ownerTasks({ limit: 3 })).map((x) => x.id)).toEqual([newest.id, waiting.id, failed.id]);
    expect((await owner.ownerTasks({ limit: 4 })).at(-1)!.status).toBe('cancelled');
  });

  it('keeps a renewal from making the task the person is looking at stale', async () => {
    const { ana, owner, web, propose } = await setup();
    const { task } = await propose();
    const approved = await owner.approveTask(task.id, { expectedRevision: 1, session: web.id });
    const { runId } = await owner.claimTask(task.id, { session: web.id, expectedRevision: approved.revision, runner: 'local' });
    const shown = await owner.ownerTask(task.id);
    for (let i = 0; i < 3; i++) await owner.renewTask(task.id, { runId });
    const after = await owner.ownerTask(task.id);
    expect(after.revision).toBe(shown.revision);
    expect(after.updatedAt).toBe(shown.updatedAt);
    expect(after.run!.leaseUntil >= shown.run!.leaseUntil).toBe(true);
    expect((await ana.client.getTask(task.id)).revision).toBe(shown.revision);
    expect((await owner.declineTask(task.id, { expectedRevision: shown.revision })).status).toBe('declined');
    expect(await code(owner.renewTask(task.id, { runId }))).toBe('conflict');
  });
});

describe('replacing a login', () => {
  it('clears the owner key with the account token, through the admin API, and the person recovers by claiming a new one', async () => {
    const { ben, owner, web, propose } = await setup();
    const { task } = await propose();
    const { token } = await admin.adminRotateToken('ben');
    expect(await code(owner.ownerTasks())).toBe('unauthorized');
    expect(await code(ben.client.me())).toBe('unauthorized');

    const login = new HubClient({ url: hub.url, token });
    const next = new HubClient({ url: hub.url, token: (await login.claimOwnerKey()).ownerKey });
    // The task waited meanwhile.
    expect((await next.approveTask(task.id, { expectedRevision: 1, session: web.id })).status).toBe('approved');
  });

  it('does the same from the hub’s command line, and says so', async () => {
    const ana = await person('ana');
    const owner = await ana.owner();
    const lines: { out: string[]; err: string[] } = { out: [], err: [] };
    const io = { out: (l: string) => lines.out.push(l), err: (l: string) => lines.err.push(l) };
    expect(await runHub(['user', 'token', 'ana', '--data', dir], io)).toBe(0);
    expect(lines.out.at(-1)).toMatch(/^comms_u_/);
    expect(lines.err.join('\n')).toContain('owner key was cleared');
    expect(await code(owner.ownerTasks())).toBe('unauthorized');

    // No key, no warning.
    lines.err.length = 0;
    expect(await runHub(['user', 'token', 'ana', '--data', dir], io)).toBe(0);
    expect(lines.err).toEqual([]);
  });
});
