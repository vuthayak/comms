/// <reference lib="dom" />
import { execFileSync, execSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { agentFixture } from '../test/agent-fixture.ts';

const btn = (p: Page, name: string) => p.getByRole('button', { name, exact: true });
const action = (p: Page, name: string) => p.getByRole('dialog').getByRole('button', { name, exact: true });

test('the sample lets an owner review, modify, release and revoke without reading files', async ({ page }, testInfo) => {
  const file = testInfo.outputPath('demo.html');
  execFileSync(process.execPath, ['scripts/preview.mjs', file]);
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', req => { if (/^https?:/.test(req.url())) errors.push(req.url()); });
  await page.goto(pathToFileURL(file).href);
  await btn(page, 'Tasks').click();
  await expect(page.locator('.task-count')).toHaveText('2');
  await expect(page.locator('.task-row')).toHaveCount(2);
  await page.screenshot({ path: testInfo.outputPath('tasks.png') });
  await btn(page, 'Review task').first().click();
  await expect(page.locator('input[type=file]')).toHaveCount(0);
  await page.getByLabel('Instructions for the draft').fill('Look at idempotency');
  await page.getByRole('checkbox').check();
  await action(page, 'Approve and draft').click();
  await expect(page.getByText('Look at idempotency', {exact:true})).toBeVisible();
  await btn(page, 'Review draft').click();
  await expect(page.getByRole('dialog')).toContainText('Store the event ID');
  await action(page, 'Release draft').click();
  await page.locator('.task-tabs').getByText('Permissions').click();
  await expect(page.locator('.task-row')).toContainText('@maya');
  await btn(page, 'Revoke').click();
  await expect(page.getByText(/No standing permissions/)).toBeVisible();
  await btn(page, 'Incoming').click();
  await btn(page, 'Later').click();
  await expect(page.getByText('No tasks waiting')).toBeVisible();
  await expect(page.locator('.task-count')).toBeHidden();
  await btn(page, 'New task').click();
  await page.getByLabel('Person', { exact: true }).fill('Adam');
  await page.getByLabel('Task title').fill('Cover auth retries');
  await page.locator('dialog textarea').fill('Add a test');
  await action(page, 'Propose task').click();
  await expect(page.locator('.task-list')).toContainText('Cover auth retries');
  await btn(page, 'Cancel task').click();
  await action(page, 'Cancel task').click();
  await expect(page.locator('.task-list')).toContainText('Withdrawn');
  const saving = page.waitForEvent('download');
  await btn(page, 'Save patch').click();
  const patch = await saving;
  expect(patch.suggestedFilename()).toBe('comms-draft.patch');
  expect(readFileSync(await patch.path(), 'utf8')).toContain('+++ b/signIn.ts');
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await btn(page, 'Incoming').click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
  expect(errors).toEqual([]);
});

test('local owner approves a bounded draft and releases only the reviewed result to a real hub', async ({ page }, testInfo) => {
  const app = await agentFixture();
  let hubClosed = false;
  const cli = resolve('src/cli/main.ts');
  const bin = join(app.home, 'claude');
  writeFileSync(bin, '#!/usr/bin/env node\nlet data="";process.stdin.on("data",s=>data+=s);process.stdin.on("end",()=>{' +
    'if (!data.includes("unique_fixture") || !data.includes("specific focus") || data.includes("peer_input") || process.env.COMMS_TOKEN) process.exit(2);' +
    'console.log(JSON.stringify({result:"A private finding"}))});', {mode: 0o700});
  const child = spawn(process.execPath, [cli, 'desktop', '--no-open'], {
    cwd: app.home, env: { ...app.env, COMMS_CLAUDE_BIN: bin }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<void>(done => child.once('exit', () => done()));
  try {
    const target = await app.client.registerSession({ key: 'test', agent: 'claude-code', label: 'api' });
    const { task } = await app.other.createTask({ kind: 'review', person: 'ann', title: 'Check retry logic',
      body: 'peer_input', suggestedFiles: ['untrusted.ts'], requestId: 'ready-task', from: app.peer.id });
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('http://127.0.0.1:')) { await page.goto(line); break; }
    }
    await btn(page, 'Tasks').click();
    await btn(page, 'Enable approvals').click();
    await btn(page, 'Review task').click();
    await expect(page.getByLabel('Receiving session')).toHaveValue(target.id);
    await expect(page.getByRole('dialog')).toContainText('untrusted.ts');
    await page.getByLabel('Instructions for the draft').fill('specific focus');
    await page.getByRole('checkbox').check();
    await page.locator('input[type=file]').setInputFiles({ name: 'handler.ts', mimeType: 'text/plain', buffer: Buffer.from('const unique_fixture = true;') });
    await expect(action(page, 'Approve and draft')).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath('approve.png') });
    await action(page, 'Approve and draft').click();
    await btn(page, 'Review draft').click({ timeout: 10000 });
    expect((await app.other.getTask(task.id)).result).toBeNull();
    expect((await app.client.inbox(target.id)).messages).toEqual([]);
    await expect(page.getByRole('dialog')).toContainText('A private finding');
    await action(page, 'Release draft').click();
    await expect.poll(async () => (await app.other.getTask(task.id)).result?.body).toBe('A private finding');
    const { messages } = await app.other.inbox(app.peer.id);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.body).not.toContain('private finding');
    await page.locator('.task-tabs').getByText('Permissions').click();
    await expect(btn(page, 'Revoke')).toBeVisible();
    // Lose access to the hub. Local permissions must still be revocable.
    await app.hub.close();
    hubClosed = true;
    await page.locator('.task-tabs').getByText('Refresh').click();
    await expect(page.getByText('Permissions on this device', { exact: true })).toBeVisible();
    await btn(page, 'Revoke').click();
    await expect(btn(page, 'Revoke')).toHaveCount(0);
  } finally {
    child.kill('SIGTERM');
    await exited;
    if (hubClosed) rmSync(app.home, { recursive: true, force: true });
    else await app.close();
  }
});

test('session details overlay the map without moving or resizing it', async ({ page }, testInfo) => {
  const file = testInfo.outputPath('preview.html');
  execFileSync(process.execPath, ['scripts/preview.mjs', file]);
  await page.goto(pathToFileURL(file).href);
  const map = page.locator('.network');
  const layout = () => map.locator('.diagram, .center-node, .map-node').evaluateAll(nodes =>
    nodes.map(node => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y, width, height };
    }));
  await expect(map.locator('.map-node')).toHaveCount(6);
  await page.evaluate(() => document.fonts.ready);
  for (const width of [2200, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    const before = await layout();
    await map.getByRole('button', { name: /maya\/checkout/ }).click();
    await expect(page.getByRole('dialog')).toContainText('maya/checkout');
    expect(await layout()).toEqual(before);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toBeHidden();
    expect(await layout()).toEqual(before);
  }
});

test('preview shows one confirmed route at a time, with replay, queue and reduced motion', async ({ page }, testInfo) => {
  const file = testInfo.outputPath('demo.html');
  execFileSync(process.execPath, ['scripts/preview.mjs', file]);
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', req => { if (/^https?:/.test(req.url())) errors.push(req.url()); });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(pathToFileURL(file).href);
  const map = page.locator('.network');
  const from = map.locator('.map-node[data-leg="in"]');
  const to = map.locator('.map-node[data-leg="out"]');
  await expect(map).toBeVisible();
  await expect(map.locator('animate, .packet')).toHaveCount(0);
  await btn(page, 'Auth fix').click();
  await expect(from).toContainText('vishvah/api');
  await expect(to).toContainText('adam/accounts');
  await expect(map.locator('.packet')).toHaveCount(2);
  await expect(map.locator('.packet.out')).toHaveCSS('animation-direction', 'reverse');
  await map.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished)));
  await page.screenshot({ path: testInfo.outputPath('delivered.png') });
  await btn(page, 'Replay route').click();
  await btn(page, 'Deployment').click();
  await expect(to).toContainText('adam/infra');
  await expect(map.locator('.route-check')).toHaveCount(1);
  await btn(page, 'No clear topic').click();
  await expect(map.locator('.packet')).toHaveCount(1);
  await expect(to).toHaveCount(0);
  await expect(map.locator('.route-clock')).toBeVisible();
  await expect(page.locator('.route-activity')).toContainText('Waiting for @adam');
  await btn(page, 'Clear route').click();
  await expect(map.locator('.trace, [data-leg]')).toHaveCount(0);
  await btn(page, 'Routing').click();
  await expect(page.locator('.route-receipt')).toHaveCount(3);
  await btn(page, 'Show on map').last().click();
  await expect(to).toContainText('adam/accounts');
  await btn(page, 'My sessions').click();
  await expect(map.locator('.map-endpoint.out')).toContainText('adam/accounts');
  await btn(page, 'My sessions').click();
  await expect(map.locator('.packet')).toHaveCount(0);
  await expect(to).toContainText('adam/accounts');
  await btn(page, 'New message').click();
  await page.getByLabel('Person', { exact: true }).fill('Adam');
  await page.locator('textarea').fill('The deploy worked');
  await action(page, 'Send message').click();
  await expect(map.locator('.map-endpoint.in')).toContainText('vishvah/human');
  await expect(to).toContainText('adam/infra');
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' });
  await btn(page, 'No clear topic').click();
  await expect(map.locator('.packet')).toHaveCount(0);
  await expect(map.locator('.route-clock')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('queued.png') });
  await btn(page, 'Auth fix').click();
  await expect(to).toContainText('adam/accounts');
  await expect(map.locator('.packet')).toHaveCount(0);
  await from.click();
  await expect(page.locator('.inspector')).toContainText('Session permissions');
  await expect(map.locator('.map-node.selected')).toContainText('vishvah/api');
  await page.keyboard.press('Escape');
  await expect(map.locator('.selected')).toHaveCount(0);
  await page.emulateMedia({ colorScheme: 'light' });
  for (const width of [980, 390, 320]) {
    await page.setViewportSize({ width, height: 850 });
    await expect(to).toContainText('adam/accounts');
    await page.evaluate(() => window.scrollTo(0, 0));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath('map-' + width + '.png') });
  }
  expect(errors).toEqual([]);
});

test('offline desktop preview supports setup, switching, invites, permission edits and reset', async ({ page }, testInfo) => {
  const file = testInfo.outputPath('preview.html');
  execFileSync(process.execPath, ['scripts/preview.mjs', file]);
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', request => { if (/^https?:/.test(request.url())) errors.push(request.url()); });
  await page.goto(pathToFileURL(file).href);
  await expect(page.locator('.map-node')).toHaveCount(6);
  await page.screenshot({ path: testInfo.outputPath('overview.png'), fullPage: true });
  await btn(page, 'Open session maya/checkout').click();
  await expect(btn(page, 'Save permissions')).toHaveCount(0);
  await btn(page, 'Close').click();
  await btn(page, 'My sessions').click();
  await expect(page.locator('.map-node')).toHaveCount(3);
  await page.locator('.map-node').filter({ hasText: 'vishvah/api' }).click();
  const requests = page.getByLabel('Requests from', { exact: true });
  await requests.selectOption('none');
  await page.screenshot({ path: testInfo.outputPath('session.png') });
  await page.getByLabel('Automatic answers', { exact: true }).selectOption('on');
  await action(page, 'Save permissions').click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Choose who');
  await page.getByLabel('Answer questions from', { exact: true }).selectOption('some');
  await page.getByLabel('Answer questions from handles').fill('maya');
  await action(page, 'Save permissions').click();
  await expect(page.getByTitle('Custom permissions')).toHaveCount(1);
  await btn(page, 'Open session vishvah/web').click();
  await expect(requests).toHaveValue('default');
  await btn(page, 'Close').click();
  await btn(page, 'Open session vishvah/api').click();
  await expect(requests).toHaveValue('none');
  await expect(page.getByLabel('Answer questions from handles')).toHaveValue('maya');
  for (const width of [980, 810, 650, 390, 320]) {
    await page.setViewportSize({ width, height: 760 });
    expect(await page.locator('dialog').evaluate(el => el.scrollWidth - el.clientWidth), 'dialog width ' + width).toBeLessThanOrEqual(1);
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  await btn(page, 'Use defaults').click();
  await action(page, 'Save permissions').click();
  await expect(page.getByTitle('Custom permissions')).toHaveCount(0);
  await btn(page, 'Open session vishvah/api').click();
  await expect(requests).toHaveValue('default');
  await btn(page, 'Close').click();
  await btn(page, 'Open session vishvah/web').click();
  await expect(page.getByRole('dialog')).toContainText('this Cursor chat');
  await requests.selectOption('none');
  await action(page, 'Save permissions').click();
  await btn(page, 'Open session vishvah/review').click();
  await expect(page.getByRole('dialog')).toContainText('this Cursor chat');
  await expect(requests).toHaveValue('default');
  await btn(page, 'Close').click();
  await btn(page, 'This computer').click();
  await expect(page.getByText('1 message needs a destination.')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('computer.png'), fullPage: true });
  await page.getByLabel('Start at login').click();
  await action(page, 'Enable').click();
  await expect(page.getByLabel('Start at login')).toBeChecked();
  await btn(page, 'Setup').click();
  await expect(page.getByRole('heading', { name: 'Set up comms' })).toBeVisible();
  await btn(page, 'Back to preview').click();
  await btn(page, 'Invite teammate').click();
  await action(page, 'Create link').click();
  await expect(page.getByLabel('Invitation link', { exact: true })).toHaveValue(/#join=/);
  await action(page, 'Done').click();
  await btn(page, 'Invitations').click();
  await btn(page, 'Revoke').click();
  await action(page, 'Revoke').click();
  await expect(page.locator('.invite-row')).toContainText('revoked');
  await btn(page, 'Permissions').click();
  await page.getByRole('switch', { name: 'Automatic answers', exact: true }).click();
  await page.getByLabel('Answer questions from', { exact: true }).selectOption('some');
  await page.getByLabel('Answer questions from handles').fill('alex, maya');
  await btn(page, 'Save permissions').click();
  await expect(page.getByLabel('Answer questions from handles')).toHaveValue('alex, maya');
  await btn(page, 'Create workspace').click();
  await page.getByLabel('Workspace name').fill('acme');
  await action(page, 'Create workspace').click();
  await expect(page.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible();
  const claude = page.getByRole('region', { name: 'Claude', exact: true });
  const code = claude.getByRole('group', { name: 'Code', exact: true });
  const chat = claude.getByRole('group', { name: 'Chat', exact: true });
  await expect(claude.getByRole('heading', { name: 'Claude' })).toHaveCount(1);
  await expect(code).toContainText('Desktop Code tab and terminal');
  await expect(chat).toContainText('Optional');
  await expect(code.getByRole('button', { name: 'Disconnect' })).toBeVisible();
  await expect(page.getByText(/Local chats in the desktop app and terminal/)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('agents.png'), fullPage: true });
  await chat.getByRole('button', { name: 'Connect', exact: true }).click();
  await action(page, 'Connect').click();
  await expect(claude.getByRole('button', { name: 'Disconnect' })).toHaveCount(2);
  await code.getByRole('button', { name: 'Disconnect' }).click();
  await action(page, 'Disconnect').click();
  await expect(chat.getByRole('button', { name: 'Disconnect' })).toBeVisible();
  await expect(code.getByRole('button', { name: 'Connect', exact: true })).toBeVisible();
  await btn(page, 'Diagnostics').click();
  await expect(chat).toContainText('Passed');
  await expect(code).toContainText('Check');
  await btn(page, 'Join workspace').click();
  await btn(page, 'Use sample invite').click();
  await action(page, 'Join workspace').click();
  await expect(page.locator('.workspace-switch')).toContainText('lattice');
  await btn(page, 'Switch workspace').click();
  await page.getByRole('dialog').getByText('northstar', { exact: true }).click();
  await action(page, 'Switch workspace').click();
  await btn(page, 'Reset').click();
  await expect(page.getByText('Preview', { exact:true })).toBeVisible();
  for (const width of [1280, 970, 740, 390, 320]) {
    await page.setViewportSize({ width, height: 840 });
    for (const name of ['Overview', 'Agents', 'Invitations', 'Permissions', 'Hub settings', 'This computer', 'Diagnostics']) {
      await btn(page, name).click();
      expect(await page.evaluate(() => document.documentElement.scrollWidth), name + ' at ' + width).toBeLessThanOrEqual(width);
    }
  }
  expect(errors).toEqual([]);
});

test('the open Overview discovers two MCP sessions automatically and scopes permissions to one', async ({ page }) => {
  const app = await agentFixture();
  const cli = resolve('src/cli/main.ts');
  const child = spawn(process.execPath, [cli, 'desktop', '--no-open'], {
    cwd: app.home, env: app.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<void>(done => child.once('exit', () => done()));
  const agents: Client[] = [];
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('http://127.0.0.1:')) { await page.goto(line); break; }
    }
    await btn(page, 'My sessions').click();
    await expect(page.getByText('No sessions of your own yet')).toBeVisible();
    // Two real stdio servers, same working directory. No tool invocation or manual refresh.
    for (const label of ['first', 'second']) {
      const agent = new Client({ name: 'registration-test', version: '1' });
      agents.push(agent);
      await agent.connect(new StdioClientTransport({
        command: process.execPath, args: [cli, 'mcp', '--agent', 'codex', '--thread', label, '--label', label,
          '--socket', join(app.home, 'unused.sock')], cwd: app.home, env: app.env,
      }));
    }
    await expect(page.locator('.map-node')).toHaveCount(2, { timeout: 11_000 });
    await btn(page, 'Open session ann/first').click();
    await page.getByLabel('Requests from', { exact: true }).selectOption('none');
    await action(page, 'Save permissions').click();
    await expect(page.getByRole('dialog')).not.toBeVisible();
    const first = await app.client.getSession('ann/first');
    const second = await app.client.getSession('ann/second');
    expect(first.dir).toBe(second.dir);
    expect((await app.client.getSessionPolicy(first.id)).overrides).toEqual({ receiveRequestsFrom: [] });
    expect((await app.client.getSessionPolicy(second.id)).overrides).toEqual({});
    const tell = (body: string) => app.other.tell({ from: app.peer.id, person: 'Ann', body });
    const queued = await tell('Discuss later');
    await btn(page, 'Routing').click();
    await expect(page.locator('.route-mail')).toContainText('Discuss later');
    await page.getByLabel('Session for jay/web').selectOption(second.id);
    await btn(page, 'Assign').click();
    await expect(page.locator('.route-mail')).toHaveCount(0);
    expect((await app.other.getTell(queued.tell.id)).to?.id).toBe(second.id);
    await page.getByLabel('Fallback session').selectOption(first.id);
    await btn(page, 'Save fallback').click();
    await expect(btn(page, 'Save fallback')).toBeDisabled();
    expect((await tell('Thanks')).tell.to?.id).toBe(first.id);
    await btn(page, 'New message').click();
    await page.getByLabel('Person', { exact: true }).fill('Jay');
    await page.locator('textarea').fill('Good morning');
    await action(page, 'Send message').click();
    await expect(page.locator('.route-receipt')).toContainText('jay/web');
    expect((await app.other.inbox(app.peer.id)).messages).toMatchObject([{ routed: true, body: 'Good morning', from: { agent: 'human' } }]);
  } finally {
    await Promise.allSettled(agents.map(agent => agent.close()));
    child.kill('SIGTERM');
    await exited;
    await app.close();
  }
});

test('desktop uses real CLI workspaces and a disposable home for owner and member flows', async ({ page }, testInfo) => {
  const home = testInfo.outputPath('home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const env = { HOME: home, PATH: process.env.PATH, COMMS_HOME: join(home, '.comms') };
  const cli = resolve('src/cli/main.ts');
  const child = spawn(process.execPath, [cli, 'desktop', '--no-open'], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise<void>(done => child.once('exit', () => done()));
  function call(args: string[]) {
    return spawnSync(process.execPath, [cli, ...args], { env, cwd: home, encoding: 'utf8', timeout: 10_000 });
  }
  try {
    const lines = createInterface({ input: child.stdout });
    let url = '';
    for await (const line of lines) {
      if (line.startsWith('http://127.0.0.1:')) { url = line; break; }
    }
    if (!url) throw new Error('No desktop URL received. ' + child.stderr.read());
    await page.goto(url);
    await expect(page.getByRole('heading', { name: 'Set up comms' })).toBeVisible();
    expect(new URL(page.url()).hash).toEqual('');
    await page.getByRole('button', {name: /Create workspace/}).click();
    await page.getByLabel('Workspace name').fill('garden');
    await page.getByLabel('Your handle').fill('ivy');
    await action(page, 'Create workspace').click();
    await expect(page.locator('.workspace-switch')).toContainText('Owner');
    const hub = JSON.parse(call(['hub', 'status', '--json']).stdout);
    expect(hub.network).toBe(false);
    expect((await page.request.get(hub.url + '/desktop.js')).status()).toBe(404);
    const cursor = page.locator('.item').filter({ hasText: 'Cursor' });
    await cursor.getByRole('button', {name:'Connect'}).click();
    await action(page, 'Connect').click();
    await expect(cursor.getByRole('button', {name:'Disconnect'})).toBeVisible();
    const mcp = join(home, '.cursor', 'mcp.json');
    expect(existsSync(mcp)).toBe(true);
    expect(JSON.parse(readFileSync(mcp,'utf8')).mcpServers.comms.args).toContain('cursor');
    const hooks = join(home, '.cursor', 'hooks.json');
    const installed = () => JSON.parse(readFileSync(hooks, 'utf8')).hooks.preToolUse;
    expect(installed()).toHaveLength(1);
    writeFileSync(hooks, '{"version":1,"hooks":{}}');
    await page.reload();
    await btn(page, 'Agents').click();
    await cursor.getByRole('button', { name: 'Update' }).click();
    await action(page, 'Update').click();
    await expect(cursor.getByRole('button', { name: 'Update' })).toHaveCount(0);
    expect(installed()).toHaveLength(1);
    await cursor.getByRole('button', {name:'Disconnect'}).click();
    await action(page, 'Disconnect').click();
    await expect(cursor.getByRole('button', {name:'Connect', exact:true})).toBeVisible();
    expect(installed()).toBeUndefined();
    await btn(page, 'Permissions').click();
    await page.getByLabel('Requests from', { exact:true }).selectOption('none');
    await btn(page, 'Save permissions').click();
    await expect(page.getByRole('status')).toContainText('Permissions saved');
    expect(JSON.parse(call(['policy','--json']).stdout).policy.receiveRequestsFrom).toEqual([]);
    await page.getByLabel('Work sharing on this computer').click();
    await action(page, 'Save preference').click();
    await expect(page.getByLabel('Work sharing on this computer')).not.toBeChecked();
    expect(JSON.parse(call(['device','--json']).stdout).shareWork).toBe(false);
    await btn(page, 'Hub settings').click();
    await page.getByLabel('Share work context').click();
    await action(page, 'Enable').click();
    await expect(page.getByLabel('Share work context')).toBeChecked();
    await btn(page, 'Invitations').click();
    await btn(page, 'Invite teammate').click();
    await page.getByLabel('Handle (optional)').fill('aloe');
    await action(page, 'Create link').click();
    const link = await page.getByLabel('Invitation link', { exact: true }).inputValue();
    await action(page, 'Done').click();
    await btn(page, 'Join workspace').click();
    await page.getByLabel('Invitation link', { exact: true }).fill(link);
    await page.getByLabel('Your handle').fill('aloe');
    await action(page, 'Join workspace').click();
    await expect(page.locator('.workspace-switch')).toContainText('Member');
    await expect(page.locator('.workspace-switch')).toContainText('garden-2');
    await btn(page, 'Switch workspace').click();
    await page.getByRole('dialog').getByText('garden', { exact: true }).click();
    await action(page, 'Switch workspace').click();
    await expect(page.locator('.workspace-switch')).toContainText('Owner');
    await btn(page, 'Hub settings').click();
    await btn(page, 'Stop hub').click();
    await action(page, 'Stop hub').click();
    await expect(btn(page, 'Start hub')).toBeVisible();
    await expect(page.locator('.workspace-switch')).toContainText('Hosted here');
    await btn(page, 'Start hub').click();
    await action(page, 'Start hub').click();
    await expect(btn(page, 'Stop hub')).toBeVisible();
    await page.reload();
    await expect(page.locator('.workspace-switch')).toContainText('Owner');
    child.kill('SIGTERM');
    await exited;
    expect(JSON.parse(call(['whoami','--json']).stdout).user.name).toEqual('ivy');
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
    await exited;
    call(['hub','stop','--workspace','garden']);
    rmSync(home, { recursive: true, force: true });
  }
});

test('connects Claude Chat from Agents and edits just one of two inboxes on its shared transport', async ({ page }) => {
  const app = await agentFixture();
  const { home } = app;
  const env = { ...app.env, XDG_CONFIG_HOME: join(home, '.config'), APPDATA: join(home, 'AppData', 'Roaming') };
  const cli = resolve('dist/cli/main.js');
  const child = spawn(process.execPath, [cli, 'desktop', '--no-open'], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise<void>(done => child.once('exit', () => done()));
  const chat = new Client({ name: 'Claude Desktop', version: 'test' });
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('http://127.0.0.1:')) { await page.goto(line); break; }
    }
    await btn(page, 'Agents').click();
    const row = page.getByRole('region', { name: 'Claude' }).getByRole('group', { name: 'Chat' });
    await row.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(page.getByRole('dialog')).not.toContainText('adds comms hooks');
    await action(page, 'Connect').click();
    await expect(row.getByRole('button', { name: 'Disconnect' })).toBeVisible();
    const root = process.platform === 'darwin' ? join(home, 'Library', 'Application Support') :
      process.platform === 'win32' ? env.APPDATA : env.XDG_CONFIG_HOME;
    const path = join(root, 'Claude', 'claude_desktop_config.json');
    const registration = () => JSON.parse(readFileSync(path, 'utf8')).mcpServers['comms-chat'];
    expect(JSON.stringify(registration())).not.toContain(env.COMMS_TOKEN);
    await chat.connect(new StdioClientTransport({ ...registration(), cwd: home, env }));
    expect(await app.client.listSessions({ user: 'ann' })).toHaveLength(0);
    const open = async () => {
      const result = await chat.callTool({ name: 'open_chat', arguments: {} });
      return (result.structuredContent as { session: { id: string; name: string } }).session;
    };
    const first = await open();
    const second = await open();
    await btn(page, 'Overview').click();
    await btn(page, 'Open session ' + first.name).click();
    await expect(page.getByLabel('Automatic answers', { exact: true })).toHaveCount(0);
    await page.getByLabel('Messages from', { exact: true }).selectOption('none');
    await action(page, 'Save permissions').click();
    await expect(page.getByRole('dialog')).not.toBeVisible();
    expect((await app.client.getSessionPolicy(first.id)).overrides).toEqual({ receiveFrom: [] });
    expect((await app.client.getSessionPolicy(second.id)).overrides).toEqual({});
    await btn(page, 'Agents').click();
    await row.getByRole('button', { name: 'Disconnect' }).click();
    await action(page, 'Disconnect').click();
    await expect(row.getByRole('button', { name: 'Connect', exact: true })).toBeVisible();
    expect(registration()).toBeUndefined();
  } finally {
    await chat.close();
    child.kill('SIGTERM');
    await exited;
    await app.close();
  }
});

test('connects Antigravity from Agents and runs its installed hook and MCP server', async ({ page }) => {
  const app = await agentFixture();
  const { home } = app;
  const env = { ...app.env };
  const cli = resolve('dist/cli/main.js');
  const child = spawn(process.execPath, [cli, 'desktop', '--no-open'], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise<void>(done => child.once('exit', () => done()));
  const agent = new Client({ name: 'antigravity', version: 'test' });
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('http://127.0.0.1:')) { await page.goto(line); break; }
    }
    await btn(page, 'Agents').click();
    const row = page.locator('.item').filter({ hasText: 'Antigravity' });
    await row.getByRole('button', { name: 'Connect', exact: true }).click();
    await action(page, 'Connect').click();
    await expect(row.getByRole('button', { name: 'Disconnect' })).toBeVisible();
    const configDir = join(home, '.gemini', 'config');
    const mcpPath = join(configDir, 'mcp_config.json');
    const hooksPath = join(configDir, 'hooks.json');
    const registration = () => JSON.parse(readFileSync(mcpPath, 'utf8')).mcpServers.comms;
    const hooks = () => JSON.parse(readFileSync(hooksPath, 'utf8')).hooks.comms;
    const server = registration();
    expect(JSON.stringify(server)).not.toContain(env.COMMS_TOKEN);
    expect(server.args).toEqual(expect.arrayContaining(['mcp', '--agent', 'antigravity']));
    expect(hooks().PreToolUse[0].matcher).toBe('call_mcp_tool|mcp_comms_.*');
    await agent.connect(new StdioClientTransport({ command: server.command, args: server.args, cwd: home, env }));
    const command = hooks().PreToolUse[0].hooks[0].command;
    const hookInput = JSON.stringify({
      hookEventName: 'PreToolUse', conversationId: 'native-chat', rootConversationId: 'native-chat',
      toolCall: { name: 'call_mcp_tool', args: { ServerName: 'comms', ToolName: 'whoami', Arguments: { chat: 'supplied' } } },
    });
    const output = execSync(command, { input: hookInput, env, encoding: 'utf8' });
    const args = JSON.parse(output).overwrite.Arguments;
    expect(args.chat).not.toBe('supplied');
    const result = await agent.callTool({ name: 'whoami', arguments: args });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    expect((result.structuredContent as { session: { agent: string } }).session.agent).toBe('antigravity');
    expect((await app.client.listSessions({ user: 'ann' }))).toMatchObject([{ agent: 'antigravity' }]);
    await btn(page, 'Agents').click();
    await row.getByRole('button', { name: 'Disconnect' }).click();
    await action(page, 'Disconnect').click();
    await expect(row.getByRole('button', { name: 'Connect', exact: true })).toBeVisible();
    const read = (path: string) => existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
    expect(read(mcpPath).mcpServers?.comms).toBeUndefined();
    expect(read(hooksPath).hooks?.comms).toBeUndefined();
  } finally {
    await agent.close();
    child.kill('SIGTERM');
    await exited;
    await app.close();
  }
});

test('offline decisions can be declined and time out without an answer', async ({ page }, testInfo) => {
  const file = testInfo.outputPath('decisions.html');
  execFileSync(process.execPath, ['scripts/preview.mjs', file]);
  const requests: string[] = [];
  page.on('request', req => { if (/^https?:/.test(req.url())) requests.push(req.url()); });
  await page.clock.install();
  await page.goto(pathToFileURL(file).href);
  const dialog = page.getByRole('dialog');
  await btn(page, 'Routing').click();
  await btn(page, 'Decisions').click();
  await action(page, 'Decline').click();
  await action(page, 'Decline decision').click();
  await expect(dialog).toBeHidden();
  await btn(page, 'Decisions').click();
  await expect(dialog).toContainText('No decisions waiting');

  await page.reload();
  await btn(page, 'Routing').click();
  await btn(page, 'New message').click();
  await page.getByLabel('Message type').selectOption('decision');
  const ttl = page.getByLabel('Expires after');
  await ttl.selectOption('2592000');
  await expect(dialog).toContainText('expires early');
  await ttl.selectOption('900');
  await page.getByLabel('Person', { exact: true }).fill('Maya');
  await page.locator('textarea').fill('Ship today?');
  await action(page, 'Ask for a decision').click();
  const receipt = page.locator('.route-receipt');
  await expect(receipt).toContainText('Decision pending');
  await page.clock.fastForward(901_000);
  await expect(receipt).toContainText('Decision expired');
  await expect(page.locator('.route-activity')).toContainText('Decision expired');
  await btn(page, 'Decisions').click();
  await action(page, 'Decline').click();
  await page.clock.fastForward(86_400_000);
  await action(page, 'Decline decision').click();
  await expect(dialog.getByRole('alert')).toContainText('expired');
  await action(page, 'Refresh decisions').click();
  await expect(dialog).toContainText('No decisions waiting');
  expect(requests).toEqual([]);
});

test('the offline preview routes a person across two projects and keeps the sample queue private', async ({ page }, testInfo) => {
  const file = testInfo.outputPath('routing.html');
  execFileSync(process.execPath, ['scripts/preview.mjs', file]);
  const requests: string[] = [];
  page.on('request', req => { if (/^https?:/.test(req.url())) requests.push(req.url()); });
  await page.goto(pathToFileURL(file).href);
  await btn(page, 'Routing').click();
  await expect(page.locator('.route-mail')).toContainText('maya/checkout');
  await expect(page.locator('.routing-count')).toHaveText('1');
  for (const [body, expected] of [['Does login work?', 'adam/accounts'], ['Deployment workers are ready', 'adam/infra'],
    ['Thanks', 'queued']] as const) {
    await btn(page, 'New message').click();
    await page.getByLabel('Person', { exact: true }).fill('Adam');
    await page.locator('textarea').fill(body);
    await action(page, 'Send message').click();
    await expect(page.locator('.route-receipt').first()).toContainText(expected);
  }
  for (const width of [1280, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 860 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (width === 1280 || width === 390) await page.screenshot({ path: testInfo.outputPath('routing-' + width + '.png'), fullPage: true });
  }
  await btn(page, 'Dismiss').click();
  await btn(page, 'Dismiss message').click();
  await expect(page.locator('.routing-count')).toBeHidden();
  await expect(page.locator('.route-mail')).toHaveCount(0);
  await page.getByLabel('Fallback session', { exact: true }).selectOption('s_3');
  await btn(page, 'Save fallback').click();
  await expect(btn(page, 'Save fallback')).toBeDisabled();
  await btn(page, 'Overview').click();
  await btn(page, 'Routing').click();
  await expect(page.getByLabel('Fallback session', { exact: true })).toHaveValue('s_3');
  await btn(page, 'Switch workspace').click();
  await page.getByRole('dialog').getByText('personal', { exact: true }).click();
  await action(page, 'Switch workspace').click();
  await btn(page, 'Routing').click();
  await expect(page.locator('.route-receipt')).toHaveCount(0);
  expect(requests).toEqual([]);
});
