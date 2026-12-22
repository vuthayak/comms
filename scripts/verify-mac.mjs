/** Exercise the shipped archive, including its actual menu bar app, in an empty profile. */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'darwin') throw new Error('Run the Mac app test from a logged-in macOS desktop.');
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const archive = fileURLToPath(new URL('../release/Comms-mac-' + process.arch + '.zip', import.meta.url));
const home = realpathSync(mkdtempSync(join(tmpdir(), 'comms Mac test-')));
const dir = join(home, 'Installed Applications');
const app = join(dir, 'Comms.app');
const launcher = join(app, 'Contents/MacOS/Comms');
const cli = join(app, 'Contents/Resources/comms');
const env = { HOME: home, COMMS_HOME: join(home, '.comms'), PATH: '/usr/bin:/bin', TMPDIR: tmpdir() };
const options = { env, cwd: home, stdio: 'ignore' };
const json = (...args) => JSON.parse(execFileSync(cli, [...args, '--json'], {
  ...options, stdio: 'pipe', encoding: 'utf8', timeout: 30_000,
}));
const status = () => json('service', 'status');
let menu;
let hosted = false;
async function closeMenu() {
  if (menu && menu.exitCode === null && menu.signalCode === null) {
    const closed = once(menu, 'exit');
    menu.kill('SIGTERM');
    await closed;
  }
}
try {
  execFileSync('/usr/bin/ditto', ['-x', '-k', archive, dir]);
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', '--deep', app]);
  assert.equal(readFileSync(join(app, 'Contents/Resources/Comms.icns')).toString('ascii', 0, 4), 'icns');
  assert(readFileSync(join(app, 'Contents/Resources/LICENSE'), 'utf8').includes('GNU AFFERO GENERAL PUBLIC LICENSE'));
  const plistPath = join(app, 'Contents/Info.plist');
  const field = name => execFileSync('/usr/bin/plutil', ['-extract', name, 'raw', '-o', '-', plistPath], { encoding: 'utf8' }).trim();
  assert.equal(field('CFBundleShortVersionString'), version);
  const minOS = bin => execFileSync('/usr/bin/otool', ['-l', bin], { encoding: 'utf8' }).match(/\bminos\s+([\d.]+)/)?.[1];
  assert.equal(minOS(launcher), minOS(cli));
  assert.equal(field('LSMinimumSystemVersion'), minOS(cli));
  assert.equal(execFileSync(cli, ['--version'], { env, cwd: home, encoding: 'utf8' }).trim(), version);
  const hub = json('create', 'mac-test', '--user', 'tester');
  hosted = true;
  assert.equal(hub.network, false);
  assert.equal(status().running, false);
  menu = spawn(launcher, ['--background'], options);
  await once(menu, 'spawn');
  let info;
  for (let i = 0; i < 50; i++) {
    await delay(200);
    info = status();
    if (info.online) break;
  }
  assert.equal(info.online, true);
  assert.equal(info.workspace, 'mac-test');
  assert.equal(menu.exitCode, null);
  assert.equal(info.login, false);
  assert.equal(json('service', 'login', 'on').login, true);
  const login = join(home, 'Library/LaunchAgents/comms.service.plist');
  execFileSync('/usr/bin/plutil', ['-lint', login]);
  const plist = readFileSync(login, 'utf8');
  assert.ok(plist.includes(launcher) && plist.includes('--background'));
  assert.equal(json('service', 'login', 'off').login, false);
  await closeMenu();
  assert.equal(status().pid, info.pid);
  assert.equal(json('service', 'stop').stopped, true);
  assert.equal(json('hub', 'status').state, 'running');
  console.log('Verified the extracted Mac app, signature, background startup, temporary login item and independent service and hub lifetimes.');
} finally {
  await closeMenu();
  if (hosted) {
    try { json('service', 'stop'); } finally { json('hub', 'stop'); }
  }
  rmSync(home, { recursive: true, force: true });
}
