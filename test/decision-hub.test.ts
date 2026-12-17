import { mkdtempSync, rmSync } from 'node:fs';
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
  const owner = async () => new HubClient({ url: hub.url, token: (await client.claimOwnerKey()).ownerKey });
  return { client, session, owner };
}

async function code(promise: Promise<unknown>): Promise<string | null> {
  return promise.then(() => null, (e: unknown) => (e instanceof HubRequestError ? e.code : String(e)));
}

const policy = (over: Partial<Policy>): Policy => ({ ...DEFAULT_POLICY, ...over });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'comms-decision-'));
  hub = await startHub({ dataDir: dir, port: 0 });
  admin = new HubClient({ url: hub.url, token: hub.adminToken });
});

afterEach(async () => {
  await hub.close();
  rmSync(dir, { recursive: true, force: true });
});

/** ben's agent asks ana to decide; ana answers with her owner key. */
async function setup() {
  const ana = await person('ana');
  const ben = await person('ben');
  const api = await ana.session('api');
  const web = await ben.session('web');
  const owner = await ana.owner();
  const decide = async (body = 'Ship the migration tonight, or wait for Monday?') =>
    (await ben.client.send({ from: web.id, to: 'ana/api', kind: 'decision', body })).message;
  return { ana, ben, api, web, owner, decide };
}

describe('asking for a decision', () => {
  it('goes to exactly one session, quietly, and is never marked for an automatic answer', async () => {
    const { ana, ben, api, web, decide } = await setup();
    await ana.client.setPolicy(policy({ autoAnswer: { enabled: true, from: '*', routed: true } }));
    const decision = await decide();
    expect(decision).toMatchObject({ kind: 'decision', to: 'ana/api' });
    const [got] = (await ana.client.inbox(api.id)).messages;
    expect(got).toMatchObject({ id: decision.id, kind: 'decision', autoAnswer: false });
    expect(got!.background).toBeUndefined();
    expect(await ana.client.autoAnswerCheck(api.id, decision.id)).toMatchObject({ allowed: false });
    expect(await ana.client.attention(api.id)).toMatchObject({ unread: 1, quiet: 1, decisions: 0 });

    // Never to a group, never as a reply, never with hidden characters.
    await ana.session('ops');
    for (const to of ['*', '@ana']) {
      expect(await code(ben.client.send({ from: web.id, to, kind: 'decision', body: 'pick' }))).toBe('invalid_request');
    }
    expect(await code(ben.client.send({ from: web.id, replyTo: decision.id, kind: 'decision', body: 'pick' }))).toBe('forbidden');
    const note = (await ben.client.send({ from: web.id, to: 'ana/api', body: 'context' })).message;
    expect(await code(ben.client.send({ from: web.id, replyTo: note.id, to: 'ana/api', kind: 'decision', body: 'pick' }))).toBe('invalid_request');
    expect(await code(ben.client.send({ from: web.id, to: 'ana/api', kind: 'decision', body: 'Ship \u202etonight' }))).toBe('invalid_request');
    expect((await ben.client.send({ from: web.id, to: 'ana/api', kind: 'decision', body: 'A or B?\n\t- A\n\t- B' })).message.kind).toBe('decision');
  });

  it('follows ordinary receiveFrom, not the request setting, and can go through tell', async () => {
    const { ana, ben, web } = await setup();
    await ana.client.setPolicy(policy({ receiveRequestsFrom: [] }));
    const { tell } = await ben.client.tell({ from: web.id, person: 'ana', kind: 'decision', body: 'Which region?' });
    expect(tell.status).toBe('delivered');
    await ana.client.setPolicy(policy({ receiveFrom: [] }));
    expect(await code(ben.client.send({ from: web.id, to: 'ana/api', kind: 'decision', body: 'x' }))).toBe('forbidden');
    expect(await code(ben.client.tell({ from: web.id, person: 'ana', kind: 'decision', body: 'x' }))).toBe('forbidden');
    expect(await code(ben.client.tell({ from: web.id, person: 'ana', kind: 'decision', body: 'x\u200b' }))).toBe('invalid_request');
  });
});

describe('the same checks as its answer', () => {
  it('needs text, another session, and both the account and the session to take it', async () => {
    const { ana, ben, api, web } = await setup();
    expect(await code(ben.client.send({ from: web.id, to: 'ana/api', kind: 'decision', body: '  \n ' }))).toBe('invalid_request');
    expect(await code(ben.client.tell({ from: web.id, person: 'ana', kind: 'decision', body: '   ' }))).toBe('invalid_request');
    expect(await code(ben.client.send({ from: web.id, to: 'ben/web', kind: 'decision', body: 'Me or me?' }))).toBe('invalid_request');
    expect(await code(ben.client.send({ from: web.id, to: web.id, kind: 'decision', body: 'Me or me?' }))).toBe('invalid_request');
    // The session would take it, the account no longer does: refused, as its answer would be.
    await ana.client.setPolicy(policy({ receiveFrom: [] }));
    await ana.client.setSessionPolicy(api.id, { receiveFrom: ['ben'] });
    expect((await ben.client.send({ from: web.id, to: 'ana/api', body: 'a note' })).recipients).toHaveLength(1);
    expect(await code(ben.client.send({ from: web.id, to: 'ana/api', kind: 'decision', body: 'x' }))).toBe('forbidden');
  });

  it('a reused idempotency key never makes a reply to a decision look sent', async () => {
    const { ana, api, decide } = await setup();
    const decision = await decide();
    await ana.client.send({ from: api.id, to: 'ben/web', body: 'earlier', idempotencyKey: 'k-recycled' });
    expect(await code(ana.client.send({ from: api.id, replyTo: decision.id, body: 'Monday', idempotencyKey: 'k-recycled' }))).toBe('forbidden');
  });

  it('a key is a retry of the same decision only, never of another message', async () => {
    const { ben, web } = await setup();
    await ben.session('cli');
    const send = (extra: Record<string, unknown>) => ben.client.send({ from: web.id, to: 'ana/api', kind: 'decision', body: 'A or B?', ...extra } as never);
    const first = (await send({ idempotencyKey: 'k-decision' })).message;
    expect((await send({ idempotencyKey: 'k-decision' })).message.id).toBe(first.id);
    expect(await code(send({ idempotencyKey: 'k-decision', body: 'B or C?' }))).toBe('conflict');
    expect(await code(send({ idempotencyKey: 'k-decision', to: 'ben/cli' }))).toBe('conflict');
    expect(await code(send({ idempotencyKey: 'k-decision', kind: 'note' }))).toBe('conflict');
    expect(await code(send({ idempotencyKey: 'k-decision', kind: 'question' }))).toBe('conflict');
    // A note's key cannot stand in for a decision either.
    await ben.client.send({ from: web.id, to: 'ana/api', body: 'A or B?', idempotencyKey: 'k-note' });
    expect(await code(send({ idempotencyKey: 'k-note' }))).toBe('conflict');
    // Ordinary retries are unchanged.
    expect((await ben.client.send({ from: web.id, to: 'ana/api', body: 'other', idempotencyKey: 'k-note' })).message.body).toBe('A or B?');
  });

  it('lists the ones the person can answer, however many they no longer can come first', async () => {
    const { ana, owner, decide } = await setup();
    const cal = await person('cal');
    const calWeb = await cal.session('web');
    const stale = (await cal.client.send({ from: calWeb.id, to: 'ana/api', kind: 'decision', body: 'Old question' })).message;
    await ana.client.setPolicy(policy({ receiveFrom: ['ben'] }));
    const decision = await decide();
    const res = await fetch(`${hub.url}/v1/owner/decisions?limit=1`, { headers: { authorization: `Bearer ${(owner as unknown as { token: string }).token}` } });
    expect(((await res.json()) as { decisions: { id: string }[] }).decisions.map((d) => d.id)).toEqual([decision.id]);
    // Found by id however far down the list it is, and the excluded one not at all.
    expect((await owner.ownerDecision(decision.id)).id).toBe(decision.id);
    expect(await code(owner.ownerDecision(stale.id))).toBe('not_found');
  });
});

describe('answering', () => {
  it('only the person, once, from the session it reached to the one that asked', async () => {
    const { ana, ben, api, web, owner, decide } = await setup();
    const decision = await decide();
    // Read in the agent's inbox: still waiting.
    await ana.client.ack(api.id, { ids: [decision.id] });
    expect((await owner.ownerDecisions()).map((d) => d.id)).toEqual([decision.id]);
    const attention = await ana.client.attention(api.id);
    expect(attention).toMatchObject({ unread: 0, decisions: 1 });

    // No agent path answers it, whatever the kind or flags.
    for (const extra of [{}, { kind: 'reply' }, { kind: 'note' }, { kind: 'question' }, { to: 'ben/web' }]) {
      expect(await code(ana.client.send({ from: api.id, replyTo: decision.id, body: 'Monday', ...extra } as never))).toBe('forbidden');
    }
    expect(await code(ana.client.send({ from: api.id, replyTo: decision.id, body: 'x', auto: true, idempotencyKey: `auto:${decision.id}` })))
      .toBe('forbidden');
    expect(await code(ana.client.send({ from: api.id, to: 'ben/web', body: 'x', idempotencyKey: `decision:${decision.id}` })))
      .toBe('invalid_request');
    // Nor the account token on the owner route.
    expect(await code(ana.client.answerDecision(decision.id, 'Monday'))).toBe('owner_required');
    expect(await code(ana.client.ownerDecisions())).toBe('owner_required');

    expect(await owner.ownerDecision(decision.id)).toEqual((await owner.ownerDecisions())[0]);
    expect(await code(ana.client.ownerDecision(decision.id))).toBe('owner_required');
    const { message, recipients } = await owner.answerDecision(decision.id, 'Wait for Monday.');
    expect(message).toMatchObject({
      kind: 'reply', replyTo: decision.id, thread: decision.thread, from: { id: api.id }, body: 'Wait for Monday.',
      passive: true, auto: false, decisionAnswer: true,
    });
    expect(recipients.map((r) => r.id)).toEqual([web.id]);
    const [back] = (await ben.client.inbox(web.id)).messages;
    expect(back).toMatchObject({ id: message.id, decisionAnswer: true, passive: true, autoAnswer: false });

    expect(await code(owner.answerDecision(decision.id, 'Actually tonight.'))).toBe('conflict');
    expect(await code(owner.ownerDecision(decision.id))).toBe('not_found');
    expect(await owner.ownerDecisions()).toEqual([]);
    const after = await ana.client.attention(api.id);
    expect(after.decisions).toBe(0);
    expect(after.reviewVersion).not.toBe(attention.reviewVersion);
    // The conversation goes on, quietly, from the answer.
    expect((await ben.client.send({ from: web.id, replyTo: message.id, body: 'Thanks' })).message.passive).toBe(true);
  });

  it('settles a race between two answers with exactly one', async () => {
    const { ben, web, owner, decide } = await setup();
    const decision = await decide();
    const results = await Promise.all([owner.answerDecision(decision.id, 'A'), owner.answerDecision(decision.id, 'B')].map(code));
    expect(results.sort()).toEqual(['conflict', null]);
    expect((await ben.client.inbox(web.id)).messages.filter((m) => m.decisionAnswer)).toHaveLength(1);
  });

  it('works when the session it reached is closed, and the answer is checked like task text', async () => {
    const { ana, api, owner, decide } = await setup();
    const decision = await decide();
    await ana.client.closeSession(api.id);
    expect((await owner.ownerDecisions()).map((d) => d.id)).toEqual([decision.id]);
    expect(await code(owner.answerDecision(decision.id, 'ok\u202e'))).toBe('invalid_request');
    expect(await code(owner.answerDecision(decision.id, '   '))).toBe('invalid_request');
    expect((await owner.answerDecision(decision.id, 'Monday')).message.from.id).toBe(api.id);
  });

  it('is the recipient’s alone, with one answer for missing and not yours', async () => {
    const { ben, owner, decide } = await setup();
    const decision = await decide();
    const benOwner = await ben.owner();
    expect(await benOwner.ownerDecisions()).toEqual([]);
    expect(await code(benOwner.answerDecision(decision.id, 'mine'))).toBe('not_found');
    expect(await code(benOwner.ownerDecision(decision.id))).toBe('not_found');
    expect(await code(owner.ownerDecision('m_missing'))).toBe('not_found');
    expect(await code(owner.answerDecision('m_missing', 'x'))).toBe('not_found');
    const note = (await ben.client.send({ from: (await ben.session('other')).id, to: 'ana/api', body: 'hi' })).message;
    expect(await code(owner.answerDecision(note.id, 'x'))).toBe('not_found');
  });

  it('can no longer be answered once the asker is gone or no longer accepted, and leaves the list', async () => {
    const { ana, api, owner, decide } = await setup();
    const decision = await decide();
    await ana.client.ack(api.id, { ids: [decision.id] });
    await ana.client.setPolicy(policy({ receiveFrom: [] }));
    expect(await owner.ownerDecisions()).toEqual([]);
    expect(await code(owner.ownerDecision(decision.id))).toBe('not_found');
    expect(await code(owner.answerDecision(decision.id, 'x'))).toBe('forbidden');
    expect((await ana.client.attention(api.id)).decisions).toBe(0);
    await ana.client.setPolicy(DEFAULT_POLICY);
    expect((await owner.ownerDecisions()).map((d) => d.id)).toEqual([decision.id]);
    await admin.adminRemoveUser('ben');
    expect(await owner.ownerDecisions()).toEqual([]);
    expect(await code(owner.answerDecision(decision.id, 'x'))).toBe('forbidden');
  });

  it('works between a person’s own sessions too', async () => {
    const ana = await person('ana');
    const api = await ana.session('api');
    const web = await ana.session('web');
    const owner = await ana.owner();
    const decision = (await ana.client.send({ from: web.id, to: 'ana/api', kind: 'decision', body: 'Rename it?' })).message;
    expect(await code(ana.client.send({ from: api.id, replyTo: decision.id, body: 'yes' }))).toBe('forbidden');
    expect((await owner.answerDecision(decision.id, 'Yes.')).recipients.map((r) => r.id)).toEqual([web.id]);
  });
});
