import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';

test('the local service survives closing the browser, follows login changes and can stop without stopping the hub', async ({ page, context }, info) => {
  test.setTimeout(45_000);
  const home = info.outputPath('home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const binary = process.env.COMMS_TEST_BINARY;
  const env = {
    HOME: home, USERPROFILE: home, COMMS_HOME: join(home, '.comms'), XDG_CONFIG_HOME: join(home, '.config'),
    APPDATA: join(home, 'AppData', 'Roaming'), PATH: binary ? '' : process.env.PATH,
    ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }),
  };
  const run = (...args: string[]) => JSON.parse(execFileSync(binary || process.execPath,
    [...(binary ? [] : [resolve('dist/cli/main.js')]), ...args, '--json'],
    { cwd: home, env, encoding: 'utf8', timeout: 15000 }));
  try {
    const first = run('open', '--no-open').url;
    await page.goto(first);
    await expect(page.getByRole('heading', { name: 'Set up comms' })).toBeVisible();
    expect(page.url()).toBe(new URL(first).origin + '/');
    const pid = run('service', 'status').pid;
    expect(pid).toBeGreaterThan(0);
    await page.close();
    const workspace = run('create', 'oak', '--user', 'ann');
    const next = run('open', '--routing', '--no-open').url;
    expect(next).not.toBe(first);
    expect(new URL(next).origin).toEqual(new URL(first).origin);
    expect(run('service', 'status').pid).toEqual(pid);
    const view = await context.newPage();
    // Open the same private forwarding page the system opener receives.
    const file = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { launchPage } from './dist/cli/service.js';
      import { readFileSync } from 'node:fs';
      process.stdout.write(launchPage(readFileSync(0, 'utf8')));
    `], { env, input: next, encoding: 'utf8' });
    await view.goto(pathToFileURL(file).href);
    await expect(view.getByRole('heading', { name: 'Routing', exact: true })).toBeVisible();
    expect(view.url()).toBe(new URL(first).origin + '/');
    const click = (name: string) => view.getByRole('button', { name, exact: true }).click();
    await click('This computer');
    await expect(view.getByText('oak · Connected')).toBeVisible();
    await view.getByLabel('Start at login').click();
    await view.getByRole('dialog').getByRole('button', { name: 'Enable' }).click();
    await expect(view.getByLabel('Start at login')).toBeChecked();
    expect(run('service', 'status').login).toBe(true);
    await view.getByLabel('Start at login').click();
    await view.getByRole('dialog').getByRole('button', { name: 'Turn off' }).click();
    await expect(view.getByLabel('Start at login')).not.toBeChecked();
    expect(run('service', 'status').login).toBe(false);
    await click('Stop service');
    await view.getByRole('dialog').getByRole('button', { name: 'Stop service' }).click();
    await expect(view.getByRole('heading', {name: 'Service stopped'})).toBeVisible();
    await expect.poll(() => run('service', 'status').running).toBe(false);
    expect((await view.request.get(workspace.url + '/v1/health')).ok()).toBe(true);
  } finally {
    for (const args of [['service', 'stop'], ['hub', 'stop', '--workspace', 'oak']]) {
      try { run(...args); } catch { /* May not have started. */ }
    }
    rmSync(home, { recursive: true, force: true });
  }
});
