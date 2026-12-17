import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HubClient, HubRequestError } from '../src/client.ts';
import { startHub } from '../src/hub/server.ts';
import type { RunningHub } from '../src/hub/server.ts';
import { DEFAULT_POLICY, HUB_SENDER, HandleSchema } from '../src/protocol.ts';
import type { Policy, Session } from '../src/protocol.ts';

let hub: RunningHub;
let dir: string;
let admin: HubClient;

async function person(name: string) {
  const { token } = await admin.adminCreateUser({ name });
  const client = new HubClient({ url: hub.url, token });
  const session = (label: string): Promise<Session> => client.registerSession({ key: label, label, agent: 'claude-code' });
  return { client, session };
}

async function code(promise: Promise<unknown>): Promise<string | null> {
  return promise.then(() => null, (e: unknown) => (e instanceof HubRequestError ? e.code : String(e)));
}

const policy = (over: Partial<Policy>): Policy => ({ ...DEFAULT_POLICY, ...over });
const autoOn = (from: Policy['autoAnswer']['from'] = '*'): Policy => policy({ autoAnswer: { enabled: true, from } });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'comms-policy-'));
  hub = await startHub({ dataDir: dir, port: 0 });
  admin = new HubClient({ url: hub.url, token: hub.adminToken });
});

afterEach(async () => {
  await hub.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('who may reach whom', () => {
  it('starts open and keeps each person’s policy to themselves', async () => {
    const ana = await person('ana');
    expect(await ana.client.getPolicy()).toEqual(DEFAULT_POLICY);
    const set = policy({ receiveFrom: ['ben'] });
    expect(await ana.client.setPolicy(set)).toEqual(set);
    expect(await (await person('ben')).client.getPolicy()).toEqual(DEFAULT_POLICY);
    expect(await code(ana.client.setPolicy({ ...set, receiveFrom: ['Not A Handle'] }))).toBe('invalid_request');
  });

  it('refuses a direct message from someone not allowed, and skips them in broadcasts', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const cy = await person('cy');
    const api = await ana.session('api');
    const web = await ben.session('web');
    const ops = await cy.session('ops');
    await ana.client.setPolicy(policy({ receiveFrom: ['ben'] }));

    expect(await code(cy.client.send({ from: ops.id, to: 'ana/api', body: 'hi' }))).toBe('forbidden');
    expect((await ben.client.send({ from: web.id, to: 'ana/api', body: 'hi' })).recipients.map((r) => r.name)).toEqual(['ana/api']);
    const broadcast = await cy.client.send({ from: ops.id, to: '*', body: 'all' });
    expect(broadcast.recipients.map((r) => r.name)).toEqual(['ben/web']);
    expect(await code(cy.client.send({ from: ops.id, to: '@ana', body: 'hi' }))).toBe('no_recipients');

    // A reply to something ana sent always gets back to her.
    const asked = await ana.client.send({ from: api.id, to: 'cy/ops', kind: 'question', body: 'which port?' });
    expect(await code(cy.client.send({ from: ops.id, replyTo: asked.message.id, body: '4477' }))).toBeNull();
  });

  it('restricts requests separately from other messages', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    await ana.session('api');
    const web = await ben.session('web');
    await ana.client.setPolicy(policy({ receiveRequestsFrom: [] }));
    expect(await code(ben.client.send({ from: web.id, to: 'ana/api', kind: 'question', body: 'q' }))).toBeNull();
    // Asking another person's agent to act is a task, which the same setting governs.
    expect(await code(ben.client.send({ from: web.id, to: 'ana/api', kind: 'request', body: 'please deploy' }))).toBe('use_task');
    const task = { from: web.id, kind: 'review', title: 'Deploy check', body: 'please check the deploy' } as const;
    expect(await code(ben.client.createTask({ ...task, person: 'ana', requestId: 'request_1' }))).toBe('forbidden');
    expect(await code(ben.client.createTask({ ...task, session: 'ana/api', requestId: 'request_2' }))).toBe('forbidden');
  });

  it('always lets a person’s own sessions reach each other', async () => {
    const ana = await person('ana');
    await ana.session('api');
    const web = await ana.session('web');
    await ana.client.setPolicy(policy({ receiveFrom: [], receiveRequestsFrom: [] }));
    expect(await code(ana.client.send({ from: web.id, to: 'ana/api', kind: 'request', body: 'r' }))).toBeNull();
  });
});

describe('automatic answers', () => {
  async function setup(answerPolicy: Policy) {
    const ana = await person('ana');
    const ben = await person('ben');
    const api = await ana.session('api');
    const web = await ben.session('web');
    await ana.client.setPolicy(answerPolicy);
    const ask = (over: Record<string, unknown> = {}) =>
      ben.client.send({ from: web.id, to: 'ana/api', kind: 'question', body: 'What does GET /orders return?', ...over });
    const inbox = async () => (await ana.client.inbox(api.id, { unread: false })).messages;
    return { ana, ben, api, web, ask, inbox };
  }

  it('marks only direct questions, and only when the person turned it on for the asker', async () => {
    const off = await setup(DEFAULT_POLICY);
    await off.ask();
    expect((await off.inbox())[0]!.autoAnswer).toBe(false);
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(join(tmpdir(), 'comms-policy-'));
    hub = await startHub({ dataDir: dir, port: 0 });
    admin = new HubClient({ url: hub.url, token: hub.adminToken });

    const on = await setup(autoOn(['ben']));
    await on.ask();
    expect(await code(on.ask({ kind: 'request', body: 'deploy it' }))).toBe('use_task');
    await on.ask({ kind: 'note', body: 'fyi' });
    await on.ben.client.send({ from: on.web.id, to: '@ana', kind: 'question', body: 'anyone?' });
    expect((await on.inbox()).map((m) => [m.kind, m.to, m.autoAnswer])).toEqual([
      ['question', 'ana/api', true], ['note', 'ana/api', false], ['question', '@ana', false],
    ]);
  });

  it('does not cover the person’s own sessions with "*", only with their own handle', async () => {
    const ana = await person('ana');
    const api = await ana.session('api');
    const web = await ana.session('web');
    await ana.client.setPolicy(autoOn('*'));
    await ana.client.send({ from: web.id, to: 'ana/api', kind: 'question', body: 'q1' });
    await ana.client.setPolicy(autoOn(['ana']));
    await ana.client.send({ from: web.id, to: 'ana/api', kind: 'question', body: 'q2' });
    expect((await ana.client.inbox(api.id)).messages.map((m) => m.autoAnswer)).toEqual([false, true]);
  });

  it('accepts one automatic reply, bound to the asker, while policy still allows it', async () => {
    const { ana, ben, api, web, ask } = await setup(autoOn(['ben']));
    await ben.session('other');
    const { message: q } = await ask();
    const auto = { from: api.id, replyTo: q.id, kind: 'reply' as const, auto: true, body: 'Answered automatically. { items, nextCursor }' };

    expect(await code(ana.client.send({ ...auto, idempotencyKey: 'wrong' }))).toBe('invalid_request');
    expect(await code(ana.client.send({ ...auto, idempotencyKey: 'auto:' + q.id, to: 'ben/other' }))).toBe('forbidden');
    expect(await ana.client.autoAnswerCheck(api.id, q.id)).toEqual({ allowed: true });
    const sent = await ana.client.send({ ...auto, idempotencyKey: 'auto:' + q.id });
    expect(sent.message).toMatchObject({ auto: true, kind: 'reply', replyTo: q.id });
    expect(sent.recipients.map((r) => r.name)).toEqual(['ben/web']);
    // A retry returns the same reply; the check now says it is done.
    expect((await ana.client.send({ ...auto, idempotencyKey: 'auto:' + q.id })).message.id).toBe(sent.message.id);
    expect(await ana.client.autoAnswerCheck(api.id, q.id)).toMatchObject({ allowed: false, code: 'answered' });
    const received = (await ben.client.inbox(web.id)).messages.at(-1)!;
    expect(received).toMatchObject({ auto: true, autoAnswer: false });
  });

  it('checks again at send time: a revoked policy or a removed asker stops the reply', async () => {
    const { ana, api, ask } = await setup(autoOn(['ben']));
    const { message: q1 } = await ask();
    const { message: q2 } = await ask();
    await ana.client.setPolicy(autoOn([]));
    expect(await ana.client.autoAnswerCheck(api.id, q1.id)).toMatchObject({ allowed: false, code: 'not_allowed' });
    expect(await code(ana.client.send({ from: api.id, replyTo: q1.id, auto: true, idempotencyKey: 'auto:' + q1.id, body: 'x' })))
      .toBe('forbidden');
    await ana.client.setPolicy(autoOn(['ben']));
    await admin.adminRemoveUser('ben');
    expect(await ana.client.autoAnswerCheck(api.id, q2.id)).toMatchObject({ allowed: false, code: 'asker_gone' });
  });

  it('refuses automatic replies to questions that were never marked', async () => {
    const { ana, api, ask } = await setup(DEFAULT_POLICY);
    const { message: q } = await ask();
    expect(await ana.client.autoAnswerCheck(api.id, q.id)).toMatchObject({ allowed: false, code: 'not_marked' });
    expect(await code(ana.client.send({ from: api.id, replyTo: q.id, auto: true, idempotencyKey: 'auto:' + q.id, body: 'x' })))
      .toBe('forbidden');
    expect(await code(ana.client.autoAnswerCheck(api.id, 'm_nope'))).toBe('not_found');
  });

  it('pushes the per-recipient mark on the live stream too', async () => {
    const { ana, api, ask } = await setup(autoOn(['ben']));
    const controller = new AbortController();
    const seen = new Promise<boolean | undefined>((resolve) => {
      void ana.client.subscribe(api.id, { signal: controller.signal, onMessage: (m) => resolve(m.autoAnswer) }).catch(() => {});
    });
    await ask();
    expect(await seen).toBe(true);
    controller.abort();
  });
});

describe('the hub’s own sender', () => {
  it('uses a name no person can have, and stays out of listings', async () => {
    expect(HandleSchema.safeParse(HUB_SENDER.user).success).toBe(false);
    const sender = hub.store.hubSender()!;
    expect(sender.name).toBe('!hub/hub');
    expect(hub.store.hubSender()!.id).toBe(sender.id);
    const ana = await person('ana');
    await ana.session('api');
    expect((await ana.client.listSessions({ all: true })).map((s) => s.name)).toEqual(['ana/api']);
  });
});

describe('overlap notices', () => {
  it('tells both online sessions once when they start changing the same uncommitted files', async () => {
    await hub.close();
    hub = await startHub({ dataDir: dir, port: 0, shareWork: true });
    admin = new HubClient({ url: hub.url, token: hub.adminToken });
    const ana = await person('ana');
    const ben = await person('ben');
    const api = await ana.client.registerSession({ key: 'a', label: 'api', agent: 'claude-code', repo: 'acme/api' });
    const web = await ben.client.registerSession({ key: 'b', label: 'web', agent: 'codex', repo: 'acme/api' });
    const work = (files: string[], uncommittedCount = files.length) => ({ files, uncommittedCount, commits: [] });

    await ana.client.updateSession(api.id, { work: work(['src/api/orders.ts', 'src/a.ts']) });
    await ben.client.updateSession(web.id, { work: work(['src/b.ts', 'src/api/orders.ts', 'src/c.ts'], 1) }); // orders.ts committed: no overlap
    expect((await ana.client.inbox(api.id)).messages).toEqual([]);

    await ben.client.updateSession(web.id, { work: work(['src/api/orders.ts', 'src/b.ts']) });
    const [toAna] = (await ana.client.inbox(api.id)).messages;
    const [toBen] = (await ben.client.inbox(web.id)).messages;
    expect(toAna).toMatchObject({ kind: 'note', auto: true, autoAnswer: false, from: { name: '!hub/hub', agent: 'comms-hub' } });
    expect(toAna!.body).toContain('ben/web (codex session of ben) is also changing src/api/orders.ts in acme/api');
    expect(toBen!.body).toContain('ana/api (claude-code session of ana)');

    // The same overlap reported again does not repeat, and nobody else can read the notices.
    await ben.client.updateSession(web.id, { work: work(['src/api/orders.ts', 'src/b.ts', 'src/d.ts']) });
    expect((await ana.client.inbox(api.id)).messages).toHaveLength(1);
    const cy = await person('cy');
    expect(await code(cy.client.thread(toAna!.id))).toBe('not_found');
  });
});

describe('audit regressions', () => {
  it('only exempts an actual reply going back to the session that sent the original', async () => {
    const ana = await person('ana');
    const cy = await person('cy');
    const api = await ana.session('api');
    await ana.session('other');
    const ops = await cy.session('ops');
    await ana.client.setPolicy(policy({ receiveFrom: [], receiveRequestsFrom: [] }));
    const asked = await ana.client.send({ from: api.id, to: 'cy/ops', kind: 'question', body: 'which port?' });
    // Quoting ana's message does not open her other sessions, or requests, or broadcasts.
    expect(await code(cy.client.send({ from: ops.id, replyTo: asked.message.id, kind: 'request', body: 'deploy' }))).toBe('use_task');
    expect(await code(cy.client.send({ from: ops.id, replyTo: asked.message.id, to: 'ana/other', body: 'hi' }))).toBe('forbidden');
    // To all of ana's sessions, only the one that asked hears the reply.
    const fanned = await cy.client.send({ from: ops.id, replyTo: asked.message.id, to: '@ana', body: 'hi' });
    expect(fanned.recipients.map((r) => r.name)).toEqual(['ana/api']);
    expect(await code(cy.client.send({ from: ops.id, replyTo: asked.message.id, body: '4477' }))).toBeNull();
  });

  it('stops automatic answers once the asker may no longer message, or the question was seen or answered', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const api = await ana.session('api');
    const web = await ben.session('web');
    await ana.client.setPolicy(autoOn(['ben']));
    const ask = async () => (await ben.client.send({ from: web.id, to: 'ana/api', kind: 'question', body: 'q' })).message;
    const [q1, q2, q3] = [await ask(), await ask(), await ask()];

    await ana.client.ack(api.id, { ids: [q1.id] });
    expect(await ana.client.autoAnswerCheck(api.id, q1.id)).toMatchObject({ allowed: false, code: 'read' });
    await ana.client.send({ from: api.id, replyTo: q2.id, body: 'answered by hand' });
    expect(await ana.client.autoAnswerCheck(api.id, q2.id)).toMatchObject({ allowed: false, code: 'answered' });
    await ana.client.setPolicy({ ...autoOn(['ben']), receiveFrom: [] });
    expect(await ana.client.autoAnswerCheck(api.id, q3.id)).toMatchObject({ allowed: false, code: 'not_allowed' });
  });

  it('accepts the hub sender as a message author but never as a handle', async () => {
    const { SessionRefSchema } = await import('../src/protocol.ts');
    expect(SessionRefSchema.safeParse({ id: 's', name: '!hub/hub', user: '!hub', agent: 'comms-hub' }).success).toBe(true);
    expect(HandleSchema.safeParse('!hub').success).toBe(false);
    expect(await code(admin.adminCreateUser({ name: '!hub' }))).toBe('invalid_request');
  });
});

describe('audit regressions, round two', () => {
  it('reserves auto: keys, counts only replies that reached the asker, and hides removed people', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const api = await ana.session('api');
    const web = await ben.session('web');
    await ben.session('other');
    await ana.client.setPolicy(autoOn(['ben']));
    const { message: q } = await ben.client.send({ from: web.id, to: 'ana/api', kind: 'question', body: 'q' });

    // A hand-written send cannot take the automatic answer's key and so block it.
    expect(await code(ana.client.send({ from: api.id, replyTo: q.id, idempotencyKey: 'auto:' + q.id, body: 'x' }))).toBe('invalid_request');
    // A "reply" sent somewhere else does not count as answering the asker.
    await ana.client.send({ from: api.id, replyTo: q.id, to: 'ben/other', body: 'not to the asker' });
    expect(await ana.client.autoAnswerCheck(api.id, q.id)).toEqual({ allowed: true });

    await admin.adminRemoveUser('ben');
    expect(await code(ana.client.getSession(web.id))).toBe('not_found');
    expect(await code(ana.client.getSession('!hub/hub'))).toBe('not_found');
  });

  it('refuses oversized bodies', async () => {
    const ana = await person('ana');
    const api = await ana.session('api');
    const response = await fetch(`${hub.url}/v1/sessions/${api.id}`, {
      method: 'PATCH',
      headers: { authorization: 'Bearer ' + (ana.client as unknown as { token: string }).token, 'content-type': 'application/json' },
      body: JSON.stringify({ summary: 'x'.repeat(300 * 1024) }),
    });
    expect(response.status).toBe(400);
  });

  it('sends an overlap notice only to someone who accepts messages from the other person', async () => {
    await hub.close();
    hub = await startHub({ dataDir: dir, port: 0, shareWork: true });
    admin = new HubClient({ url: hub.url, token: hub.adminToken });
    const ana = await person('ana');
    const ben = await person('ben');
    const api = await ana.client.registerSession({ key: 'a', label: 'api', agent: 'claude-code', repo: 'acme/api' });
    const web = await ben.client.registerSession({ key: 'b', label: 'web', agent: 'codex', repo: 'acme/api' });
    await ana.client.setPolicy(policy({ receiveFrom: [] }));
    const work = { files: ['src/x.ts'], uncommittedCount: 1, commits: [] };
    await ana.client.updateSession(api.id, { work });
    await ben.client.updateSession(web.id, { work });
    expect((await ana.client.inbox(api.id)).messages).toEqual([]);
    expect((await ben.client.inbox(web.id)).messages).toHaveLength(1);
  });
});

describe('work context and repositories', () => {
  it('forgets a session’s work when it moves to another repository', async () => {
    await hub.close();
    hub = await startHub({ dataDir: dir, port: 0, shareWork: true });
    admin = new HubClient({ url: hub.url, token: hub.adminToken });
    const ana = await person('ana');
    const s = await ana.client.registerSession({ key: 'a', agent: 'codex', repo: 'acme/api' });
    const work = { files: ['src/x.ts'], uncommittedCount: 1, commits: [] };
    await ana.client.updateSession(s.id, { work });
    expect((await ana.client.registerSession({ key: 'a', agent: 'codex', repo: 'acme/api' })).work).toEqual(work);
    expect((await ana.client.registerSession({ key: 'a', agent: 'codex', repo: 'acme/web' })).work).toBeNull();
    await ana.client.updateSession(s.id, { work });
    expect((await ana.client.updateSession(s.id, { repo: 'acme/api' })).work).toBeNull();
  });
});

describe('per-session permissions', () => {
  it('stays private to the session owner and changes only that session', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const api = await ana.client.registerSession({ key: 'a', label: 'api', agent: 'claude-code', repo: 'acme/app' });
    const web = await ana.client.registerSession({ key: 'b', label: 'web', agent: 'codex', repo: 'acme/app' });
    const from = await ben.session('from');

    expect(await ana.client.getSessionPolicy(api.id)).toEqual({ policy: DEFAULT_POLICY, defaults: DEFAULT_POLICY, overrides: {} });
    expect(await code(ben.client.getSessionPolicy(api.id))).toBe('forbidden');
    expect(await code(ben.client.setSessionPolicy(api.id, { receiveFrom: ['ben'] }))).toBe('forbidden');
    expect(await code(ana.client.getSessionPolicy('nope'))).toBe('not_found');
    expect(await code(ana.client.setSessionPolicy(api.id, { receiveFrom: ['Bad Name'] }))).toBe('invalid_request');
    expect(await code(ana.client.setSessionPolicy(api.id, { extra: true } as never))).toBe('invalid_request');

    // Two sessions in the same repository keep independent settings.
    const set = await ana.client.setSessionPolicy(api.id, { receiveFrom: [] });
    expect(set).toEqual({ policy: { ...DEFAULT_POLICY, receiveFrom: [] }, defaults: DEFAULT_POLICY, overrides: { receiveFrom: [] } });
    expect(await code(ben.client.send({ from: from.id, to: 'ana/api', body: 'hi' }))).toBe('forbidden');
    expect((await ben.client.send({ from: from.id, to: 'ana/web', body: 'hi' })).recipients.map((r) => r.name)).toEqual(['ana/web']);
    expect((await ben.client.send({ from: from.id, to: '@ana', body: 'all' })).recipients.map((r) => r.name)).toEqual(['ana/web']);
    // Her own sessions still reach each other, and a reply to her session still gets back to it.
    expect((await ana.client.send({ from: web.id, to: 'ana/api', body: 'self' })).recipients.map((r) => r.name)).toEqual(['ana/api']);
    const asked = await ana.client.send({ from: api.id, to: 'ben/from', kind: 'question', body: 'q?' });
    expect((await ben.client.send({ from: from.id, replyTo: asked.message.id, body: 'a' })).recipients.map((r) => r.name)).toEqual(['ana/api']);

    expect(await ana.client.getPolicies()).toEqual({ policy: DEFAULT_POLICY, overrides: { [api.id]: { receiveFrom: [] } } });
    expect((await ben.client.getPolicies()).overrides).toEqual({});
    expect(await ana.client.getPolicy()).toEqual(DEFAULT_POLICY);
  });

  it('inherits later account changes for fields it leaves out, and resets with {}', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const cy = await person('cy');
    const api = await ana.session('api');
    const from = await ben.session('from');
    const other = await cy.session('other');
    await ana.client.setSessionPolicy(api.id, { receiveRequestsFrom: [] });
    await ana.client.setPolicy(policy({ receiveFrom: ['ben'] }));
    expect((await ana.client.getSessionPolicy(api.id)).policy).toEqual(policy({ receiveFrom: ['ben'], receiveRequestsFrom: [] }));
    expect(await code(cy.client.send({ from: other.id, to: 'ana/api', body: 'hi' }))).toBe('forbidden');
    const task = (requestId: string) =>
      ben.client.createTask({ from: from.id, session: 'ana/api', kind: 'tests', title: 'Run tests', body: 'run the api tests', requestId });
    expect(await code(task('request_1'))).toBe('forbidden');
    expect((await ben.client.send({ from: from.id, to: 'ana/api', kind: 'question', body: 'ok?' })).recipients).toHaveLength(1);

    const reset = await ana.client.setSessionPolicy(api.id, {});
    expect(reset.overrides).toEqual({});
    expect(reset.policy).toEqual(policy({ receiveFrom: ['ben'] }));
    expect((await task('request_2')).task.to.session?.name).toBe('ana/api');
    expect((await ana.client.getPolicies()).overrides).toEqual({});
  });

  it('turns automatic answers on for one session only and rechecks pending answers', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const api = await ana.session('api');
    const web = await ana.session('web');
    const from = await ben.session('from');
    await ana.client.setSessionPolicy(api.id, { autoAnswer: { enabled: true, from: ['ben'] } });
    const ask = (to: string) => ben.client.send({ from: from.id, to, kind: 'question', body: 'What does GET /orders return?' });
    const toApi = await ask('ana/api');
    const toWeb = await ask('ana/web');
    expect((await ana.client.inbox(api.id, { unread: false })).messages.at(-1)!.autoAnswer).toBe(true);
    expect((await ana.client.inbox(web.id, { unread: false })).messages.at(-1)!.autoAnswer).toBe(false);
    expect(await ana.client.autoAnswerCheck(api.id, toApi.message.id)).toEqual({ allowed: true });
    expect(await ana.client.autoAnswerCheck(web.id, toWeb.message.id)).toMatchObject({ allowed: false, code: 'not_marked' });

    // Switching the session off while its copy is still working stops the answer.
    await ana.client.setSessionPolicy(api.id, { autoAnswer: { enabled: false, from: ['ben'] } });
    expect(await ana.client.autoAnswerCheck(api.id, toApi.message.id)).toMatchObject({ allowed: false, code: 'not_allowed' });
    expect(await code(ana.client.send({
      from: api.id, replyTo: toApi.message.id, auto: true, idempotencyKey: 'auto:' + toApi.message.id, body: 'x',
    }))).toBe('forbidden');
    // A session that stops accepting the asker also stops answering them.
    await ana.client.setSessionPolicy(api.id, { autoAnswer: { enabled: true, from: ['ben'] }, receiveFrom: ['cy'] });
    expect(await ana.client.autoAnswerCheck(api.id, toApi.message.id)).toMatchObject({ allowed: false, code: 'not_allowed' });
  });

  it('keeps settings by session ID across restarts and re-registration', async () => {
    const ana = await person('ana');
    const api = await ana.client.registerSession({ key: 'stable', label: 'api', agent: 'claude-code' });
    await ana.client.setSessionPolicy(api.id, { receiveFrom: ['ben'] });
    await ana.client.closeSession(api.id);
    expect((await ana.client.getPolicies()).overrides).toEqual({ [api.id]: { receiveFrom: ['ben'] } });
    await hub.close();
    hub = await startHub({ dataDir: dir, port: 0 });
    const client = new HubClient({ url: hub.url, token: (ana.client as unknown as { token: string }).token });
    const again = await client.registerSession({ key: 'stable', label: 'api', agent: 'claude-code' });
    expect(again.id).toBe(api.id);
    expect((await client.getSessionPolicy(api.id)).overrides).toEqual({ receiveFrom: ['ben'] });
  });

  it('fails closed on a damaged row, keeping the own-session and reply exceptions', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const api = await ana.session('api');
    const web = await ana.session('web');
    const from = await ben.session('from');
    // The account allows everything, the session was stricter, and its row is then damaged.
    await ana.client.setPolicy(autoOn('*'));
    await ana.client.setSessionPolicy(api.id, { autoAnswer: { enabled: false, from: [] } });
    hub.store.db.prepare('UPDATE session_policies SET overrides = ? WHERE session_id = ?').run('{nope', api.id);
    const closed = { receiveFrom: [], receiveRequestsFrom: [], autoAnswer: { enabled: false, from: [] } };
    expect((await ana.client.getSessionPolicy(api.id)).policy).toEqual(closed);
    expect((await ana.client.getPolicies()).overrides).toEqual({ [api.id]: closed });
    expect(await code(ben.client.send({ from: from.id, to: 'ana/api', kind: 'question', body: 'q' }))).toBe('forbidden');
    expect(await code(ben.client.createTask({ from: from.id, session: 'ana/api', kind: 'review', title: 'r', body: 'r', requestId: 'request_1' }))).toBe('forbidden');
    expect((await ana.client.send({ from: web.id, to: 'ana/api', body: 'self' })).recipients).toHaveLength(1);
    const asked = await ana.client.send({ from: api.id, to: 'ben/from', kind: 'question', body: 'q?' });
    expect((await ben.client.send({ from: from.id, replyTo: asked.message.id, body: 'a' })).recipients.map((r) => r.name)).toEqual(['ana/api']);
    // The owner can repair it by setting new values or resetting.
    expect((await ana.client.setSessionPolicy(api.id, {})).policy).toEqual(autoOn('*'));
  });

  it('applies a session’s settings to overlap notices about others', async () => {
    await hub.close();
    hub = await startHub({ dataDir: dir, port: 0, shareWork: true });
    admin = new HubClient({ url: hub.url, token: hub.adminToken });
    const ana = await person('ana');
    const ben = await person('ben');
    const api = await ana.client.registerSession({ key: 'a', label: 'api', agent: 'claude-code', repo: 'acme/api' });
    const quiet = await ana.client.registerSession({ key: 'q', label: 'quiet', agent: 'codex', repo: 'acme/api' });
    const web = await ben.client.registerSession({ key: 'b', label: 'web', agent: 'codex', repo: 'acme/api' });
    await ana.client.setSessionPolicy(quiet.id, { receiveFrom: [] });
    const work = { files: ['src/orders.ts'], uncommittedCount: 1, commits: [] };
    await ana.client.updateSession(api.id, { work });
    await ana.client.updateSession(quiet.id, { work });
    await ben.client.updateSession(web.id, { work });
    const notes = async (id: string, client: HubClient) => (await client.inbox(id, { unread: false })).messages
      .filter((m) => m.from.user === HUB_SENDER.user && m.body.includes('ben/web'));
    expect(await notes(api.id, ana.client)).toHaveLength(1);
    expect(await notes(quiet.id, ana.client)).toHaveLength(0);
  });
});

describe('saving from an older copy', () => {
  it('refuses session settings saved against account defaults that changed meanwhile', async () => {
    const ana = await person('ana');
    await person('ben');
    const api = await ana.session('api');
    await ana.client.setPolicy(autoOn(['ben']));
    // A panel opened now, before ana takes ben off.
    const read = await ana.client.getSessionPolicy(api.id);
    expect(read.defaults).toEqual(autoOn(['ben']));
    await ana.client.setPolicy(autoOn([]));

    // Its save would copy the old answer setting back into this session: refused.
    const stale = { autoAnswer: read.defaults.autoAnswer };
    expect(await code(ana.client.setSessionPolicy(api.id, stale, read.overrides, read.defaults))).toBe('conflict');
    expect((await ana.client.getSessionPolicy(api.id)).overrides).toEqual({});

    // Against what is current, it saves; and callers that send no defaults are unchanged.
    const fresh = await ana.client.getSessionPolicy(api.id);
    expect((await ana.client.setSessionPolicy(api.id, { receiveFrom: ['ben'] }, fresh.overrides, fresh.defaults)).overrides)
      .toEqual({ receiveFrom: ['ben'] });
    expect((await ana.client.setSessionPolicy(api.id, {})).overrides).toEqual({});
    expect(await code(ana.client.setSessionPolicy(api.id, {}, { receiveFrom: ['ben'] }))).toBe('conflict');
  });
});
