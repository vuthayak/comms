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

test('session permissions are private, editable from the map and table, and independent of the repository', async ({ page, app }) => {
  const [first] = app.sessions;
  const second = await app.alex.client.registerSession({ agent: first!.agent, repo: first!.repo, label: 'review', key: 'other-thread' });
  await connect(page, app, app.alex.token);
  await button(page, 'Open session maya/web').click();
  await expect(page.getByText('Session permissions', { exact: true })).toHaveCount(0);
  await button(page, 'Close').click();
  await page.locator('#map').getByRole('button', { name: /alex\/api/ }).click();
  await page.getByLabel('Messages from', { exact: true }).selectOption('none');
  await button(page, 'Save permissions').click();
  await expect(page.locator('#toast')).toContainText('alex/api');
  expect((await app.alex.client.getSessionPolicy(first!.id)).overrides).toEqual({ receiveFrom: [] });
  expect((await app.alex.client.getSessionPolicy(second.id)).overrides).toEqual({});
  await expect(app.maya.client.send({ from: app.sessions[1]!.id, to: first!.id, body: 'hi' })).rejects.toMatchObject({ status: 403 });
  await app.maya.client.send({ from: app.sessions[1]!.id, to: second.id, body: 'hi' });
  await button(page, 'Open session alex/api').click();
  await expect(page.getByLabel('Messages from', { exact: true })).toHaveValue('none');
  await button(page, 'Use defaults').click();
  await button(page, 'Save permissions').click();
  await expect(page.getByRole('dialog')).not.toBeVisible();
  expect((await app.alex.client.getSessionPolicy(first!.id)).overrides).toEqual({});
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

test('direct decisions carry the chosen deadline and update the open thread on decline', async ({ page, app }) => {
  await page.clock.install();
  const { alex, maya, sessions } = app;
  await connect(page, app, alex.token);
  await button(page, 'New message').click();
  await page.getByLabel('Recipient').selectOption(sessions[1]!.id);
  const kind = page.getByLabel('Message type', { exact: true });
  const ttl = page.getByLabel('Expires after');
  await kind.selectOption('decision');
  await ttl.selectOption('2592000');
  await expect(page.getByRole('dialog')).not.toContainText('expires early');
  await kind.selectOption('note');
  await expect(ttl).toBeHidden();
  await kind.selectOption('decision');
  await page.locator('textarea').fill('Which rollout plan?');
  // A hub without deadline support would silently discard the requested TTL.
  await page.route('**/v1/health', route => route.fulfill({ json: { ok: true } }), { times: 1 });
  await button(page, 'Ask for a decision').click();
  await expect(page.locator('dialog [role=alert]')).toContainText(/deadline/i);
  expect((await maya.client.inbox(sessions[1]!.id)).messages.some(m => m.kind === 'decision')).toBe(false);
  await button(page, 'Ask for a decision').click();
  await page.getByText('Which rollout plan?', { exact: true }).click();
  const request = (await maya.client.inbox(sessions[1]!.id)).messages.at(-1)!;
  expect(request.decisionStatus).toBe('pending');
  expect(Date.parse(request.decisionExpiresAt!) - Date.parse(request.createdAt)).toBeCloseTo(2_592_000_000, -3);
  const original = page.locator('dialog article').first();
  await expect(original).toContainText('Expires');
  const { ownerKey } = await maya.client.claimOwnerKey();
  await new HubClient({ url: app.hub.url, token: ownerKey }).declineDecision(request.id);
  await page.clock.fastForward(5100);
  await expect(page.locator('dialog article')).toHaveCount(2);
  await expect(original).toContainText('declined');
  await expect(original).not.toContainText('Expires');
  await expect(page.locator('dialog article').last()).toContainText('Declined. No decision was made.');
  await expect(page.getByRole('dialog')).not.toContainText('Human decision');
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
  await expect(button(page, 'New message')).toBeEnabled();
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
  await expect(button(page, 'New message')).toBeEnabled();
  await button(page, 'New message').click();
  await expect(page.getByLabel('Recipient')).toHaveCount(0);
  await page.getByLabel('Person', { exact: true }).fill('second');
  await page.locator('textarea').fill('Offline update');
  await button(page, 'Send message').click();
  await expect(page.locator('.route-receipt')).toContainText('queued');
  await button(page, 'Close').click();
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

test('an owner invites from the dashboard and a teammate joins from the link', async ({ page, app, browser }) => {
  await app.admin.adminSetRole('alex', 'owner');
  await connect(page, app, app.alex.token);
  await button(page, 'Invite').click();
  await page.getByLabel(/^Handle/).fill('zoe');
  await page.getByLabel('Expires after').selectOption('1800');
  await button(page, 'Create link').click();
  const field = page.getByRole('textbox', { name: 'Invitation link' });
  await expect(page.getByRole('dialog')).toContainText('works on this computer only');
  const link = await field.inputValue();
  expect(link).toMatch(new RegExp('^' + app.hub.url + '/#join=ci_[A-Za-z0-9_-]{43}$'));
  await button(page, 'Done').click();

  const other = await browser.newContext();
  const guest = await other.newPage();
  const requests: string[] = [];
  guest.on('request', r => requests.push(r.url()));
  await guest.goto(link);
  await expect(guest.getByRole('dialog')).toContainText('@alex invited you');
  expect(await guest.evaluate(() => location.hash)).toBe('');
  await expect(guest.getByLabel(/^Your handle/)).toHaveValue('zoe');
  await expect(guest.getByLabel(/^Your handle/)).toHaveAttribute('readonly', '');
  await guest.getByLabel('Display name').fill('Zoe Park');
  await button(guest, 'Join').click();
  await expect(guest.getByRole('dialog')).toContainText('Welcome, @zoe');
  const token = await guest.getByLabel('Your token').inputValue();
  expect(token).toMatch(/^comms_u_/);
  expect(requests.some(url => url.includes('ci_'))).toBe(false);
  await button(guest, 'Open dashboard').click();
  await expect(guest.locator('#health')).toHaveText('Hub online');
  await expect(guest.locator('#identity')).toContainText('Zoe Park');
  await guest.locator('#identity').click();
  await expect(button(guest, 'Invitations')).toHaveCount(0);
  await expect(button(guest, 'Hub settings')).toHaveCount(0);

  const reuse = await other.newPage();
  await reuse.goto(link);
  await expect(reuse.getByRole('dialog')).toContainText('Invitation unavailable');
  await other.close();

  await page.locator('#identity').click();
  await button(page, 'Invitations').click();
  await expect(page.getByRole('dialog')).toContainText('@zoe');
  await expect(page.getByRole('dialog')).toContainText('used');
  await button(page, 'New invitation').click();
  await button(page, 'Create link').click();
  await button(page, 'Done').click();
  await page.locator('#identity').click();
  await button(page, 'Invitations').click();
  await button(page, 'Revoke').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Revoke', exact: true }).click();
  await expect(page.locator('#toast')).toHaveText('Invitation revoked');
  expect((await app.admin.listInvites(true)).map(i => i.status).sort()).toEqual(['revoked', 'used']);
});

test('people set their own permissions and the admin manages roles and hub settings', async ({ page, app }) => {
  await connect(page, app, app.maya.token);
  await expect(button(page, 'Invite')).toHaveCount(0);
  await page.locator('#identity').click();
  await button(page, 'Permissions').click();
  await page.getByLabel('Messages from', { exact: true }).selectOption('some');
  await page.getByLabel('Messages from handles').fill('alex, @sam');
  await page.getByRole('switch', { name: 'Automatic answers' }).check();
  await page.getByLabel('Answer questions from', { exact: true }).selectOption('some');
  await page.getByLabel('Answer questions from handles').fill('alex');
  await button(page, 'Save permissions').click();
  await expect(page.locator('#toast')).toHaveText('Permissions saved');
  expect(await app.maya.client.getPolicy()).toEqual({
    receiveFrom: ['alex', 'sam'], receiveRequestsFrom: '*', autoAnswer: { enabled: true, from: ['alex'] },
  });
  await page.locator('#identity').click();
  await button(page, 'Permissions').click();
  await page.getByLabel('Messages from handles').fill('Not Valid');
  await button(page, 'Save permissions').click();
  await expect(page.getByRole('dialog').locator('.error')).toContainText('valid handles');
  await button(page, 'Cancel').click();

  await page.locator('#identity').click();
  await button(page, 'Sign out').click();
  await connect(page, app);
  await page.locator('#identity').click();
  await button(page, 'Hub settings').click();
  await expect(page.getByRole('dialog')).toContainText('This computer only');
  await page.getByRole('switch', { name: 'Share work context' }).check();
  await button(page, 'Save settings').click();
  await expect(page.locator('#toast')).toHaveText('Hub settings saved');
  expect((await app.admin.hubSettings(true)).shareWork).toBe(true);

  await tab(page, 'Users');
  await button(page, 'Manage user Noa Brooks').click();
  await expect(page.getByRole('dialog')).toContainText('Member');
  await button(page, 'Make owner').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Make owner', exact: true }).click();
  await expect(page.locator('#toast')).toHaveText('@noa is now an owner');
  expect((await app.noa.client.me()).role).toBe('owner');
});

test('the connect panel covers every agent and the setup check', async ({ page, app }) => {
  await connect(page, app, app.sam.token);
  await button(page, 'Connect device').click();
  const dialog = page.getByRole('dialog');
  const claude = dialog.locator('section.connect-family');
  await expect(claude.getByText('Claude', { exact: true })).toHaveCount(1);
  await expect(claude.locator('code')).toHaveText(['comms install claude', 'comms install claude-desktop']);
  for (const command of ['comms init', 'comms install claude', 'comms install codex', 'comms install antigravity', 'comms install cursor', 'comms install claude-desktop', 'comms doctor']) {
    await expect(dialog.locator('code', { hasText: new RegExp('^' + command + '$') })).toHaveCount(1);
  }
});

test('routes by name, shows a private queue, and assigns once without a broadcast', async ({ page, app }) => {
  const { sessions, alex, maya } = app;
  await connect(page, app, maya.token);
  const send = async (person: string, body: string) => {
    await button(page, 'New message').click();
    await page.getByLabel('Person', { exact: true }).fill(person);
    await page.locator('textarea').fill(body);
    await button(page, 'Send message').click();
  };
  await send('Alex Chen', 'The webhook retries are ready');
  await expect(page.locator('.messages')).toContainText('Routed');
  await expect(page.locator('#activity')).toContainText('alex/api');
  expect((await alex.client.inbox(sessions[0]!.id)).messages.at(-1)).toMatchObject({
    from: { name: 'maya/browser' }, body: 'The webhook retries are ready', routed: true,
  });
  expect((await alex.client.inbox(sessions[4]!.id)).messages).toHaveLength(0);
  await send('@alex', 'Hi <b>there</b>');
  await expect(page.locator('dialog .route-activity')).toContainText('Queued');
  await expect(page.locator('.route-receipt').first()).toContainText('queued');
  await button(page, 'Close').click();
  const owner = await page.context().newPage();
  await connect(owner, app, alex.token);
  await tab(owner, 'Messages');
  await button(owner, 'Routing').click();
  const pending = owner.locator('.route-mail');
  await expect(pending).toContainText('Hi <b>there</b>');
  await expect(pending.locator('b')).toHaveCount(0);
  expect(await owner.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain('there</b>');
  await pending.getByRole('combobox').selectOption(sessions[4]!.id);
  await button(owner, 'Assign').click();
  await expect(pending).toHaveCount(0);
  expect((await alex.client.inbox(sessions[4]!.id)).messages).toMatchObject([{ body: 'Hi <b>there</b>', routed: true }]);
  await owner.getByLabel('Fallback session', { exact: true }).selectOption(sessions[0]!.id);
  await button(owner, 'Save fallback').click();
  await expect.poll(async () => (await alex.client.routing()).defaultSession?.id).toBe(sessions[0]!.id);
  await owner.close();
  await button(page, 'Routing').click();
  await expect(page.locator('.route-receipt').first()).toContainText('alex/worker');
  await button(page, 'Show on map').first().click();
  await expect(page.locator('.map-node[data-leg="out"]')).toContainText('alex/worker');
  expect((await maya.client.tells()).length).toBe(2);
});

test('the session map follows my own new receipts and leaves old and unrelated traffic alone', async ({ page, app }) => {
  const { maya, alex, sessions } = app;
  const send = (body: string) => maya.client.tell({ from: sessions[1]!.id, person: 'Alex', body });
  await send('Review the webhook retries');
  await connect(page, app, maya.token);
  const activity = page.locator('#activity .route-activity');
  const refresh = async () => {
    await page.locator('#refresh').click();
    await expect(page.locator('#refresh')).toBeEnabled();
  };
  await alex.client.tell({ from: sessions[0]!.id, person: 'Sam', body: 'Private note' });
  await refresh();
  await expect(activity).toBeHidden();
  const { tell } = await send('Thanks!');
  await refresh();
  await expect(activity).toContainText('Queued');
  await expect(page.locator('.route-clock')).toBeVisible();
  await expect(page.locator('.map-node[data-leg="out"]')).toHaveCount(0);
  await alex.client.assignPending(tell.id, sessions[4]!.id);
  await refresh();
  await expect(activity).toContainText('Delivered');
  await expect(page.locator('.map-node[data-leg="in"]')).toContainText('maya/web');
  await expect(page.locator('.map-node[data-leg="out"]')).toContainText('alex/worker');
  await expect(page.locator('body')).not.toContainText('Thanks!');
  await button(page, 'Clear route').click();
  await refresh();
  await expect(activity).toBeHidden();
  await expect(page.locator('#map [data-leg]')).toHaveCount(0);
});

test('ambiguous names stay unsent until the sender supplies an exact handle', async ({ page, app }) => {
  await app.admin.adminCreateUser({ name: 'other', displayName: 'Alex Rivera' });
  await connect(page, app, app.sam.token);
  await button(page, 'New message').click();
  const person = page.getByLabel('Person', { exact: true });
  await person.fill('Alex');
  await page.locator('textarea').fill('Check the worker backoff');
  await button(page, 'Send message').click();
  await expect(page.locator('dialog [role=alert]')).toContainText('@handle');
  expect(await app.sam.client.tells()).toEqual([]);
  await person.fill('@alex');
  await button(page, 'Send message').click();
  await expect(page.locator('.messages')).toContainText('worker backoff');
  expect((await app.sam.client.tells()).map(t => t.to?.name)).toEqual(['alex/worker']);
});

test('an old permissions form cannot undo a later revocation', async ({ page, app }) => {
  const client = app.maya.client;
  const initial = { ...await client.getPolicy(), autoAnswer: { enabled: true, from: ['alex'] } };
  await client.setPolicy(initial);
  await connect(page, app, app.maya.token);
  await page.locator('#identity').click();
  await button(page, 'Permissions').click();
  await expect(page.getByRole('switch', { name: 'Automatic answers' })).toBeChecked();
  const revoked = { ...initial, autoAnswer: { enabled: false, from: [] } };
  await client.setPolicy(revoked);
  await page.getByLabel('Requests from', { exact: true }).selectOption('none');
  await button(page, 'Save permissions').click();
  await expect(page.locator('dialog [role=alert]')).toContainText('changed');
  expect(await client.getPolicy()).toEqual(revoked);
});

test('the queue filters restricted sessions and recovers from a concurrent dismissal', async ({ page, app }) => {
  const client = app.alex.client;
  const { tell } = await app.maya.client.tell({ person: 'Alex', from: app.sessions[1]!.id, kind: 'question', body: 'Is that correct?' });
  await client.setSessionPolicy(app.sessions[0]!.id, { receiveFrom: [] });
  await connect(page, app, app.alex.token);
  await tab(page, 'Messages');
  await button(page, 'Routing').click();
  const target = page.locator('.route-mail select');
  await expect(target.locator('option')).toHaveCount(2);
  await expect(target).not.toContainText('alex/api');
  await target.selectOption(app.sessions[4]!.id);
  await client.dismissPending(tell.id);
  await button(page, 'Assign').click();
  await expect(page.locator('.route-mail')).toHaveCount(0);
  await expect(page.locator('.routing [role=alert]')).toContainText('waiting');
  expect((await client.inbox(app.sessions[4]!.id)).messages).toHaveLength(0);
});

test('the dashboard proposes and withdraws work without taking ownership or delivering a message', async ({ page, app }) => {
  const ownerCalls: string[] = [];
  page.on('request', r => { if (/\/v1\/(owner\/|me\/owner-key)/.test(r.url())) ownerCalls.push(r.url()); });
  await connect(page, app, app.maya.token);
  const dialog = page.getByRole('dialog');
  await button(page, 'New message').click();
  const own = dialog.locator('option', { hasText: 'maya/web' });
  const kind = dialog.getByLabel('Message type', { exact: true });
  await kind.selectOption('request');
  await expect(own).toBeDisabled();
  await kind.selectOption('note');
  await expect(own).toBeEnabled();
  await kind.selectOption('request');
  await dialog.getByLabel('Person', { exact: true }).fill('Alex');
  await dialog.getByLabel('Task type', { exact: true }).selectOption('tests');
  await dialog.getByLabel('Task title').fill('Test webhook retries');
  await dialog.locator('textarea').fill('Handle duplicates <button>execute</button>');
  await button(page, 'Propose task').click();
  await expect(dialog.locator('.task-list')).toContainText('Handle duplicates <button>execute</button>');
  await expect(button(page, 'execute')).toHaveCount(0);
  await expect(button(page, 'Approve and draft')).toHaveCount(0);
  const [task] = await app.maya.client.tasks();
  expect(task).toMatchObject({ status: 'proposed', kind: 'tests', to: { user: 'alex', session: null } });
  await button(page, 'Cancel task').click();
  await button(page, 'Cancel task').click();
  await expect(dialog.locator('.task-list')).toContainText('Cancelled');
  expect((await app.maya.client.getTask(task!.id)).body).toBeNull();
  expect(ownerCalls).toEqual([]);
  const inbox = await app.alex.client.inbox(app.sessions[0]!.id);
  expect(JSON.stringify(inbox.messages)).not.toContain('Handle duplicates');
});

test('a lost tell receipt can be recovered without duplicate mail', async ({ page, app }) => {
  await connect(page, app, app.maya.token);
  await button(page, 'New message').click();
  await page.getByLabel('Person', { exact: true }).fill('Alex');
  await page.locator('textarea').fill('Webhook retries');
  await page.route('**/v1/tell', async route => {
    await route.fetch();
    await route.abort();
  }, { times: 1 });
  await button(page, 'Send message').click();
  await expect(page.locator('dialog [role=alert]')).toContainText('Could not reach');
  await button(page, 'Send message').click();
  await expect(page.locator('.messages')).toContainText('Webhook retries');
  expect(await app.maya.client.tells()).toHaveLength(1);
  const got = await app.alex.client.inbox(app.sessions[0]!.id);
  expect(got.messages.filter(m => m.body === 'Webhook retries')).toHaveLength(1);
});
