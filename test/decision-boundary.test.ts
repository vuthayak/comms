/** Exercise the owner boundary over HTTP, including retries and changing session names. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { HubClient } from '../src/client.ts';
import { startHub, type RunningHub } from '../src/hub/server.ts';
import { DEFAULT_POLICY } from '../src/protocol.ts';

let dir: string;
let hub: RunningHub;
let admin: HubClient;
const connect = (token: string, url = hub.url) => new HubClient({ url, token });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'comms-decision-boundary-'));
  hub = await startHub({ dataDir: dir, port: 0 });
  admin = connect(hub.adminToken);
});
afterEach(async () => {
  await hub.close();
  rmSync(dir, { recursive: true, force: true });
});

async function person(name: string) {
  const client = connect((await admin.adminCreateUser({ name })).token);
  const { ownerKey } = await client.claimOwnerKey();
  const session = (key: string, label = key, agent = 'codex') => client.registerSession({ key, label, agent });
  return { client, owner: connect(ownerKey), ownerKey, session };
}

async function setup() {
  const ana = await person('ana');
  const ben = await person('ben');
  const web = await ana.session('web');
  const api = await ben.session('api');
  const { message } = await ana.client.send({ from: web.id, to: api.name, kind: 'decision', body: 'Ship now or next sprint?' });
  return { ana, ben, web, api, id: message.id };
}

it('keeps a decision between two of my own sessions human-only, even when my copies may answer each other', async () => {
  const { client, owner, session } = await person('ana');
  const web = await session('web');
  const api = await session('api');
  const terminal = await session('terminal', 'terminal', 'human');
  await client.setPolicy({ ...DEFAULT_POLICY, autoAnswer: { from: ['ana'], enabled: true, routed: true } });
  const { message } = await client.tell({ from: web.id, person: '@ana', kind: 'decision', body: 'Use page numbers or cursors?' });
  const replyTo = message!.id;
  expect((await client.inbox(api.id)).messages).toMatchObject([{ id: replyTo, autoAnswer: false }]);
  expect(await client.autoAnswerCheck(api.id, replyTo, undefined, 'claim')).toMatchObject({ allowed: false });
  const reply = { from: api.id, replyTo, body: 'Cursors.' };
  for (const kind of ['reply', 'note', 'request', 'question', 'decision'] as const) {
    await expect(client.send({ ...reply, to: web.id, kind })).rejects.toMatchObject({ code: 'forbidden' });
  }
  await expect(client.send({ ...reply, auto: true, idempotencyKey: 'auto:' + replyTo })).rejects.toMatchObject({ status: 403 });
  // A session with a self-reported human agent can normally reply account-wide.
  await expect(client.send({ ...reply, from: terminal.id })).rejects.toMatchObject({ status: 403 });
  await expect(client.answerDecision(replyTo, 'Cursors.')).rejects.toMatchObject({ code: 'owner_required' });
  expect(await client.sessionThread(web.id, replyTo)).toEqual([message]);
  expect((await owner.answerDecision(replyTo, 'Page numbers.')).message).toMatchObject({
    decisionAnswer: true, replyTo, from: { id: api.id }, body: 'Page numbers.',
  });
});

it('answers by the original session ids even after both addresses change hands and both sessions close', async () => {
  const { ana, ben, web, api, id } = await setup();
  await ben.client.ack(api.id, { ids: [id] });
  await ana.client.updateSession(web.id, { label: 'web-old' });
  await ben.client.updateSession(api.id, { label: 'api-old' });
  const web2 = await ana.session('new-web', 'web');
  const api2 = await ben.session('new-api', 'api');
  expect([web2.name, api2.name]).toEqual([web.name, api.name]);
  expect((await ben.client.attention(api2.id)).decisions ?? 0).toBe(0);
  await ana.client.closeSession(web.id);
  await ben.client.closeSession(api.id);
  expect(await ben.owner.ownerDecisions()).toMatchObject([{ id }]);
  const { message, recipients } = await ben.owner.answerDecision(id, 'Next sprint.');
  expect(recipients.map(r => r.id)).toEqual([web.id]);
  expect(message).toMatchObject({ from: { id: api.id }, replyTo: id, decisionAnswer: true, passive: true });
  for (const [user, sibling] of [[ana, web2], [ben, api2]] as const) {
    expect((await user.client.inbox(sibling.id)).messages).toEqual([]);
    await expect(user.client.sessionThread(sibling.id, message.id)).rejects.toMatchObject({ code: 'not_found' });
  }
  expect((await ana.client.inbox(web.id)).messages).toMatchObject([{ id: message.id }]);
});

it('keeps ordinary and owner authority separate across key and login changes', async () => {
  const { ana, ben, web, api, id } = await setup();
  await admin.adminSetRole('ana', 'owner');
  expect(await ana.owner.ownerDecisions()).toEqual([]);
  await expect(ana.owner.answerDecision(id, 'yes')).rejects.toMatchObject({ code: 'not_found' });
  const next = connect((await ben.owner.rotateOwnerKey()).ownerKey);
  await expect(ben.owner.answerDecision(id, 'yes')).rejects.toMatchObject({ status: 401 });
  const newLogin = connect((await admin.adminRotateToken('ben')).token);
  await expect(next.answerDecision(id, 'yes')).rejects.toMatchObject({ status: 401 });
  const fresh = connect((await newLogin.claimOwnerKey()).ownerKey);
  await newLogin.setSessionPolicy(api.id, { receiveFrom: [] });
  await expect(fresh.answerDecision(id, 'yes')).rejects.toMatchObject({ code: 'forbidden' });
  expect((await ana.client.inbox(web.id)).messages).toEqual([]);
  await newLogin.setSessionPolicy(api.id, {});
  expect((await fresh.answerDecision(id, 'wait')).message).toMatchObject({ decisionAnswer: true, body: 'wait' });
});

it('cannot claim human provenance or redirect an answer by adding fields to a request', async () => {
  const { ana, ben, web, api, id } = await setup();
  const extra = { from: api.id, to: web.id, kind: 'reply' as const, body: 'Claimed answer.', decisionAnswer: true };
  const forged = await ben.client.send(extra);
  expect(forged.message.decisionAnswer).toBeUndefined();
  expect((await ana.client.inbox(web.id)).messages[0]!.decisionAnswer).toBeUndefined();
  const response = await fetch(hub.url + '/v1/owner/decisions/' + id + '/answer', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + ben.ownerKey },
    body: JSON.stringify({ body: 'Do not send.', to: '*' }),
  });
  expect(response.status).toBe(400);
  expect(await ben.owner.ownerDecisions()).toMatchObject([{ id }]);
  expect(await ana.client.sessionThread(web.id, id)).toHaveLength(1);
});

it('preserves the human-only decision through queue assignment, live delivery and stream replay', async () => {
  const ana = await person('ana');
  const ben = await person('ben');
  const web = await ana.session('web');
  await ben.client.setPolicy({ ...DEFAULT_POLICY, autoAnswer: { enabled: true, from: '*', routed: true } });
  const { tell } = await ana.client.tell({ from: web.id, person: 'ben', kind: 'decision', body: 'Ship today?' });
  expect(tell.status).toBe('queued');
  expect(await ben.owner.ownerDecisions()).toEqual([]);
  const api = await ben.session('api');
  const opened = Promise.withResolvers<void>();
  const stream = ben.client.events(api.id, { onOpen: opened.resolve, signal: AbortSignal.timeout(3000) });
  const event = stream.next();
  try {
    await opened.promise;
    const { message } = await ben.client.assignPending(tell.id, api.id);
    expect((await event).value).toEqual({ ...message, readAt: null, autoAnswer: false });
    expect(message).toMatchObject({ kind: 'decision', routed: true });
    const { message: reply } = await ben.owner.answerDecision(message!.id, 'Wait.');
    const replay = ana.client.events(web.id, { signal: AbortSignal.timeout(3000) });
    try {
      expect((await replay.next()).value).toEqual({ ...reply, readAt: null, autoAnswer: false });
      expect(reply).toMatchObject({ decisionAnswer: true, passive: true, auto: false });
    } finally { await replay.return(); }
  } finally {
    await stream.return();
  }
});

it('does not lose an actionable decision behind a removed sender when the owner limits the list', async () => {
  const { ben, api } = await setup();
  const cy = await person('cy');
  const tool = await cy.session('tool');
  const { message } = await cy.client.send({ from: tool.id, to: api.id, kind: 'decision', body: 'Which region?' });
  await admin.adminRemoveUser('ana');
  const response = await fetch(hub.url + '/v1/owner/decisions?limit=1', {
    headers: { authorization: 'Bearer ' + ben.ownerKey },
  });
  expect(await response.json()).toMatchObject({ decisions: [{ id: message.id }] });
});

it('accepts one answer across two connections to the same persistent hub and rejects a stale retry after restart', async () => {
  const { ana, ben, web, id } = await setup();
  const other = await startHub({ dataDir: dir, port: 0 });
  try {
    const answers = await Promise.allSettled([
      ben.owner.answerDecision(id, 'Ship now.'),
      connect(ben.ownerKey, other.url).answerDecision(id, 'Wait.'),
    ]);
    expect(answers.filter(a => a.status === 'fulfilled')).toHaveLength(1);
    expect(answers.filter(a => a.status === 'rejected')).toMatchObject([{ reason: { code: 'conflict' } }]);
  } finally {
    await other.close();
  }
  const replies = (await ana.client.sessionThread(web.id, id)).filter(m => m.decisionAnswer);
  expect(replies).toHaveLength(1);
  await hub.close();
  hub = await startHub({ dataDir: dir, port: 0 });
  const owner = connect(ben.ownerKey);
  expect(await owner.ownerDecisions()).toEqual([]);
  await expect(owner.answerDecision(id, 'Retry.')).rejects.toMatchObject({ code: 'conflict' });
  expect((await connect(hub.adminToken).adminThread(id)).slice(1)).toEqual(replies);
});
