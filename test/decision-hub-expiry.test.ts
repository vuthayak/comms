import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HubClient, HubRequestError } from '../src/client.ts';
import { startHub } from '../src/hub/server.ts';
import type { RunningHub } from '../src/hub/server.ts';
import { DECISION_DECLINE_TEXT, DECISION_TTL } from '../src/protocol.ts';
import type { Session } from '../src/protocol.ts';

let hub: RunningHub;
let dir: string;
let admin: HubClient;
let clock: number;

const at = (ms: number) => new Date(ms).toISOString();
/** Moves the hub's clock (Date only: timers and sockets run as usual). */
const advance = (seconds: number) => {
  clock += seconds * 1000;
  vi.setSystemTime(clock);
};

async function person(name: string) {
  const { token } = await admin.adminCreateUser({ name });
  const client = new HubClient({ url: hub.url, token });
  const session = (label: string, agent = 'claude-code'): Promise<Session> => client.registerSession({ key: label, label, agent });
  const owner = async () => {
    const { ownerKey } = await client.claimOwnerKey();
    return { ownerKey, owner: new HubClient({ url: hub.url, token: ownerKey }) };
  };
  return { client, session, owner, token };
}

async function code(promise: Promise<unknown>): Promise<string | null> {
  return promise.then(() => null, (e: unknown) => (e instanceof HubRequestError ? e.code : String(e)));
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  clock = Date.parse('2026-12-17T12:00:00.000Z');
  vi.setSystemTime(clock);
  dir = mkdtempSync(join(tmpdir(), 'comms-decision-expiry-'));
  hub = await startHub({ dataDir: dir, port: 0 });
  admin = new HubClient({ url: hub.url, token: hub.adminToken });
});

afterEach(async () => {
  await hub.close();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

/** ben's agent asks ana to decide. */
async function setup() {
  const ana = await person('ana');
  const ben = await person('ben');
  const api = await ana.session('api');
  const web = await ben.session('web');
  const { owner, ownerKey } = await ana.owner();
  const decide = async (decisionTtlSeconds?: number, body = 'Ship tonight, or wait for Monday?') =>
    (await ben.client.send({ from: web.id, to: 'ana/api', kind: 'decision', body, ...(decisionTtlSeconds ? { decisionTtlSeconds } : {}) })).message;
  return { ana, ben, api, web, owner, ownerKey, decide };
}

describe('deadlines', () => {
  it('run 7 days by default, or as long as the sender says, and are only for decisions', async () => {
    const { ben, web, decide } = await setup();
    expect(await decide()).toMatchObject({ decisionExpiresAt: at(clock + DECISION_TTL.default * 1000), decisionStatus: 'pending' });
    expect((await decide(3600)).decisionExpiresAt).toBe(at(clock + 3_600_000));
    for (const ttl of [59, 2_592_001, 1.5]) expect(await code(decide(ttl))).toBe('invalid_request');
    expect(await code(ben.client.send({ from: web.id, to: 'ana/api', body: 'hi', decisionTtlSeconds: 600 }))).toBe('invalid_request');
    expect(await code(ben.client.tell({ from: web.id, person: 'ana', body: 'hi', decisionTtlSeconds: 600 }))).toBe('invalid_request');
    const plain = (await ben.client.send({ from: web.id, to: 'ana/api', body: 'hi' })).message;
    expect(plain.decisionStatus).toBeUndefined();
    expect(plain.decisionExpiresAt).toBeUndefined();
    expect((await admin.health()).features).toMatchObject({ decisionExpiry: true });
  });

  it('take a pending decision out of the inbox, counts and lists when they pass, and keep it in history', async () => {
    const { ana, ben, api, web, owner, decide } = await setup();
    const unread = await decide(120, 'Unread one?');
    const read = await decide(120, 'Read one?');
    const answered = await decide(120, 'Answered one?');
    await ana.client.ack(api.id, { ids: [read.id] });
    await owner.answerDecision(answered.id, 'Yes.');
    expect(await ana.client.attention(api.id)).toMatchObject({ unread: 1, quiet: 1, decisions: 1 });

    advance(119);
    expect((await owner.ownerDecisions()).map((d) => d.id)).toEqual([unread.id, read.id]);
    const before = await ana.client.attention(api.id);
    advance(1);
    expect((await ana.client.inbox(api.id, { unread: false })).messages.map((m) => m.id)).toEqual([answered.id]);
    expect((await ana.client.inbox(api.id)).messages).toEqual([]);
    const after = await ana.client.attention(api.id);
    expect(after).toMatchObject({ unread: 0, quiet: 0, decisions: 0 });
    expect(after.reviewVersion).not.toBe(before.reviewVersion);
    expect(await owner.ownerDecisions()).toEqual([]);
    expect(await code(owner.ownerDecision(unread.id))).toBe('not_found');
    expect(await code(owner.answerDecision(unread.id, 'Late.'))).toBe('conflict');
    expect(await code(owner.declineDecision(read.id))).toBe('conflict');
    // History keeps all three, each with where it ended.
    const status = async (id: string) => (await ben.client.sessionThread(web.id, id)).find((m) => m.id === id)!.decisionStatus;
    expect([await status(unread.id), await status(read.id), await status(answered.id)]).toEqual(['expired', 'expired', 'answered']);
    expect((await ana.client.thread(unread.id))[0]).toMatchObject({ decisionStatus: 'expired', decisionExpiresAt: at(clock) });
  });

  it('are part of what a retry must repeat', async () => {
    const { ben, web } = await setup();
    const send = (extra: object) => ben.client.send({ from: web.id, to: 'ana/api', kind: 'decision', body: 'A or B?', idempotencyKey: 'k-ttl', ...extra });
    const first = (await send({})).message;
    expect((await send({ decisionTtlSeconds: DECISION_TTL.default })).message.id).toBe(first.id);
    expect(await code(send({ decisionTtlSeconds: 600 }))).toBe('conflict');
    const tell = (extra: object) => ben.client.tell({ from: web.id, person: 'ana', kind: 'decision', body: 'C or D?', requestId: 'r-ttl-0001', ...extra });
    const told = (await tell({ decisionTtlSeconds: 600 })).tell;
    expect((await tell({ decisionTtlSeconds: 600 })).tell.id).toBe(told.id);
    expect(await code(tell({}))).toBe('conflict');
  });

  it('keep the time they were sent with through a wait, which never outlasts them', async () => {
    const { ana, ben, web, owner } = await setup();
    await ana.client.closeSession((await ana.session('api')).id);
    const short = (await ben.client.tell({ from: web.id, person: 'ana', kind: 'decision', body: 'Quick one?', decisionTtlSeconds: 300 })).tell;
    const long = (await ben.client.tell({ from: web.id, person: 'ana', kind: 'decision', body: 'Slow one?', decisionTtlSeconds: 30 * 86400 })).tell;
    expect(short).toMatchObject({ status: 'queued', decisionExpiresAt: at(clock + 300_000), queueExpiresAt: at(clock + 300_000) });
    expect(long).toMatchObject({ queueExpiresAt: at(clock + 7 * 86_400_000), decisionExpiresAt: at(clock + 30 * 86_400_000) });
    expect(short.decisionStatus).toBeUndefined();
    const deadline = long.decisionExpiresAt!;

    advance(301);
    expect((await ben.client.getTell(short.id)).status).toBe('expired');
    const ops = await ana.session('ops');
    const { tell, message } = await ana.client.assignPending(long.id, ops.id);
    expect(tell).toMatchObject({ status: 'delivered', decisionExpiresAt: deadline, decisionStatus: 'pending' });
    expect(tell.queueExpiresAt).toBeUndefined();
    expect(message).toMatchObject({ decisionExpiresAt: deadline, decisionStatus: 'pending' });
    await owner.declineDecision(message!.id);
    expect((await ben.client.getTell(long.id)).decisionStatus).toBe('declined');
  });
});

describe('declining', () => {
  it('sends the fixed reply, once, from the session it reached to the one that asked', async () => {
    const { ana, ben, api, web, owner, ownerKey, decide } = await setup();
    const decision = await decide();
    expect(await code(ana.client.declineDecision(decision.id))).toBe('owner_required');
    const withText = await fetch(`${hub.url}/v1/owner/decisions/${decision.id}/decline`, {
      method: 'POST', body: JSON.stringify({ body: 'no thanks' }),
      headers: { authorization: `Bearer ${ownerKey}`, 'content-type': 'application/json' },
    });
    expect(withText.status).toBe(400);
    const { owner: benOwner } = await ben.owner();
    expect(await code(benOwner.declineDecision(decision.id))).toBe('not_found');

    const { message, recipients } = await owner.declineDecision(decision.id);
    expect(message).toMatchObject({
      kind: 'reply', replyTo: decision.id, from: { id: api.id }, body: DECISION_DECLINE_TEXT, passive: true, auto: false, decisionDeclined: true,
    });
    expect(message.decisionAnswer).toBeUndefined();
    expect(recipients.map((r) => r.id)).toEqual([web.id]);
    expect((await ben.client.inbox(web.id)).messages[0]).toMatchObject({ id: message.id, decisionDeclined: true });
    expect(await ana.client.attention(api.id)).toMatchObject({ unread: 0, decisions: 0 });
    expect(await owner.ownerDecisions()).toEqual([]);
    expect(await code(owner.ownerDecision(decision.id))).toBe('not_found');
    expect(await code(owner.declineDecision(decision.id))).toBe('conflict');
    expect(await code(owner.answerDecision(decision.id, 'Monday after all.'))).toBe('conflict');
    expect((await ana.client.thread(decision.id))[0]!.decisionStatus).toBe('declined');
  });

  it('and answering settle a decision exactly once between them, even at the same moment', async () => {
    const { ben, web, owner, decide } = await setup();
    const first = await decide();
    await owner.answerDecision(first.id, 'Tonight.');
    expect(await code(owner.declineDecision(first.id))).toBe('conflict');

    const second = await decide();
    const results = await Promise.all([owner.answerDecision(second.id, 'A'), owner.declineDecision(second.id)].map(code));
    expect(results.filter((r) => r === null)).toHaveLength(1);
    expect(results.filter((r) => r === 'conflict')).toHaveLength(1);
    const settled = (await ben.client.inbox(web.id)).messages.filter((m) => m.replyTo === second.id);
    expect(settled).toHaveLength(1);
    expect(hub.store.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE reply_to = ?').get(second.id)).toEqual({ n: 1 });
  });

  it('cannot be forged by an ordinary or automatic reply', async () => {
    const { ana, api, decide } = await setup();
    const decision = await decide();
    const forged = { decisionDeclined: true, decisionAnswer: true, decisionStatus: 'declined' };
    expect(await code(ana.client.send({ from: api.id, replyTo: decision.id, body: DECISION_DECLINE_TEXT, ...forged }))).toBe('forbidden');
    const note = (await ana.client.send({ from: api.id, to: 'ben/web', body: DECISION_DECLINE_TEXT, ...forged })).message;
    expect(note).not.toHaveProperty('decisionDeclined');
    expect(note).not.toHaveProperty('decisionStatus');
  });
});

describe('older hubs', () => {
  it('the client refuses to send a deadline to a hub that would drop it', async () => {
    // A hub from before deadlines: its health has no decisionExpiry, and it takes any send.
    let sent = 0;
    const old = new Hono();
    let supported = false;
    old.get('/v1/health', (c) => c.json({ ok: true, name: 'comms-hub', version: '0.3.0', protocol: 1,
      features: { shareWork: false, ...(supported && { decisionExpiry: true }) } }));
    old.post('/v1/messages', (c) => { sent++; return c.json({ message: {}, recipients: [] }, 201); });
    const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
      const s = serve({ fetch: old.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
    });
    try {
      const client = new HubClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: 'comms_u_x' });
      const req = { from: 's_x', to: 'ana/api', kind: 'decision' as const, body: 'A or B?' };
      expect(await code(client.send({ ...req, decisionTtlSeconds: 600 }))).toBe('invalid_request');
      expect(sent).toBe(0);
      // Without a deadline it goes as before.
      await client.send(req);
      expect(sent).toBe(1);
      // A long-running agent may span both an upgrade and a rollback.
      supported = true;
      await client.send({ ...req, decisionTtlSeconds: 600 });
      supported = false;
      expect(await code(client.send({ ...req, decisionTtlSeconds: 600 }))).toBe('invalid_request');
      expect(sent).toBe(2);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('upgrading', () => {
  it('keeps decisions from before deadlines open, and one outcome per decision', async () => {
    const { ana, ben, api, web, ownerKey, decide } = await setup();
    const decision = await decide();
    // And one still waiting for a session.
    await ana.client.closeSession((await ana.session('ops')).id);
    hub.store.db.prepare("UPDATE sessions SET last_seen_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(api.id);
    const waiting = (await ben.client.tell({ from: web.id, person: 'ana', kind: 'decision', body: 'Still waiting?' })).tell;
    expect(waiting.status).toBe('queued');
    await hub.close();
    // As a hub from before declines and deadlines.
    const db = new DatabaseSync(join(dir, 'hub.db'));
    db.exec('DROP INDEX messages_decision_outcome');
    for (const col of ['decision_declined', 'decision_expires_at', 'decision_ttl']) db.exec(`ALTER TABLE messages DROP COLUMN ${col}`);
    db.exec('ALTER TABLE tells DROP COLUMN decision_expires_at');
    db.exec('CREATE UNIQUE INDEX messages_decision_answer ON messages(reply_to) WHERE decision_answer = 1');
    db.close();

    hub = await startHub({ dataDir: dir, port: 0 });
    const indexes = (hub.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'messages_decision%'").all() as { name: string }[])
      .map((r) => r.name);
    expect(indexes).toEqual(['messages_decision_outcome']);
    const client = new HubClient({ url: hub.url, token: ana.token });
    const ownerAgain = new HubClient({ url: hub.url, token: ownerKey });
    // The waiting one keeps the default time from when it was sent; the delivered one has none.
    expect((hub.store.getTell(waiting.id))!.decisionExpiresAt).toBe(at(clock + DECISION_TTL.default * 1000));
    advance(365 * 86_400);
    const [old] = (await client.inbox(api.id)).messages;
    expect(old).toMatchObject({ id: decision.id, decisionStatus: 'pending' });
    expect(old!.decisionExpiresAt).toBeUndefined();
    expect((await ownerAgain.declineDecision(decision.id)).message.decisionDeclined).toBe(true);
    expect(await code(ownerAgain.answerDecision(decision.id, 'x'))).toBe('conflict');
  });
});

describe('at the edges', () => {
  it.each(['answer', 'decline'])('rejects %s when the owner key was cleared while waiting for the lock', async action => {
    const { ben, web, owner, decide } = await setup();
    const decision = await decide();
    const store = hub.store;
    const original = store.transaction.bind(store);
    // Simulate another process clearing the key just before this one gets the lock.
    store.transaction = <T>(fn: () => T): T => {
      store.transaction = original;
      store.clearOwnerKey('ana');
      return original(fn);
    };
    const settle = action === 'answer' ? owner.answerDecision(decision.id, 'Yes.') : owner.declineDecision(decision.id);
    expect(await code(settle)).toBe('unauthorized');
    expect((await ben.client.inbox(web.id)).messages).toEqual([]);
    expect(hub.store.decisionOutcome(decision.id)).toBeNull();
  });

  it('reads one time for a whole list, so nothing shows as expired in it', async () => {
    const { ana, api, owner, decide } = await setup();
    const decision = await decide(60);
    advance(59.999);
    // A clock that moves on with every reading, across the deadline.
    let ticks = 0;
    hub.store.timestamp = () => new Date(clock + ticks++).toISOString();
    const listed = await owner.ownerDecisions();
    expect(listed.map((d) => [d.id, d.decisionStatus])).toEqual([[decision.id, 'pending']]);
    // Left out or shown pending, never both in it and expired.
    for (let start = 0; start < 4; start++) {
      ticks = start;
      const inbox = (await ana.client.inbox(api.id, { unread: false })).messages;
      expect(inbox.every((m) => m.decisionStatus === 'pending')).toBe(true);
      ticks = start;
      const { unread, quiet } = await ana.client.attention(api.id);
      expect(unread).toBe(quiet);
    }
  });

  it('never streams a decision that ended after the backlog was read', async () => {
    const { ana, ben, api, web, decide } = await setup();
    await decide(60);
    await ben.client.send({ from: web.id, to: 'ana/api', body: 'And a note.' });
    const inbox = hub.store.inbox.bind(hub.store);
    hub.store.inbox = (...args: Parameters<typeof inbox>) => {
      const page = inbox(...args);
      advance(61);
      return page;
    };
    const got: string[] = [];
    const stop = new AbortController();
    await new Promise<void>((resolve) => {
      void ana.client.subscribe(api.id, {
        signal: stop.signal,
        onMessage: (m) => {
          got.push(m.kind);
          if (m.kind === 'note') resolve();
        },
      });
    });
    stop.abort();
    expect(got).toEqual(['note']);
  });
});
