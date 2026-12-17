import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HubClient, HubRequestError } from '../src/client.ts';
import { startHub } from '../src/hub/server.ts';
import type { RunningHub } from '../src/hub/server.ts';
import { DEFAULT_POLICY } from '../src/protocol.ts';
import type { Policy, Session } from '../src/protocol.ts';

let hub: RunningHub;
let dir: string;
let admin: HubClient;

async function person(name: string) {
  const { token } = await admin.adminCreateUser({ name });
  const client = new HubClient({ url: hub.url, token });
  const session = (label: string, agent = 'claude-code'): Promise<Session> => client.registerSession({ key: label, label, agent });
  return { client, session };
}

async function code(promise: Promise<unknown>): Promise<string | null> {
  return promise.then(() => null, (e: unknown) => (e instanceof HubRequestError ? e.code : String(e)));
}

const policy = (over: Partial<Policy>): Policy => ({ ...DEFAULT_POLICY, ...over });
/** Sessions made in the same millisecond tie on age; the reminder rule then falls back to their random ids. */
const tick = () => new Promise((r) => setTimeout(r, 3));
const answers = (from: Policy['autoAnswer']['from'], routed?: boolean): Policy =>
  policy({ autoAnswer: { enabled: true, from, ...(routed === undefined ? {} : { routed }) } });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'comms-ambient-'));
  hub = await startHub({ dataDir: dir, port: 0 });
  admin = new HubClient({ url: hub.url, token: hub.adminToken });
});

afterEach(async () => {
  await hub.close();
  rmSync(dir, { recursive: true, force: true });
});

/** ben asks ana, through tell; ana has one agent session, so it is routed there. */
async function setup(anaPolicy: Policy) {
  const ana = await person('ana');
  const ben = await person('ben');
  const api = await ana.session('api');
  const web = await ben.session('web');
  await ana.client.setPolicy(anaPolicy);
  const ask = async (body = 'Which port does the API use?') => {
    const { tell } = await ben.client.tell({ from: web.id, person: 'ana', kind: 'question', body });
    return tell.messageId!;
  };
  const inbox = async () => (await ana.client.inbox(api.id, { unread: false })).messages;
  return { ana, ben, api, web, ask, inbox };
}

describe('background answers to routed questions', () => {
  it('are marked only when the person turned on routed answers, and stay checked until the answer goes', async () => {
    const { ana, ben, api, web, ask, inbox } = await setup(answers(['ben'], true));
    const id = await ask();
    const [question] = await inbox();
    expect(question).toMatchObject({ id, routed: true, autoAnswer: true, background: true });
    expect(await ana.client.autoAnswerCheck(api.id, id)).toEqual({ allowed: true });

    // The answer is quiet too, all the way back to the asker, and comes from this very session.
    const { message: answer } = await ana.client.send({ from: api.id, replyTo: id, body: '4477', auto: true, idempotencyKey: `auto:${id}` });
    expect(answer).toMatchObject({ passive: true, auto: true, kind: 'reply', from: { id: api.id }, replyTo: id });
    const [back] = (await ben.client.inbox(web.id)).messages;
    expect(back).toMatchObject({ id: answer.id, passive: true, autoAnswer: false });
    expect(back!.background).toBeUndefined();
    expect(await ana.client.autoAnswerCheck(api.id, id)).toMatchObject({ allowed: false, code: 'answered' });
  });

  it('are never marked without routed:true, nor for notes, and a later change of mind stops them', async () => {
    const off = await setup(answers(['ben']));
    const id = await off.ask();
    expect((await off.inbox())[0]).toMatchObject({ autoAnswer: false });
    expect((await off.inbox())[0]!.background).toBeUndefined();
    expect(await off.ana.client.autoAnswerCheck(off.api.id, id)).toMatchObject({ allowed: false, code: 'not_marked' });
    await off.ben.client.tell({ from: off.web.id, person: 'ana', kind: 'note', body: 'fyi' });
    await off.ana.client.setPolicy(answers(['ben'], true));
    expect((await off.inbox()).map((m) => m.autoAnswer)).toEqual([false, false]);

    // Marked when delivered, then turned off: checked again, and refused.
    const later = await off.ask('And the staging port?');
    expect((await off.inbox()).at(-1)).toMatchObject({ id: later, background: true });
    await off.ana.client.setPolicy(answers(['ben'], false));
    expect(await off.ana.client.autoAnswerCheck(off.api.id, later)).toMatchObject({ allowed: false, code: 'not_allowed' });
    expect(await code(off.ana.client.send({ from: off.api.id, replyTo: later, body: 'x', auto: true, idempotencyKey: `auto:${later}` })))
      .toBe('forbidden');
  });

  it('follow every direct rule too: the asker must be allowed and still reach the person', async () => {
    const { ana, api, ask, inbox } = await setup(answers(['cy'], true));
    const id = await ask();
    expect((await inbox())[0]).toMatchObject({ autoAnswer: false });
    expect(await ana.client.autoAnswerCheck(api.id, id)).toMatchObject({ code: 'not_marked' });

    // A session override replaces autoAnswer whole: without routed there, it is off for that session.
    await ana.client.setPolicy(answers(['ben'], true));
    await ana.client.setSessionPolicy(api.id, { autoAnswer: { enabled: true, from: ['ben'] } });
    await ask('Second question?');
    expect((await inbox()).at(-1)).toMatchObject({ autoAnswer: false });
  });

  it('never treats an older routed delivery as answerable, whatever its row says', async () => {
    const { ana, api, ask, inbox } = await setup(answers(['ben'], true));
    await ana.client.setPolicy(answers(['ben'], false));
    const id = await ask();
    const seq = (await inbox())[0]!.seq;
    // As a hub from before background answers left it: marked, but not for the background.
    hub.store.db.prepare('UPDATE deliveries SET auto_answer = 1, background = 0 WHERE session_id = ? AND message_seq = ?').run(api.id, seq);
    await ana.client.setPolicy(answers(['ben'], true));
    expect((await inbox())[0]).toMatchObject({ autoAnswer: false });
    expect(await ana.client.autoAnswerCheck(api.id, id)).toMatchObject({ allowed: false, code: 'not_marked' });
  });
});

describe('quiet conversations', () => {
  it('make every answer in a routed conversation passive, and nothing else', async () => {
    const { ana, ben, api, web, ask } = await setup(DEFAULT_POLICY);
    const id = await ask();
    const reply = (await ana.client.send({ from: api.id, replyTo: id, body: 'Port 4477.' })).message;
    expect(reply.passive).toBe(true);
    const followUp = (await ben.client.send({ from: web.id, replyTo: reply.id, kind: 'question', body: 'And TLS?' })).message;
    expect(followUp).toMatchObject({ passive: true, kind: 'question', thread: reply.thread });
    // Even with another address, an answer in the conversation stays quiet.
    const aside = (await ana.client.send({ from: api.id, replyTo: followUp.id, to: 'ben/web', body: 'Yes.' })).message;
    expect(aside.passive).toBe(true);

    // A fresh message is never passive, and a sender cannot make it so.
    const plain = (await ben.client.send({ from: web.id, to: 'ana/api', body: 'hi', passive: true } as never)).message;
    expect(plain.passive).toBeUndefined();
    const normalReply = (await ana.client.send({ from: api.id, replyTo: plain.id, body: 'hey' })).message;
    expect(normalReply.passive).toBeUndefined();
    expect((await ben.client.inbox(web.id, { unread: false })).messages.find((m) => m.id === followUp.id)).toBeUndefined();
    expect((await ana.client.inbox(api.id, { unread: false })).messages.find((m) => m.id === followUp.id)).toMatchObject({ passive: true });
  });

  it('answer a passive question in the background only under routed:true, and only sent to one session', async () => {
    const { ana, ben, api, web, ask } = await setup(answers(['ben']));
    const id = await ask();
    const reply = (await ana.client.send({ from: api.id, replyTo: id, kind: 'question', body: 'Which environment?' })).message;
    const answerBack = async (to?: string) => (await ben.client.send({
      from: web.id, replyTo: reply.id, kind: 'question', body: 'Is there a staging one?', ...(to ? { to } : {}),
    })).message;

    // Direct answers are on for ben, but a quiet question never goes through that path.
    const q1 = await answerBack();
    expect((await ana.client.inbox(api.id, { unread: false })).messages.find((m) => m.id === q1.id)).toMatchObject({ autoAnswer: false });

    await ana.client.setPolicy(answers(['ben'], true));
    const q2 = await answerBack();
    expect((await ana.client.inbox(api.id, { unread: false })).messages.find((m) => m.id === q2.id))
      .toMatchObject({ passive: true, autoAnswer: true, background: true });
    expect(await ana.client.autoAnswerCheck(api.id, q2.id)).toEqual({ allowed: true });

    // To the person's every session, one of which was never part of it: an ordinary
    // group message, not quiet, and group messages are never answered automatically.
    await ana.session('ops');
    const q3 = await answerBack('@ana');
    expect(q3.passive).toBeUndefined();
    for (const m of (await ana.client.inbox(api.id, { unread: false })).messages.filter((x) => x.id === q3.id)) {
      expect(m).toMatchObject({ autoAnswer: false });
    }
    expect(await ana.client.autoAnswerCheck(api.id, q3.id)).toMatchObject({ allowed: false, code: 'not_marked' });
  });
});

describe('attention', () => {
  it('counts unread and quiet mail for the session only, with a version that moves only when they do', async () => {
    const { ana, ben, api, web, ask } = await setup(DEFAULT_POLICY);
    const empty = await ana.client.attention(api.id);
    expect(empty).toMatchObject({ unread: 0, quiet: 0, tasks: 0, pending: 0 });
    expect(empty.version).toMatch(/^[0-9a-f]{16}$/);

    await ask();
    await ben.client.send({ from: web.id, to: 'ana/api', body: 'plain' });
    const two = await ana.client.attention(api.id);
    expect(two).toMatchObject({ unread: 2, quiet: 1 });
    expect(two.version).not.toBe(empty.version);
    // Heartbeats and time do not move it.
    const beat = await ana.client.heartbeat(api.id, { attention: true });
    expect(beat.attention).toEqual(two);
    expect((await ana.client.heartbeat(api.id)).attention).toBeUndefined();
    expect(await ana.client.attention(api.id)).toEqual(two);

    await ana.client.ack(api.id, { upTo: (await ana.client.inbox(api.id)).cursor });
    expect((await ana.client.attention(api.id)).version).not.toBe(two.version);
    expect(await code(ben.client.attention(api.id))).toBe('forbidden');
    expect(await code(ana.client.attention('s_nope'))).toBe('not_found');
  });

  it('leaves out another person’s old requests and is not a heartbeat', async () => {
    const { ana, api, web } = await setup(DEFAULT_POLICY);
    const from = hub.store.getSession(web.id)!;
    hub.store.addMessage({ from, to: 'ana/api', kind: 'request', body: 'old', replyTo: null, recipients: [hub.store.getSession(api.id)!] });
    expect((await ana.client.attention(api.id)).unread).toBe(0);
    const seen = hub.store.getSession(api.id)!.lastSeenAt;
    await new Promise((r) => setTimeout(r, 5));
    await ana.client.attention(api.id);
    expect(hub.store.getSession(api.id)!.lastSeenAt).toBe(seen);
  });

  it('names one session to mention tasks and waiting tells: the chosen one, else the oldest eligible', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const first = await ana.session('first');
    await tick();
    const second = await ana.session('second');
    const web = await ben.session('web');
    const owner = new HubClient({ url: hub.url, token: (await ana.client.claimOwnerKey()).ownerKey });
    let n = 0;
    const propose = (over: Record<string, unknown> = {}) => ben.client.createTask({
      from: web.id, person: 'ana', kind: 'review', title: 'Review', body: 'Please review.', requestId: `request_${++n}xxxxxx`, ...over,
    } as never);

    // Two equal sessions: the hub picks neither, so the oldest mentions it.
    const unassigned = (await propose()).task;
    expect((await owner.ownerTask(unassigned.id)).to.session).toBeNull();
    expect((await ana.client.attention(first.id)).tasks).toBe(1);
    expect((await ana.client.attention(second.id)).tasks).toBe(0);

    // A task for a named session is mentioned there, and only there.
    await propose({ person: undefined, session: 'ana/second' });
    expect((await ana.client.attention(second.id)).tasks).toBe(1);
    expect((await ana.client.attention(first.id)).tasks).toBe(1);

    // Waiting tells: the same single reminder, a count only.
    await ben.client.tell({ from: web.id, person: 'ana', body: 'the build is red' });
    const a = await ana.client.attention(first.id);
    expect(a).toMatchObject({ pending: 1, tasks: 1 });
    expect((await ana.client.attention(second.id)).pending).toBe(0);
    expect(JSON.stringify(a)).not.toContain('build');

    // Put off for later, or declined: no longer mentioned, and the version moves.
    await owner.laterTask(unassigned.id, { expectedRevision: 1, until: new Date(Date.now() + 3_600_000).toISOString() });
    const b = await ana.client.attention(first.id);
    expect(b.tasks).toBe(0);
    expect(b.version).not.toBe(a.version);

    // Someone no longer allowed is not mentioned at all.
    await ana.client.setPolicy(policy({ receiveFrom: [] }));
    expect(await ana.client.attention(first.id)).toMatchObject({ pending: 0, tasks: 0 });
    expect((await ana.client.attention(second.id)).tasks).toBe(0);
  });
});

describe('audit follow-ups', () => {
  it('requires the account, not only the session, to take messages from the asker', async () => {
    const { ana, ben, api, web, ask, inbox } = await setup(answers(['ben'], true));
    const id = await ask();
    expect((await inbox())[0]).toMatchObject({ background: true });
    // The session would take ben, the account no longer does: no background answer.
    await ana.client.setSessionPolicy(api.id, { receiveFrom: '*' });
    await ana.client.setPolicy({ ...answers(['ben'], true), receiveFrom: [] });
    expect(await ana.client.autoAnswerCheck(api.id, id)).toMatchObject({ allowed: false, code: 'not_allowed' });
    expect(await code(ana.client.send({ from: api.id, replyTo: id, body: 'x', auto: true, idempotencyKey: `auto:${id}` }))).toBe('forbidden');

    // A quiet follow-up ben can still send in that conversation is not marked either.
    const reply = (await ana.client.send({ from: api.id, replyTo: id, kind: 'question', body: 'Which one?' })).message;
    const followUp = (await ben.client.send({ from: web.id, replyTo: reply.id, kind: 'question', body: 'Prod?' })).message;
    expect((await inbox()).find((m) => m.id === followUp.id)).toMatchObject({ passive: true, autoAnswer: false });
  });

  it('moves a task reminder off a session that no longer takes requests from the sender', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const first = await ana.session('first');
    await tick();
    const second = await ana.session('second');
    const web = await ben.session('web');
    await ben.client.createTask({
      from: web.id, session: 'ana/second', kind: 'review', title: 'Review', body: 'Please review.', requestId: 'request_review_1',
    });
    expect((await ana.client.attention(second.id)).tasks).toBe(1);
    const before = await ana.client.attention(first.id);
    await ana.client.setSessionPolicy(second.id, { receiveRequestsFrom: [] });
    expect((await ana.client.attention(second.id)).tasks).toBe(0);
    const after = await ana.client.attention(first.id);
    expect(after.tasks).toBe(1);
    expect(after.reviewVersion).not.toBe(before.reviewVersion);
  });

  it('keeps reviewVersion still while mail comes and goes', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const api = await ana.session('api');
    await tick();
    await ana.session('ops');
    const web = await ben.session('web');
    // Two equally good sessions: it waits for ana to choose.
    expect((await ben.client.tell({ from: web.id, person: 'ana', body: 'waiting one' })).tell.status).toBe('queued');
    const a = await ana.client.attention(api.id);
    expect(a.pending).toBe(1);
    await ben.client.send({ from: web.id, to: 'ana/api', body: 'mail' });
    const b = await ana.client.attention(api.id);
    expect(b.version).not.toBe(a.version);
    expect(b.reviewVersion).toBe(a.reviewVersion);
  });

  it('makes earlier answers in routed conversations quiet once, on upgrade, and never answerable in the background', async () => {
    const { ana, ben, api, web, ask } = await setup(answers(['ben'], true));
    const id = await ask();
    const reply = (await ana.client.send({ from: api.id, replyTo: id, kind: 'question', body: 'Which one?' })).message;
    const followUp = (await ben.client.send({ from: web.id, replyTo: reply.id, kind: 'question', body: 'Prod?' })).message;
    const unrelated = (await ben.client.send({ from: web.id, to: 'ana/api', kind: 'question', body: 'Lunch?' })).message;
    await hub.close();

    // As a hub from before quiet conversations: no passive column, and an old direct mark on the follow-up.
    const db = new DatabaseSync(join(dir, 'hub.db'));
    db.exec('ALTER TABLE deliveries DROP COLUMN background');
    db.exec('ALTER TABLE messages DROP COLUMN passive');
    db.prepare('UPDATE deliveries SET auto_answer = 1 WHERE message_seq = ?').run(followUp.seq);
    db.close();

    hub = await startHub({ dataDir: dir, port: 0 });
    const client = new HubClient({ url: hub.url, token: (ana.client as unknown as { token: string }).token });
    const messages = (await client.inbox(api.id, { unread: false })).messages;
    expect(messages.find((m) => m.id === followUp.id)).toMatchObject({ passive: true, autoAnswer: false });
    expect(messages.find((m) => m.id === unrelated.id)!.passive).toBeUndefined();
    expect(await client.autoAnswerCheck(api.id, followUp.id)).toMatchObject({ allowed: false, code: 'not_marked' });
    const rows = hub.store.db.prepare('SELECT COUNT(*) AS n FROM deliveries WHERE background = 1').get() as { n: number };
    expect(Number(rows.n)).toBe(0);
  });
});

describe('hub audit follow-ups', () => {
  it('keeps a conversation quiet only for those who were part of it', async () => {
    const { ben, web, ask } = await setup(DEFAULT_POLICY);
    const cy = await person('cy');
    const desk = await cy.session('desk');
    await cy.client.setPolicy(answers(['ben'], true));
    const id = await ask();
    // ben hangs a question for cy on his routed conversation with ana: cy never saw it.
    const sent = (await ben.client.send({ from: web.id, replyTo: id, to: desk.id, kind: 'question', body: 'Are you around?' })).message;
    expect(sent.passive).toBeUndefined();
    const [got] = (await cy.client.inbox(desk.id)).messages;
    // An ordinary direct question: cy's direct rules apply, and it is not hidden as quiet.
    expect(got).toMatchObject({ id: sent.id, autoAnswer: true });
    expect(got!.passive).toBeUndefined();
    expect(got!.background).toBeUndefined();
  });

  it('finishes a partly done upgrade on the next start', async () => {
    const { ana, api, ask } = await setup(answers(['ben'], true));
    await ask();
    await hub.close();
    const db = new DatabaseSync(join(dir, 'hub.db'));
    db.exec('ALTER TABLE deliveries DROP COLUMN background');
    db.close();
    hub = await startHub({ dataDir: dir, port: 0 });
    const client = new HubClient({ url: hub.url, token: (ana.client as unknown as { token: string }).token });
    const [question] = (await client.inbox(api.id, { unread: false })).messages;
    // The column is back, unmarked: the old routed question is not answerable in the background.
    expect(question).toMatchObject({ routed: true, autoAnswer: false });
  });
});

describe('one background attempt per question', () => {
  it('claims atomically, finishes without a retry, and remembers across restarts', async () => {
    const { ana, api, ask } = await setup(answers(['ben'], true));
    const id = await ask();
    const check = (attempt?: 'claim' | 'finish') => ana.client.autoAnswerCheck(api.id, id, undefined, attempt);
    expect(await check()).toEqual({ allowed: true });
    expect(await check('claim')).toEqual({ allowed: true });
    expect(await check('claim')).toMatchObject({ allowed: false, code: 'attempted' });
    // A plain check, as older clients make, records nothing and is unchanged.
    expect(await check()).toEqual({ allowed: true });
    expect(await check('finish')).toMatchObject({ allowed: false, code: 'attempted' });
    expect(await check('claim')).toMatchObject({ allowed: false, code: 'attempted' });

    await hub.close();
    hub = await startHub({ dataDir: dir, port: 0 });
    const again = new HubClient({ url: hub.url, token: (ana.client as unknown as { token: string }).token });
    expect(await again.autoAnswerCheck(api.id, id, undefined, 'claim')).toMatchObject({ allowed: false, code: 'attempted' });
  });

  it('records nothing when the question may not be answered', async () => {
    const { ana, api, ask } = await setup(answers(['ben']));
    const id = await ask();
    expect(await ana.client.autoAnswerCheck(api.id, id, undefined, 'claim')).toMatchObject({ allowed: false, code: 'not_marked' });
    const rows = hub.store.db.prepare('SELECT COUNT(*) AS n FROM auto_attempts').get() as { n: number };
    expect(Number(rows.n)).toBe(0);
  });

  it('keeps a question being answered out of mailSeq, and counts one returned unanswered once', async () => {
    const { ana, ben, api, web, ask } = await setup(answers(['ben'], true));
    const first = await ask('First?');
    const firstSeq = (await ana.client.inbox(api.id)).messages[0]!.seq;
    expect(await ana.client.attention(api.id)).toMatchObject({ mailSeq: firstSeq, returnedSeq: 0 });

    await ana.client.autoAnswerCheck(api.id, first, undefined, 'claim');
    expect((await ana.client.attention(api.id)).mailSeq).toBe(0);
    // A newer message is announced meanwhile.
    await ben.client.send({ from: web.id, to: 'ana/api', body: 'unrelated' });
    const meanwhile = await ana.client.attention(api.id);
    expect(meanwhile.mailSeq).toBeGreaterThan(firstSeq);

    // The copy gives the question back unanswered: returnedSeq moves, mailSeq does not go back.
    await ana.client.autoAnswerCheck(api.id, first, undefined, 'finish');
    const back = await ana.client.attention(api.id);
    expect(back.returnedSeq).toBeGreaterThan(0);
    expect(back.mailSeq).toBe(meanwhile.mailSeq);
    expect(await ana.client.attention(api.id)).toEqual(back);
    // Raw counts are untouched by any of it.
    expect(back).toMatchObject({ unread: 2 });

    // A second question given back later moves it again; reading them clears it.
    const second = await ask('Second?');
    await ana.client.autoAnswerCheck(api.id, second, undefined, 'claim');
    await ana.client.autoAnswerCheck(api.id, second, undefined, 'finish');
    const later = await ana.client.attention(api.id);
    expect(later.returnedSeq).toBeGreaterThan(back.returnedSeq!);
    await ana.client.ack(api.id, { ids: [first, second] });
    expect((await ana.client.attention(api.id)).returnedSeq).toBe(0);
  });

  it('brings a question back into mailSeq when a claim was never finished', async () => {
    const { ana, api, ask } = await setup(answers(['ben'], true));
    const id = await ask();
    await ana.client.autoAnswerCheck(api.id, id, undefined, 'claim');
    expect((await ana.client.attention(api.id)).mailSeq).toBe(0);
    hub.store.db.prepare('UPDATE auto_attempts SET claimed_at = ?').run(new Date(Date.now() - 181_000).toISOString());
    const after = await ana.client.attention(api.id);
    expect(after.mailSeq).toBeGreaterThan(0);
    // Given back by timing out: mentioned once, like a finish.
    expect(after.returnedSeq).toBeGreaterThan(0);
    expect(await ana.client.attention(api.id)).toEqual(after);
    // Still only one attempt.
    expect(await ana.client.autoAnswerCheck(api.id, id, undefined, 'claim')).toMatchObject({ code: 'attempted' });
  });

  it('does not count a question the session answered as returned', async () => {
    const { ana, api, ask } = await setup(answers(['ben'], true));
    const id = await ask();
    await ana.client.autoAnswerCheck(api.id, id, undefined, 'claim');
    await ana.client.send({ from: api.id, replyTo: id, body: '4477', auto: true, idempotencyKey: `auto:${id}` });
    // Answered and not yet read: nothing to announce, before or after the finish.
    expect(await ana.client.attention(api.id)).toMatchObject({ mailSeq: 0, returnedSeq: 0, unread: 1 });
    await ana.client.autoAnswerCheck(api.id, id, undefined, 'finish');
    expect(await ana.client.attention(api.id)).toMatchObject({ mailSeq: 0, returnedSeq: 0, unread: 1 });
  });
});

describe('a crashed copy on an older question', () => {
  it('is mentioned once after newer mail was announced', async () => {
    const { ana, ben, api, web, ask } = await setup(answers(['ben'], true));
    const old = await ask('Old question?');
    await ana.client.autoAnswerCheck(api.id, old, undefined, 'claim');
    await ben.client.send({ from: web.id, to: 'ana/api', body: 'newer' });
    const announced = await ana.client.attention(api.id);
    expect(announced.returnedSeq).toBe(0);
    // The copy never finishes; its claim runs out.
    hub.store.db.prepare('UPDATE auto_attempts SET claimed_at = ?').run(new Date(Date.now() - 181_000).toISOString());
    const back = await ana.client.attention(api.id);
    expect(back.mailSeq).toBe(announced.mailSeq);
    expect(back.returnedSeq).toBeGreaterThan(0);
    // Two finishes in the same millisecond still each move it.
    const a = await ask('A?');
    const b = await ask('B?');
    for (const id of [a, b]) await ana.client.autoAnswerCheck(api.id, id, undefined, 'claim');
    await ana.client.autoAnswerCheck(api.id, a, undefined, 'finish');
    const one = (await ana.client.attention(api.id)).returnedSeq!;
    await ana.client.autoAnswerCheck(api.id, b, undefined, 'finish');
    expect((await ana.client.attention(api.id)).returnedSeq!).toBeGreaterThan(one);
  });
});

describe('what counts as answered', () => {
  it('is only a reply that reached the asker, as for automatic answers', async () => {
    const { ana, api, ask } = await setup(answers(['ben'], true));
    const id = await ask();
    const ops = await ana.session('ops');
    await ana.client.autoAnswerCheck(api.id, id, undefined, 'claim');
    // A reply in the thread, sent to another session only: the question is still open.
    await ana.client.send({ from: api.id, replyTo: id, to: ops.id, body: 'noting this' });
    await ana.client.autoAnswerCheck(api.id, id, undefined, 'finish');
    const open = await ana.client.attention(api.id);
    expect(open.mailSeq).toBeGreaterThan(0);
    expect(open.returnedSeq).toBeGreaterThan(0);
  });
});

describe('a task put off for later', () => {
  it('reads as new when it comes back, even if nobody asked while it was away', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const api = await ana.session('api');
    const web = await ben.session('web');
    const owner = new HubClient({ url: hub.url, token: (await ana.client.claimOwnerKey()).ownerKey });
    const { task } = await ben.client.createTask({
      from: web.id, person: 'ana', kind: 'review', title: 'Review', body: 'Please review.', requestId: 'request_later_1',
    });
    const before = await ana.client.attention(api.id);
    expect(before.tasks).toBe(1);
    await owner.laterTask(task.id, { expectedRevision: task.revision, until: new Date(Date.now() + 60_000).toISOString() });
    // No prompt arrives while it is away; then its time passes.
    hub.store.db.prepare('UPDATE tasks SET later_until = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), task.id);
    const after = await ana.client.attention(api.id);
    expect(after.tasks).toBe(1);
    expect(after.reviewVersion).not.toBe(before.reviewVersion);
    expect(await ana.client.attention(api.id)).toEqual(after);
  });
});
