/// <reference lib="dom" />
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, test, type Page } from '@playwright/test';
import { agentFixture } from '../test/agent-fixture.ts';
import { HubClient } from '../src/client.ts';

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const routed = (page: Page) => page.getByRole('switch', { name: 'Answer questions routed by name', exact: true });
const automatic = (page: Page) => page.getByRole('switch', { name: 'Automatic answers', exact: true });
const direct = { enabled: true, from: ['jay'] };

test('dashboard keeps direct consent separate from routed answers and refuses a stale opt-in', async ({ page }) => {
  const app = await agentFixture();
  try {
    const session = await app.client.registerSession({ key: 'api', label: 'api', agent: 'claude-code' });
    await page.goto(app.hub.url);
    await page.getByLabel('Access token').fill(app.env.COMMS_TOKEN);
    await button(page, 'Connect').click();
    const open = async () => {
      await page.locator('#identity').click();
      await button(page, 'Permissions').click();
      await expect(automatic(page)).toBeVisible();
    };
    const save = async () => {
      await button(page, 'Save permissions').click();
      await expect(page.getByRole('dialog')).toBeHidden();
    };
    await open();
    await expect(routed(page)).toBeHidden();
    await automatic(page).check();
    await expect(routed(page)).toBeVisible();
    await expect(routed(page)).not.toBeChecked();
    await page.getByLabel('Answer questions from', { exact: true }).selectOption('some');
    await page.getByLabel('Answer questions from handles').fill('jay');
    await save();
    expect((await app.client.getPolicy()).autoAnswer).toEqual(direct);

    await open();
    await routed(page).check();
    await save();
    const allowed = await app.client.getPolicy();
    expect(allowed.autoAnswer).toEqual({ ...direct, routed: true });
    const { tell } = await app.other.tell({ from: app.peer.id, person: 'ann', kind: 'question', body: 'Which branch?' });
    expect(await app.client.autoAnswerCheck(session.id, tell.messageId!)).toMatchObject({ allowed: true });

    await open();
    await expect(routed(page)).toBeChecked();
    const revoked = await app.client.setPolicy({ ...allowed, autoAnswer: { ...direct, routed: false } });
    await page.getByLabel('Requests from', { exact: true }).selectOption('none');
    await button(page, 'Save permissions').click();
    await expect(page.getByRole('dialog').getByRole('alert')).toContainText('changed');
    expect(await app.client.getPolicy()).toEqual(revoked);
    expect(await app.client.autoAnswerCheck(session.id, tell.messageId!)).toMatchObject({ allowed: false });
  } finally {
    await app.close();
  }
});

test('desktop limits routed answers to the selected session and restores account defaults on reset', async ({ page }) => {
  const app = await agentFixture();
  const child = spawn(process.execPath, [resolve('src/cli/main.ts'), 'desktop', '--no-open'], {
    cwd: app.home, env: app.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<void>(done => child.once('exit', () => done()));
  try {
    const register = (label: string) => app.client.registerSession({ key: label, label, agent: 'codex', repo: 'team/api' });
    const one = await register('first');
    const two = await register('second');
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('http://127.0.0.1:')) { await page.goto(line); break; }
    }
    await button(page, 'Permissions').click();
    await expect(routed(page)).toBeHidden();
    await automatic(page).check();
    await expect(routed(page)).toBeVisible();
    await expect(routed(page)).not.toBeChecked();
    await page.getByLabel('Answer questions from', { exact: true }).selectOption('some');
    await page.getByLabel('Answer questions from handles').fill('jay');
    await button(page, 'Save permissions').click();
    await expect(page.locator('#toast')).toHaveText('Permissions saved');
    expect((await app.client.getPolicy()).autoAnswer).toEqual(direct);

    await button(page, 'Overview').click();
    const open = () => button(page, 'Open session ann/first').click();
    const save = async () => {
      await button(page, 'Save permissions').click();
      await expect(page.getByRole('dialog')).toBeHidden();
    };
    await open();
    const mode = page.getByLabel('Automatic answers', { exact: true });
    await mode.selectOption('on');
    await expect(routed(page)).toBeVisible();
    await expect(routed(page)).not.toBeChecked();
    await routed(page).check();
    await save();
    const optedIn = { ...direct, routed: true };
    expect((await app.client.getSessionPolicy(one.id)).overrides).toEqual({ autoAnswer: optedIn });
    expect((await app.client.getSessionPolicy(two.id)).policy.autoAnswer).toEqual(direct);
    expect((await app.client.getPolicy()).autoAnswer).toEqual(direct);

    await open();
    await expect(routed(page)).toBeChecked();
    await page.getByLabel('Requests from', { exact: true }).selectOption('none');
    await save();
    expect((await app.client.getSessionPolicy(one.id)).overrides).toEqual({ autoAnswer: optedIn, receiveRequestsFrom: [] });
    await open();
    await button(page, 'Use defaults').click();
    await expect(routed(page)).toBeHidden();
    await save();
    expect((await app.client.getSessionPolicy(one.id)).overrides).toEqual({});
  } finally {
    child.kill('SIGTERM');
    await exited;
    await app.close();
  }
});

test('a personal decision survives reading and cancellation, then sends only the reviewed wording', async ({ page }) => {
  const app = await agentFixture();
  const child = spawn(process.execPath, [resolve('src/cli/main.ts'), 'desktop', '--no-open'], {
    cwd: app.home, env: app.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<void>(done => child.once('exit', () => done()));
  try {
    const api = await app.client.registerSession({ key: 'api', label: 'api', agent: 'claude-code' });
    const { message } = await app.other.tell({ person: 'ann', from: app.peer.id, kind: 'decision',
      body: 'Keep <b>offset</b> until launch?' });
    await app.client.ack(api.id, { ids: [message!.id] });
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('http://127.0.0.1:')) { await page.goto(line); break; }
    }
    await button(page, 'Routing').click();
    const dialog = page.getByRole('dialog');
    await button(page, 'Decisions').click();
    await button(page, 'Enable approvals').click();
    await button(page, 'Enable on this computer').click();
    await expect(dialog.getByText('Keep <b>offset</b> until launch?', { exact: true })).toBeVisible();
    await button(page, 'Answer').click();
    const reply = page.getByRole('textbox', { name: /Your answer/ });
    await expect(reply).toHaveValue('');
    await reply.fill('Unsent text');
    await button(page, 'Review answer').click();
    await button(page, 'Cancel').click();
    expect((await app.other.inbox(app.peer.id)).messages).toEqual([]);
    await button(page, 'Decisions').click();
    await button(page, 'Answer').click();
    await expect(reply).toHaveValue('');
    await reply.fill('Maybe');
    await button(page, 'Review answer').click();
    await button(page, 'Edit answer').click();
    await reply.fill('Keep offset until launch.');
    await button(page, 'Review answer').click();
    await expect(dialog.getByText('Keep offset until launch.', { exact: true })).toBeVisible();
    await button(page, 'Send to @jay').click();
    await expect(dialog).toBeHidden();
    expect((await app.other.inbox(app.peer.id)).messages).toMatchObject([{ kind: 'reply', from: { id: api.id }, decisionAnswer: true,
      replyTo: message!.id, body: 'Keep offset until launch.' }]);
    await button(page, 'Decisions').click();
    await expect(dialog).toContainText('No decisions waiting');
    await button(page, 'Close').click();
    await button(page, 'New message').click();
    const ttl = page.getByLabel('Expires after');
    await expect(ttl).toBeHidden();
    await page.getByLabel('Message type').selectOption('decision');
    await expect(ttl).toHaveValue('604800');
    await ttl.selectOption('3600');
    await page.getByPlaceholder('Name or @handle').fill('Jay');
    await page.getByPlaceholder('What choice do you need this person to make?').fill('Which plan should we ship?');
    await button(page, 'Ask for a decision').click();
    await expect(dialog).toBeHidden();
    const request = (await app.other.inbox(app.peer.id)).messages.at(-1)!;
    expect(request).toMatchObject({ kind: 'decision', autoAnswer: false, decisionStatus: 'pending' });
    expect(Date.parse(request.decisionExpiresAt!) - Date.parse(request.createdAt)).toBeCloseTo(3_600_000, -3);
    const receipt = page.locator('.route-receipt');
    await expect(receipt).toContainText('Decision pending');
    const { ownerKey } = await app.other.claimOwnerKey();
    await new HubClient({ url: app.hub.url, token: ownerKey }).declineDecision(request.id);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(receipt).toContainText('Decision declined');
    await expect(page.locator('.route-activity')).toContainText('Decision declined');
    await expect(receipt).not.toContainText('Decision answered');
  } finally {
    child.kill('SIGTERM');
    await exited;
    await app.close();
  }
});

test('declining needs confirmation and a stale answer cannot override it', async ({ page }) => {
  const app = await agentFixture();
  const child = spawn(process.execPath, [resolve('src/cli/main.ts'), 'desktop', '--no-open'], {
    cwd: app.home, env: app.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<void>(done => child.once('exit', () => done()));
  try {
    await app.client.registerSession({ key: 'api', label: 'api', agent: 'codex' });
    const { message, tell } = await app.other.tell({ person: 'ann', from: app.peer.id, kind: 'decision',
      body: 'Switch before launch?', decisionTtlSeconds: 900 });
    const second = await page.context().newPage();
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('http://127.0.0.1:')) { await page.goto(line); await second.goto(line); break; }
    }
    await button(page, 'Routing').click();
    await button(page, 'Decisions').click();
    await button(page, 'Enable approvals').click();
    await button(page, 'Enable on this computer').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Expires');
    await button(page, 'Decline').click();
    await expect(dialog).toContainText('Declined. No decision was made.');
    await button(page, 'Cancel').click();
    expect((await app.other.inbox(app.peer.id)).messages).toEqual([]);
    await button(second, 'Routing').click();
    await button(second, 'Decisions').click();
    await button(second, 'Answer').click();
    await second.getByRole('textbox', { name: /Your answer/ }).fill('Unsent answer');
    await button(second, 'Review answer').click();
    await button(page, 'Decisions').click();
    await button(page, 'Decline').click();
    await button(page, 'Decline decision').click();
    await expect(dialog).toBeHidden();
    await button(second, 'Send to @jay').click();
    await expect(second.getByRole('dialog').getByRole('alert')).toContainText('no longer waiting');
    await button(second, 'Refresh decisions').click();
    await expect(second.getByRole('dialog')).toContainText('No decisions waiting');
    expect(await app.other.getTell(tell.id)).toMatchObject({ status: 'delivered', decisionStatus: 'declined' });
    const { messages } = await app.other.inbox(app.peer.id);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ decisionDeclined: true, passive: true, replyTo: message!.id, body: 'Declined. No decision was made.' });
    expect(messages[0]?.decisionAnswer).toBeFalsy();
  } finally {
    child.kill('SIGTERM');
    await exited;
    await app.close();
  }
});
