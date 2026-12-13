/// <reference lib="dom" />
import { test as base, expect, type Page } from '@playwright/test';
import { HubClient } from '../src/client.ts';
import { fixture } from './fixture.ts';

type App = Awaited<ReturnType<typeof fixture>>;
const test = base.extend<{ app: App }>({
  app: async ({}, use) => {
    const app = await fixture();
    try { await use(app); } finally { await app.close(); }
  },
});

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const tab = (page: Page, name: string) => page.getByRole('link', { name, exact: true }).click();

async function connect(page: Page, app: App, token = app.hub.adminToken) {
  await page.goto(app.hub.url);
  await page.getByLabel('Access token').fill(token);
  await button(page, 'Connect').click();
  await expect(page.locator('#health')).toHaveText('Hub online');
}

test('denies bad tokens, restores the current tab and clears private content on sign-out', async ({ page, app }) => {
  const requests: string[] = [];
  page.on('request', r => requests.push(r.url()));
  await page.goto(app.hub.url);
  const token = page.getByLabel('Access token');
  await token.fill('invalid');
  await button(page, 'Show token').click();
  await expect(token).toHaveAttribute('type', 'text');
  await button(page, 'Connect').click();
  await expect(page.locator('#login-error')).toContainText('not accepted');
  await expect(page.locator('#app')).toBeHidden();
  await expect(token).toHaveAttribute('type', 'password');
  await token.fill(app.alex.token);
  await button(page, 'Connect').click();
  await tab(page, 'Messages');
  await expect(page.locator('tbody tr')).toHaveCount(2);
  await page.reload();
  await expect(page.locator('.messages')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('staging environment');
  expect(await page.evaluate(() => Object.values(localStorage).some(v => String(v).startsWith('comms_')))).toBe(false);
  expect(requests.every(url => url.startsWith(app.hub.url + '/') && !url.includes('comms_u_'))).toBe(true);
  await page.locator('#identity').click();
  await button(page, 'Sign out').click();
  await expect(token).toBeVisible();
  await expect(page.locator('body')).not.toContainText('alex/api');
  expect(await page.evaluate(() => sessionStorage.getItem('comms-token'))).toBeNull();
  await page.reload();
  await expect(token).toHaveValue('');
});

test('filters the map and session table together and shows admins read-only conversations', async ({ page, app }) => {
  await connect(page, app);
  const map = page.locator('#map');
  await expect(map.locator('.map-node')).toHaveCount(6);
  for (const text of ['5 online', '1 offline', '4 devices']) await expect(map).toContainText(text);
  await page.keyboard.press('/');
  const search = page.getByRole('searchbox');
  await expect(search).toBeFocused();
  await search.fill('alex-macbook');
  await expect(page.locator('tbody tr')).toHaveCount(2);
  await page.getByLabel('Filter by agent').selectOption('codex');
  await expect(map.locator('.map-node')).toHaveCount(1);
  await expect(map).toContainText('alex/worker');
  await page.getByLabel('Filter by status').selectOption('offline');
  await expect(map).toBeHidden();
  await button(page, 'Clear filters').click();
  await expect(page.locator('tbody tr')).toHaveCount(6);
  await map.getByRole('button', { name: /alex\/api/ }).click();
  await expect(page.getByRole('dialog')).toContainText('feat/webhooks');
  await expect(button(page, 'Edit session')).toHaveCount(0);
  await button(page, 'View messages').click();
  await expect(page.locator('tbody tr')).toHaveCount(2);
  await button(page, 'Open conversation from maya/web').click();
  await expect(page.locator('article')).toHaveCount(2);
  await expect(button(page, 'Reply')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await search.fill('');
  await expect(page.locator('tbody tr')).toHaveCount(3);
  await page.getByLabel('Filter by message type').selectOption('note');
  await expect(page.locator('tbody tr')).toHaveCount(1);
});

test('creates, replaces, and revokes a user token with explicit confirmation', async ({ page, app }) => {
  await connect(page, app);
  await tab(page, 'Users');
  await button(page, 'Add user').click();
  await page.getByLabel(/^Handle/).fill('alex');
  await button(page, 'Create user').click();
  await expect(page.locator('dialog [role=alert]')).not.toBeEmpty();
  await page.getByLabel(/^Handle/).fill('test.user-1');
  await page.getByLabel('Display name').fill('<b>Taylor</b>');
  await button(page, 'Create user').click();
  const secret = page.getByLabel('New token');
  await expect(secret).toBeVisible();
  await page.keyboard.press('Escape');
  const original = new HubClient({ url: app.hub.url, token: await secret.inputValue() });
  expect((await original.me()).name).toBe('test.user-1');
  await button(page, 'Done').click();
  await expect(secret).toHaveCount(0);
  await expect(page.locator('tbody b')).toHaveCount(0);
  const open = button(page, 'Manage user <b>Taylor</b>');
  await open.click();
  await button(page, 'Replace token').click();
  await button(page, 'Replace token').click();
  const next = new HubClient({ url: app.hub.url, token: await secret.inputValue() });
  expect((await next.me()).name).toBe('test.user-1');
  await expect(original.me()).rejects.toMatchObject({ status: 401 });
  await button(page, 'Done').click();
  await open.click();
  await button(page, 'Remove user').click();
  const confirm = page.getByLabel('Type test.user-1 to confirm');
  await confirm.fill('test');
  await button(page, 'Remove user').click();
  await expect(page.locator('dialog [role=alert]')).toContainText('does not match');
  await confirm.fill('test.user-1');
  await button(page, 'Remove user').click();
  await expect(open).toHaveCount(0);
  await expect(next.me()).rejects.toMatchObject({ status: 401 });
});

test('only owners can edit and mark sessions offline', async ({ page, app }) => {
  await connect(page, app, app.alex.token);
  await expect(page.getByRole('link', { name: 'Users' })).toHaveCount(0);
  await button(page, 'Open session maya/web').click();
  await expect(button(page, 'Edit session')).toHaveCount(0);
  await button(page, 'Close').click();
  await button(page, 'Open session alex/api').click();
  await button(page, 'Edit session').click();
  await page.getByLabel(/^Label/).fill('api-dev');
  await page.getByLabel(/^Status update/).fill('Fixing <em>webhooks</em>');
  await button(page, 'Save changes').click();
  await expect(page.locator('tbody')).toContainText('Fixing <em>webhooks</em>');
  await expect(page.locator('tbody em')).toHaveCount(0);
  await button(page, 'Open session alex/api-dev').click();
  await button(page, 'Mark offline').click();
  await button(page, 'Mark offline').click();
  await expect(page.locator('#map')).toContainText('2 offline');
  expect(await app.alex.client.getSession(app.sessions[0]!.id)).toMatchObject({ status: 'offline', name: 'alex/api-dev' });
});

test('sends and replies as the browser, leaving agent deliveries unread', async ({ page, app }) => {
  const { alex, maya, sessions } = app;
  await connect(page, app, alex.token);
  await button(page, 'New message').click();
  await page.getByLabel('Recipient').selectOption(sessions[1]!.id);
  await page.getByLabel('Message type', { exact: true }).selectOption('question');
  await page.locator('textarea').fill('Can you check the invoice?');
  await button(page, 'Send message').click();
  await expect(page.locator('.messages')).toContainText('Can you check the invoice?');
  const sent = (await maya.client.inbox(sessions[1]!.id)).messages.at(-1)!;
  expect(sent).toMatchObject({ kind: 'question', from: { agent: 'human', name: 'alex/browser' } });
  await maya.client.send({ from: sessions[1]!.id, replyTo: sent.id, body: 'Which invoice?' });
  await button(page, 'Refresh').click();
  await page.getByText('Which invoice?', { exact: true }).click();
  await expect(page.locator('article')).toHaveCount(2);
  await expect.poll(async () => (await alex.client.inbox(sent.from.id)).messages.length).toBe(0);
  await button(page, 'Reply').click();
  await page.locator('textarea').fill('The latest one.');
  await button(page, 'Send reply').click();
  await expect(page.locator('.messages')).toContainText('The latest one.');
  expect((await maya.client.thread(sent.id)).at(-1)).toMatchObject({ body: 'The latest one.', from: { id: sent.from.id } });
  await button(page, 'Open conversation from alex/api').click();
  await expect(page.locator('article')).toHaveCount(2);
  expect((await alex.client.inbox(sessions[0]!.id)).messages).toHaveLength(1);
});

test('recovers after losing network access and signs out after token replacement', async ({ page, app }) => {
  await connect(page, app, app.maya.token);
  const route = '**/v1/sessions?*';
  await page.route(route, r => r.abort());
  await button(page, 'Refresh').click();
  await expect(page.locator('#offline')).toBeVisible();
  await expect(page.locator('tbody tr')).toHaveCount(6);
  await page.unroute(route);
  await button(page, 'Refresh').click();
  await expect(page.locator('#offline')).toBeHidden();
  await app.admin.adminRotateToken('maya');
  await button(page, 'Refresh').click();
  await expect(page.getByLabel('Access token')).toBeVisible();
  await expect(page.locator('tbody')).toHaveCount(0);
});

test('handles an empty hub and explains setup without embedding a token', async ({ page, app }) => {
  for (const u of await app.admin.adminListUsers()) await app.admin.adminRemoveUser(u.name);
  await connect(page, app);
  await expect(page.getByText('No sessions yet')).toBeVisible();
  await button(page, 'Connect device').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('comms login --url ' + app.hub.url + ' --token-stdin');
  await expect(dialog).not.toContainText(app.hub.adminToken);
  await button(page, 'Close').click();
  await tab(page, 'Users');
  await expect(page.getByText('Add your first user')).toBeVisible();
});

test('fits narrow screens, paginates longer lists and expands the network', async ({ page, app }) => {
  for (let n = 1; n <= 25; n++) {
    await app.sam.client.registerSession({ key: 'worker-' + n, label: 'queue-' + n, agent: 'custom', host: 'x'.repeat(200) });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await connect(page, app);
  await expect(page.locator('tbody tr')).toHaveCount(30);
  await button(page, 'Next').click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await button(page, '+25 more').click();
  await button(page, 'Next sessions').click();
  await expect(page.getByRole('dialog')).toContainText('Page 2 of 6');
  await button(page, 'Close').click();
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    for (const name of ['Sessions', 'Users', 'Messages']) {
      await tab(page, name);
      await expect(page.locator('table.' + name.toLowerCase())).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
  }
});

test('a browser can join without an agent, keep its address and avoid messaging itself', async ({ page, app }) => {
  for (const name of ['alex', 'maya', 'sam', 'noa']) await app.admin.adminRemoveUser(name);
  const first = await app.admin.adminCreateUser({ name: 'first' });
  const second = await app.admin.adminCreateUser({ name: 'second' });
  await connect(page, app, first.token);
  await expect(button(page, 'New message')).toBeDisabled();
  expect(await app.admin.adminListSessions()).toHaveLength(0);
  await button(page, 'Connect device').click();
  await button(page, 'Join from this browser').click();
  await button(page, 'Open session first/browser').click();
  await button(page, 'Edit session').click();
  await page.getByLabel(/^Label/).fill('laptop');
  await button(page, 'Save changes').click();
  await expect(button(page, 'Open session first/laptop')).toBeVisible();
  await page.reload();
  await expect(button(page, 'Open session first/laptop')).toBeVisible();
  await expect(button(page, 'New message')).toBeDisabled();
  const other = await page.context().newPage();
  await connect(other, app, second.token);
  await button(other, 'Open session first/laptop').click();
  await button(other, 'Message').click();
  await other.locator('textarea').fill('Checking in');
  await button(other, 'Send message').click();
  await expect(other.locator('.messages')).toContainText('Checking in');
  await tab(page, 'Messages');
  await button(page, 'Open conversation from second/browser').click();
  await button(page, 'Reply').click();
  await page.locator('textarea').fill('All set');
  await button(page, 'Send reply').click();
  await expect(page.locator('.messages')).toContainText('All set');
  await page.reload();
  await button(page, 'Open conversation from first/laptop').click();
  await expect(button(page, 'Reply')).toHaveCount(1);
  expect((await app.admin.adminListSessions()).map(s => s.name).sort()).toEqual(['first/laptop', 'second/browser']);
});

test('retries a send safely when a confirmation is lost', async ({ page, app }) => {
  await connect(page, app, app.alex.token);
  await button(page, 'Open session maya/web').click();
  await button(page, 'Message').click();
  await page.locator('textarea').fill('Retry me');
  await page.route('**/v1/messages', async route => {
    await route.fetch();
    await route.abort();
  }, { times: 1 });
  await button(page, 'Send message').click();
  await expect(page.locator('dialog [role=alert]')).toContainText('Could not reach');
  await button(page, 'Send message').click();
  await expect(page.locator('.messages')).toContainText('Retry me');
  const got = await app.maya.client.inbox(app.sessions[1]!.id);
  expect(got.messages.filter(m => m.body === 'Retry me')).toHaveLength(1);
});

test('an open conversation updates in place without consuming agent mail', async ({ page, app }) => {
  await page.clock.install();
  await connect(page, app, app.alex.token);
  await tab(page, 'Messages');
  await button(page, 'Open conversation from alex/api').click();
  await expect(page.locator('article')).toHaveCount(2);
  const original = (await app.alex.client.myMessages())[0]!;
  await app.maya.client.send({ from: app.sessions[1]!.id, replyTo: original.id, body: 'Follow-up while open' });
  await page.clock.fastForward(5100);
  await expect(page.locator('article')).toHaveCount(3);
  await expect(page.locator('article').last()).toContainText('Follow-up while open');
  await page.clock.fastForward(5100);
  await expect(page.locator('article')).toHaveCount(3);
  expect((await app.alex.client.inbox(app.sessions[0]!.id)).messages).toHaveLength(2);
});

test('editing a label preserves a concurrent status update and finds earlier conversations', async ({ page, app }) => {
  await connect(page, app, app.alex.token);
  await button(page, 'Open session alex/api').click();
  await button(page, 'Edit session').click();
  await page.getByLabel(/^Label/).fill('renamed');
  await app.alex.client.updateSession(app.sessions[0]!.id, { summary: 'Just updated by the agent' });
  await button(page, 'Save changes').click();
  await expect(page.locator('tbody')).toContainText('Just updated by the agent');
  await button(page, 'Open session alex/renamed').click();
  await button(page, 'View messages').click();
  await expect(button(page, 'Open conversation from alex/api')).toBeVisible();
});

test('can retry after a failed network check when reloading the current tab', async ({ page, app }) => {
  await connect(page, app, app.alex.token);
  await page.route('**/v1/me', route => route.abort(), { times: 1 });
  await page.reload();
  await expect(page.locator('#login-error')).toContainText('Could not reach');
  await expect(page.getByLabel('Access token')).toHaveAttribute('type', 'password');
  await button(page, 'Connect').click();
  await expect(page.locator('table.sessions')).toBeVisible();
});
