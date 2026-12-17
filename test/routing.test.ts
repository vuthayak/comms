/**
 * tell(person, message) through the hub: who it may reach, which one session
 * gets it, the private queue when no session is clearly right, and what the
 * sender is told. Real HTTP and SQLite; the matcher is the real one.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HubClient, HubRequestError } from '../src/client.ts';
import { startHub } from '../src/hub/server.ts';
import type { RunningHub } from '../src/hub/server.ts';
import { Store } from '../src/hub/store.ts';
import { DEFAULT_POLICY, ROUTING_LIMITS } from '../src/protocol.ts';
import type { Policy, Session } from '../src/protocol.ts';

let hub: RunningHub;
let dir: string;
let admin: HubClient;

async function person(name: string, displayName?: string) {
  const { token } = await admin.adminCreateUser({ name, displayName });
  const client = new HubClient({ url: hub.url, token });
  const session = (label: string, extra: { summary?: string; agent?: string } = {}): Promise<Session> =>
    client.registerSession({ key: label, label, agent: extra.agent ?? 'claude-code', summary: extra.summary });
  return { client, session, token };
}

async function code(promise: Promise<unknown>): Promise<string | null> {
  return promise.then(() => null, (e: unknown) => (e instanceof HubRequestError ? e.code : String(e)));
}

const policy = (over: Partial<Policy>): Policy => ({ ...DEFAULT_POLICY, ...over });

async function start(options: { sendsPerMinute?: number } = {}) {
  hub = await startHub({ dataDir: dir, port: 0, ...options });
  admin = new HubClient({ url: hub.url, token: hub.adminToken });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'comms-routing-'));
  await start();
});

afterEach(async () => {
  await hub.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('who a tell is for', () => {
  it('takes an exact @handle, a handle or a unique name, and refuses guesses', async () => {
    const ben = await person('ben');
    const web = await ben.session('web');
    await person('ana', 'Ana Lima');
    await person('anabel', 'Ana Souza');
    await person('cy', 'Cy Park');

    const tell = (who: string) => ben.client.tell({ from: web.id, person: who, body: 'hi' });
    expect((await tell('@ana')).tell.person).toBe('ana');
    expect((await tell('Cy Park')).tell.person).toBe('cy');
    expect((await tell('cy')).tell.person).toBe('cy');
    // Two people go by "Ana": no guessing which.
    expect(await code(tell('Ana'))).toBe('conflict');
    expect(await code(tell('nobody'))).toBe('not_found');
    expect(await code(tell('an'))).toBe('not_found');
    // Invisible characters cannot slip a different name past a reader.
    expect(await code(tell('c\u200by'))).toBe('invalid_request');
    expect(await code(tell('cy\u202e'))).toBe('invalid_request');
    expect(await code(tell('   '))).toBe('invalid_request');
    expect(await code(ben.client.tell({ from: web.id, person: 'cy', body: '  \n ' }))).toBe('invalid_request');
    // The hub's own sender is nobody to tell.
    expect(await code(tell('@!hub'))).toBe('not_found');
  });

  it('refuses display names that hide characters, however the person is added', async () => {
    for (const displayName of ['Ana\u200b Lima', '\u2066Ana', 'Ana\ufe0f', 'Ana\u00ad']) {
      expect(await code(admin.adminCreateUser({ name: 'mimic', displayName }))).toBe('invalid_request');
    }
    const invite = await admin.invite({ name: 'mimic' }, true);
    const joining = new HubClient({ url: hub.url, token: '' });
    expect(await code(joining.join({ code: invite.code, displayName: 'Ana\u200d' }))).toBe('invalid_request');
    const store = new Store(join(dir, 'hub.db'));
    try {
      expect(() => store.createUser('mimic', 'Cy\u200b', 'member')).toThrow(/invisible/);
      expect(store.createUser('plain', '  Cy Park ', 'member')!.user.displayName).toBe('Cy Park');
    } finally {
      store.close();
    }
  });

  it('sends only from the caller’s own open session', async () => {
    const ben = await person('ben');
    const cy = await person('cy');
    const web = await ben.session('web');
    await cy.session('ops');
    expect(await code(cy.client.tell({ from: web.id, person: 'ben', body: 'hi' }))).toBe('forbidden');
    await ben.client.closeSession(web.id);
    expect(await code(ben.client.tell({ from: web.id, person: 'cy', body: 'hi' }))).toBe('conflict');
  });
});

describe('delivering to one session', () => {
  it('sends to the only session there is, as a routed message that threads back and is never answered automatically', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const api = await ana.session('api');
    const web = await ben.session('web');
    // Even with automatic answers on for everyone, a routed question waits for the real session.
    await ana.client.setPolicy(policy({ autoAnswer: { enabled: true, from: '*' } }));

    const sent = await ben.client.tell({ from: web.id, person: 'ana', body: 'Which port does the API use?', kind: 'question' });
    expect(sent.tell).toMatchObject({ status: 'delivered', person: 'ana', kind: 'question', to: { id: api.id, name: 'ana/api' } });
    expect(sent.tell.reason).toMatch(/^sent to ana\/api: /);
    expect(sent.message).toMatchObject({ to: '@ana/api', routed: true, kind: 'question', from: { id: web.id } });
    expect(sent.tell.messageId).toBe(sent.message!.id);

    const [received] = (await ana.client.inbox(api.id)).messages;
    expect(received).toMatchObject({ id: sent.message!.id, routed: true, autoAnswer: false });
    expect((await ana.client.autoAnswerCheck(api.id, received!.id)).allowed).toBe(false);

    // A reply goes back to the session that told, like any message.
    const reply = await ana.client.send({ from: api.id, replyTo: received!.id, body: '4477' });
    expect(reply.recipients.map((r) => r.id)).toEqual([web.id]);
    expect(reply.message.thread).toBe(sent.message!.thread);
    // The routed address is not something anyone can send to.
    expect(await code(ben.client.send({ from: web.id, to: '@ana/api', body: 'again' }))).toBe('not_found');
    expect(await code(ben.client.send({ from: web.id, to: 'ana/api', body: 'x', idempotencyKey: 'tell:t_x' }))).toBe('invalid_request');
    // A known tell key cannot fetch the message it names.
    expect(await code(ben.client.send({ from: web.id, to: 'ana/api', body: 'x', idempotencyKey: `tell:${sent.tell.id}` }))).toBe('invalid_request');
    expect(await code(ben.client.send({ from: web.id, to: 'ana/api', body: 'x', idempotencyKey: 'auto:m_x' }))).toBe('invalid_request');
  });

  it('chooses the session whose work matches, and never a person at a terminal or desktop Chat', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    await ana.session('pay', { summary: 'Fixing refund webhooks in payments' });
    const auth = await ana.session('auth', { summary: 'Reworking login and OAuth' });
    await ana.session('me', { agent: 'human' });
    await ana.session('chat', { agent: 'claude-desktop' });
    const web = await ben.session('web');

    const sent = await ben.client.tell({ from: web.id, person: 'ana', body: 'SSO login fails after the OAuth change' });
    expect(sent.tell.to?.id).toBe(auth.id);
    expect(sent.tell.reason).toBe('sent to ana/auth: Matching work topic');
  });

  it('tells your own other session, never the one telling', async () => {
    const ana = await person('ana');
    const api = await ana.session('api');
    const web = await ana.session('web');
    expect((await ana.client.tell({ from: api.id, person: '@ana', body: 'rebased' })).tell.to?.id).toBe(web.id);
    await ana.client.closeSession(web.id);
    expect((await ana.client.tell({ from: api.id, person: '@ana', body: 'rebased' })).tell.status).toBe('queued');
  });
});

describe('permissions', () => {
  it('treats a damaged account policy as closed, not as the open default', async () => {
    await person('ana');
    const ben = await person('ben');
    const web = await ben.session('web');
    const store = new Store(join(dir, 'hub.db'));
    try {
      store.db.prepare('INSERT INTO policies (user, policy) VALUES (?, ?)').run('ana', '{not json');
    } finally {
      store.close();
    }
    expect(await code(ben.client.tell({ from: web.id, person: 'ana', body: 'hi' }))).toBe('forbidden');
    expect(await code(ben.client.send({ from: web.id, to: '@ana', body: 'hi' }))).toBe('no_recipients');
  });

  it('follows the account and each session’s settings, which can narrow routing but never widen it', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const api = await ana.session('api');
    const ops = await ana.session('ops');
    const web = await ben.session('web');
    const tell = (kind?: 'request' | 'note') => ben.client.tell({ from: web.id, person: 'ana', body: 'the api build is red', kind });

    await ana.client.setPolicy(policy({ receiveFrom: ['cy'] }));
    expect(await code(tell())).toBe('forbidden');
    // A session that would take messages from anyone does not reopen what the account closed.
    await ana.client.setSessionPolicy(api.id, { receiveFrom: '*' });
    expect(await code(tell())).toBe('forbidden');

    // Requests to another person are tasks now, under the same setting.
    expect(await code(tell('request'))).toBe('use_task');
    await ana.client.setPolicy(policy({ receiveRequestsFrom: [] }));
    expect(await code(ben.client.createTask({ from: web.id, person: 'ana', kind: 'review', title: 'r', body: 'r', requestId: 'request_1' }))).toBe('forbidden');
    // A session that turns ben away is skipped; the other one gets it.
    await ana.client.setSessionPolicy(api.id, { receiveFrom: [] });
    expect((await tell('note')).tell.to?.id).toBe(ops.id);
    await ana.client.setSessionPolicy(ops.id, { receiveFrom: [] });
    expect((await tell('note')).tell.status).toBe('queued');
  });
});

describe('the private queue', () => {
  it('forgets a returning session’s old work until it reports again', async () => {
    await hub.close();
    hub = await startHub({ dataDir: dir, port: 0, shareWork: true });
    admin = new HubClient({ url: hub.url, token: hub.adminToken });
    const ana = await person('ana');
    const api = await ana.session('api');
    await ana.client.updateSession(api.id, { repo: 'acme/api', work: { files: ['src/refunds.ts'], commits: [] } });
    expect((await ana.client.getSession(api.id)).work?.files).toEqual(['src/refunds.ts']);
    await ana.client.closeSession(api.id);
    const back = await ana.client.registerSession({ key: 'api', label: 'api', agent: 'claude-code', repo: 'acme/api' });
    expect(back.work).toBeNull();
  });

  it('waits for the person when no session is online, and delivers when one appears', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const cy = await person('cy');
    const web = await ben.session('web');

    const sent = await ben.client.tell({ from: web.id, person: 'ana', body: 'deploy is blocked on you' });
    expect(sent.message).toBeNull();
    expect(sent.tell).toMatchObject({ status: 'queued', to: null, messageId: null, reason: 'waiting for ana to choose a session' });

    // Only ana sees what waits for her, and only ben sees how his tell is doing.
    const [item] = await ana.client.pending();
    expect(item).toMatchObject({ id: sent.tell.id, body: 'deploy is blocked on you', from: { name: 'ben/web', user: 'ben' } });
    expect(item!.reason).toBe('No eligible session is online');
    expect(await cy.client.pending()).toEqual([]);
    expect(await ben.client.pending()).toEqual([]);
    expect(await code(cy.client.getTell(sent.tell.id))).toBe('not_found');
    expect(await code(ana.client.getTell(sent.tell.id))).toBe('not_found');
    expect(await code(cy.client.dismissPending(sent.tell.id))).toBe('not_found');
    expect(await code(ben.client.assignPending(sent.tell.id, 'ben/web'))).toBe('not_found');

    // The first session to come online is not automatically the right one: a week of waiting
    // messages must not empty into it. One whose work matches is.
    const docs = await ana.session('docs', { summary: 'Writing the onboarding guide' });
    expect((await ben.client.getTell(sent.tell.id)).status).toBe('queued');
    expect((await ana.client.inbox(docs.id)).messages).toEqual([]);
    const ops = await ana.session('ops', { summary: 'Unblocking the deploy pipeline' });
    const after = await ben.client.getTell(sent.tell.id);
    expect(after).toMatchObject({ status: 'delivered', to: { id: ops.id } });
    expect((await ana.client.inbox(ops.id)).messages.map((m) => m.body)).toEqual(['deploy is blocked on you']);
    expect(await ana.client.pending()).toEqual([]);
    // Registering again with nothing new delivers nothing twice.
    await ana.session('ops', { summary: 'Unblocking the deploy pipeline' });
    expect((await ana.client.inbox(ops.id)).messages).toHaveLength(1);
  });

  it('does not take the person’s own name, or their home folder, as a reason to release a waiting tell', async () => {
    const ana = await person('ana', 'Ana Lima');
    const ben = await person('ben');
    const web = await ben.session('web');
    const sent = await ben.client.tell({ from: web.id, person: 'ana', body: 'Hi Ana Lima, can we sync? The users table is slow.' });
    expect(sent.tell.status).toBe('queued');
    const pay = await ana.client.registerSession({ key: 'pay', label: 'pay', agent: 'claude-code', dir: '/Users/ana/code/payments' });
    expect((await ben.client.getTell(sent.tell.id)).status).toBe('queued');
    expect((await ana.client.inbox(pay.id)).messages).toEqual([]);
  });

  it('holds a tell several sessions could take, rather than hand it to the last one left', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const one = await ana.session('one');
    const two = await ana.session('two');
    const web = await ben.session('web');

    const sent = await ben.client.tell({ from: web.id, person: 'ana', body: 'quick question about yesterday' });
    expect(sent.tell.status).toBe('queued');
    expect((await ana.client.pending())[0]!.reason).toBe('No clear match');

    // two goes away; one is all that is left, but that alone is no reason.
    await ana.client.closeSession(two.id);
    await ana.client.setPolicy(policy({}));
    expect((await ben.client.getTell(sent.tell.id)).status).toBe('queued');
    expect((await ana.client.inbox(one.id)).messages).toEqual([]);

    // The person's own default is.
    expect(await ana.client.setRouting('ana/one')).toEqual({ defaultSession: { id: one.id, name: 'ana/one' } });
    expect(await ben.client.getTell(sent.tell.id)).toMatchObject({ status: 'delivered', to: { id: one.id } });
  });

  it('uses the default to settle a tie, and only an agent session of your own can be it', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const one = await ana.session('one');
    const two = await ana.session('two');
    const me = await ana.session('me', { agent: 'human' });
    const web = await ben.session('web');
    expect(await code(ana.client.setRouting(web.id))).toBe('not_found');
    expect(await code(ana.client.setRouting(me.id))).toBe('invalid_request');
    await ana.client.setRouting(two.id);
    const sent = await ben.client.tell({ from: web.id, person: 'ana', body: 'quick question about yesterday' });
    expect(sent.tell).toMatchObject({ status: 'delivered', to: { id: two.id }, reason: 'sent to ana/two' });

    // A closed default stays set, and takes what waited once it is back.
    await ana.client.closeSession(two.id);
    await ana.client.closeSession(one.id);
    expect(await ana.client.routing()).toEqual({ defaultSession: { id: two.id, name: 'ana/two' } });
    const waiting = await ben.client.tell({ from: web.id, person: 'ana', body: 'quick question about yesterday' });
    expect(waiting.tell.status).toBe('queued');
    await ana.session('two');
    expect(await ben.client.getTell(waiting.tell.id)).toMatchObject({ status: 'delivered', to: { id: two.id } });
    expect(await ana.client.setRouting(null)).toEqual({ defaultSession: null });
  });

  it('lets the person assign or dismiss within their own rules, once', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const one = await ana.session('one');
    const two = await ana.session('two');
    const me = await ana.session('me', { agent: 'human' });
    const web = await ben.session('web');
    const first = await ben.client.tell({ from: web.id, person: 'ana', body: 'about yesterday' });
    const second = await ben.client.tell({ from: web.id, person: 'ana', body: 'and another thing' });
    expect([first.tell.status, second.tell.status]).toEqual(['queued', 'queued']);

    expect(await code(ana.client.assignPending(first.tell.id, me.id))).toBe('invalid_request');
    expect(await code(ana.client.assignPending(first.tell.id, web.id))).toBe('not_found');
    await ana.client.setSessionPolicy(two.id, { receiveFrom: [] });
    expect(await code(ana.client.assignPending(first.tell.id, 'ana/two'))).toBe('forbidden');

    const assigned = await ana.client.assignPending(first.tell.id, 'ana/one');
    expect(assigned.tell).toMatchObject({ status: 'delivered', to: { id: one.id }, reason: 'sent to ana/one' });
    expect(assigned.message).toMatchObject({ routed: true, to: '@ana/one' });
    expect(await code(ana.client.assignPending(first.tell.id, 'ana/one'))).toBe('not_found');

    const dismissed = await ana.client.dismissPending(second.tell.id);
    expect(dismissed).toMatchObject({ status: 'dismissed', reason: 'not delivered', to: null });
    expect(await code(ana.client.dismissPending(second.tell.id))).toBe('not_found');
    expect(await ben.client.getTell(second.tell.id)).toMatchObject({ status: 'dismissed' });
    expect(await ana.client.pending()).toEqual([]);
    expect((await ana.client.inbox(one.id)).messages.map((m) => m.body)).toEqual(['about yesterday']);
    // Nothing of the dismissed body is kept.
    const store = new Store(join(dir, 'hub.db'));
    try {
      expect(store.getTell(second.tell.id)!.body).toBeNull();
      expect(store.getTell(first.tell.id)!.body).toBeNull();
    } finally {
      store.close();
    }
  });

  it('bounds what one person can queue for another', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    void ana;
    const web = await ben.session('web');
    for (let i = 0; i < ROUTING_LIMITS.queuedPerPair; i++) {
      expect((await ben.client.tell({ from: web.id, person: 'ana', body: `note ${i}` })).tell.status).toBe('queued');
    }
    expect(await code(ben.client.tell({ from: web.id, person: 'ana', body: 'one more' }))).toBe('rate_limited');
  });

  it('forgets what waits for or from someone removed', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const web = await ben.session('web');
    const sent = await ben.client.tell({ from: web.id, person: 'ana', body: 'for later' });
    await admin.adminRemoveUser('ben');
    expect(await ana.client.pending()).toEqual([]);
    const store = new Store(join(dir, 'hub.db'));
    try {
      expect(store.getTell(sent.tell.id)).toMatchObject({ status: 'expired', body: null });
    } finally {
      store.close();
    }
  });

  it('expires what waits too long', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    void ana;
    const web = await ben.session('web');
    const sent = await ben.client.tell({ from: web.id, person: 'ana', body: 'for later' });
    const later = new Store(join(dir, 'hub.db'), { now: () => new Date(Date.now() + (ROUTING_LIMITS.queuedDays + 1) * 86_400_000) });
    try {
      expect(later.queuedFor('ana', 100)).toEqual([]);
      later.expireTells();
      expect(later.getTell(sent.tell.id)).toMatchObject({ status: 'expired', body: null, reason: 'not delivered in time' });
    } finally {
      later.close();
    }
  });
});

describe('retries and status', () => {
  it('returns the same tell for a repeated requestId and refuses one reused for something else', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const api = await ana.session('api');
    const web = await ben.session('web');
    const req = { from: web.id, person: 'ana', body: 'once only', requestId: 'req-00000001' };
    const first = await ben.client.tell(req);
    const again = await ben.client.tell(req);
    expect(again.tell.id).toBe(first.tell.id);
    expect(again.message?.id).toBe(first.message?.id);
    expect((await ana.client.inbox(api.id)).messages).toHaveLength(1);
    expect(await code(ben.client.tell({ ...req, body: 'something else' }))).toBe('conflict');
    expect(await code(ben.client.tell({ ...req, requestId: 'short' }))).toBe('invalid_request');
  });

  it('answers a replay with the tell as it ended, and a status that says so', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const web = await ben.session('web');
    const req = { from: web.id, person: 'ana', body: 'for later', requestId: 'req-00000002' };
    const status = async () => {
      const res = await fetch(`${hub.url}/v1/tell`, {
        method: 'POST', headers: { authorization: `Bearer ${ben.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(req),
      });
      return { code: res.status, tell: ((await res.json()) as { tell: { status: string } }).tell };
    };
    expect(await status()).toMatchObject({ code: 202, tell: { status: 'queued' } });
    const [item] = await ana.client.pending();
    await ana.client.dismissPending(item!.id);
    expect(await status()).toMatchObject({ code: 200, tell: { status: 'dismissed' } });
  });

  it('shows a session only its own tells', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    void ana;
    const web = await ben.session('web');
    const cli = await ben.session('cli');
    const fromWeb = await ben.client.tell({ from: web.id, person: 'ana', body: 'from web' });
    const fromCli = await ben.client.tell({ from: cli.id, person: 'ana', body: 'from cli' });
    expect((await ben.client.sessionTells(web.id)).map((t) => t.id)).toEqual([fromWeb.tell.id]);
    expect((await ben.client.sessionTell(web.id, fromWeb.tell.id)).id).toBe(fromWeb.tell.id);
    expect(await code(ben.client.sessionTell(web.id, fromCli.tell.id))).toBe('not_found');
    expect((await ben.client.tells()).map((t) => t.id)).toEqual([fromCli.tell.id, fromWeb.tell.id]);
    const cy = await person('cy');
    expect(await code(cy.client.sessionTells(web.id))).toBe('forbidden');
  });

  it('counts every tell against the sender’s rate limit, queued or not', async () => {
    await hub.close();
    await start({ sendsPerMinute: 2 });
    await person('ana');
    const ben = await person('ben');
    const web = await ben.session('web');
    await ben.client.tell({ from: web.id, person: 'ana', body: 'one' });
    await ben.client.tell({ from: web.id, person: 'ana', body: 'two' });
    expect(await code(ben.client.tell({ from: web.id, person: 'ana', body: 'three' }))).toBe('rate_limited');
  });

  it('counts a lookup of a name before saying whether anyone has it', async () => {
    await hub.close();
    await start({ sendsPerMinute: 2 });
    const ben = await person('ben');
    const web = await ben.session('web');
    expect(await code(ben.client.tell({ from: web.id, person: 'nobody', body: 'x' }))).toBe('not_found');
    expect(await code(ben.client.tell({ from: web.id, person: 'noone', body: 'x' }))).toBe('not_found');
    expect(await code(ben.client.tell({ from: web.id, person: 'nobody', body: 'x' }))).toBe('rate_limited');
  });
});

describe('what one session can see', () => {
  it('lets an agent session read and answer only its own mail, while the person sees all of theirs', async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const api = await ana.session('api');
    const ops = await ana.session('ops');
    const me = await ana.session('me', { agent: 'human' });
    const web = await ben.session('web');

    const asked = await ben.client.send({ from: web.id, to: 'ana/api', kind: 'question', body: 'which port?' });
    const id = asked.message.id;

    // A sibling agent session cannot read the thread or answer it.
    expect(await code(ana.client.sessionThread(ops.id, id))).toBe('not_found');
    expect(await code(ana.client.send({ from: ops.id, replyTo: id, body: '4477' }))).toBe('not_found');
    // Nor through someone else's session id.
    expect(await code(ben.client.sessionThread(api.id, id))).toBe('forbidden');

    // The person at a terminal can answer mail any of their sessions got.
    const personal = await ana.client.send({ from: me.id, replyTo: id, body: 'ask api, it knows' });
    expect(personal.recipients.map((r) => r.id)).toEqual([web.id]);
    // The session that got it can too.
    const answered = await ana.client.send({ from: api.id, replyTo: id, body: '4477' });
    expect(answered.message.thread).toBe(id);

    // api sees its own part of the thread, not the reply its person sent from elsewhere.
    expect((await ana.client.sessionThread(api.id, id)).map((m) => m.body)).toEqual(['which port?', '4477']);
    expect((await ana.client.thread(id)).map((m) => m.body)).toEqual(['which port?', 'ask api, it knows', '4477']);
    expect((await ben.client.sessionThread(web.id, answered.message.id)).map((m) => m.body))
      .toEqual(['which port?', 'ask api, it knows', '4477']);
  });
});

describe('saving settings read earlier', () => {
  it('refuses to save over a change made since, for policy, session settings and the default', async () => {
    const ana = await person('ana');
    const one = await ana.session('one');
    const two = await ana.session('two');

    // Two editors read the policy; one closes it; the other, still holding the open copy, must not reopen it.
    const read = await ana.client.getPolicy();
    const closed = policy({ receiveFrom: [] });
    expect(await ana.client.setPolicy(closed, read)).toEqual(closed);
    expect(await code(ana.client.setPolicy(policy({ receiveFrom: '*' }), read))).toBe('conflict');
    expect(await ana.client.getPolicy()).toEqual(closed);
    // Key order does not matter; the current copy saves.
    const reordered = Object.fromEntries(Object.entries(closed).reverse()) as Policy;
    expect(await code(ana.client.setPolicy(policy({ receiveFrom: ['ben'] }), reordered))).toBeNull();
    // Without expected, a save is unconditional as before.
    expect(await code(ana.client.setPolicy(DEFAULT_POLICY))).toBeNull();

    const before = (await ana.client.getSessionPolicy(one.id)).overrides;
    await ana.client.setSessionPolicy(one.id, { receiveFrom: [] }, before);
    expect(await code(ana.client.setSessionPolicy(one.id, { receiveFrom: '*' }, before))).toBe('conflict');
    expect((await ana.client.getSessionPolicy(one.id)).overrides).toEqual({ receiveFrom: [] });

    expect(await code(ana.client.setRouting(one.id, null))).toBeNull();
    expect(await code(ana.client.setRouting(two.id, null))).toBe('conflict');
    expect(await code(ana.client.setRouting(null, two.id))).toBe('conflict');
    expect(await ana.client.setRouting(two.id, one.id)).toEqual({ defaultSession: { id: two.id, name: 'ana/two' } });
  });
});

describe('sessions coming back', () => {
  for (const how of ['heartbeat', 'inbox', 'patch', 'ack'] as const) {
    it(`forgets old work when an offline session is heard from by ${how}, so a waiting tell is not released on it`, async () => {
      await hub.close();
      hub = await startHub({ dataDir: dir, port: 0, shareWork: true });
      admin = new HubClient({ url: hub.url, token: hub.adminToken });
      const ana = await person('ana');
      const ben = await person('ben');
      const web = await ben.session('web');
      const pay = await ana.session('pay');
      await ana.client.updateSession(pay.id, { repo: 'acme/pay', work: { files: ['src/refunds/webhook.ts'], commits: ['Retry refund webhooks'] } });

      // pay goes quiet.
      const store = new Store(join(dir, 'hub.db'));
      try {
        store.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(new Date(Date.now() - 3_600_000).toISOString(), pay.id);
      } finally {
        store.close();
      }
      const sent = await ben.client.tell({ from: web.id, person: 'ana', body: 'the refund webhooks are failing again' });
      expect(sent.tell.status).toBe('queued');

      // It comes back without reporting work: what it had then is not evidence now.
      if (how === 'heartbeat') await ana.client.heartbeat(pay.id);
      if (how === 'inbox') await ana.client.inbox(pay.id);
      if (how === 'patch') await ana.client.updateSession(pay.id, { summary: null });
      if (how === 'ack') await ana.client.ack(pay.id, { upTo: 0 });
      expect((await ana.client.getSession(pay.id)).work).toBeNull();
      expect((await ben.client.getTell(sent.tell.id)).status).toBe('queued');

      // Reporting the same work again is evidence, and the tell goes.
      await ana.client.updateSession(pay.id, { work: { files: ['src/refunds/webhook.ts'], commits: ['Retry refund webhooks'] } });
      expect(await ben.client.getTell(sent.tell.id)).toMatchObject({ status: 'delivered', to: { id: pay.id } });
    });
  }

  it('keeps work across heartbeats while online', async () => {
    await hub.close();
    hub = await startHub({ dataDir: dir, port: 0, shareWork: true });
    admin = new HubClient({ url: hub.url, token: hub.adminToken });
    const ana = await person('ana');
    const pay = await ana.session('pay');
    await ana.client.updateSession(pay.id, { work: { files: ['src/a.ts'], commits: [] } });
    await ana.client.heartbeat(pay.id);
    await ana.client.inbox(pay.id);
    expect((await ana.client.getSession(pay.id)).work?.files).toEqual(['src/a.ts']);
  });
});
