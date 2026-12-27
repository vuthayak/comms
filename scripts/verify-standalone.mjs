/** Copy only the binary. No checkout, Node executable, real credentials or existing hubs in the fixture. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { verifyAntigravity, verifyCursor, verifyDesktopChat } from './check-agents.mjs';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const windows = process.platform === 'win32';
const source = resolve(process.argv[2] || (windows ? 'release/comms.exe' : 'release/comms'));
const work = realpathSync(mkdtempSync(join(tmpdir(), 'comms standalone-')));
const bin = join(work, basename(source));
const env = {
  HOME: work, USERPROFILE: work, PATH: '', COMMS_HOME: join(work, '.comms'), XDG_CONFIG_HOME: join(work, '.config'),
  APPDATA: join(work, 'AppData', 'Roaming'), CODEX_HOME: join(work, '.codex'),
  ...(windows && { SystemRoot: process.env.SystemRoot, TEMP: work, TMP: work }),
};
const cli = (args, input = '') => execFileSync(bin, args, { env, input, cwd: work, timeout: 20000, encoding: 'utf8' }).trim();
const json = (...args) => JSON.parse(cli([...args, '--json']));
const status = () => json('service', 'status');
async function until(expected) {
  for (let i = 0; i < 40; i++) {
    const report = status();
    if (report.state === expected) return report;
    await delay(150);
  }
  assert.fail('Expected service state ' + expected);
}

let hosted = false;
try {
  copyFileSync(source, bin);
  chmodSync(bin, 0o755);
  assert.equal(cli(['--version']), version);
  const hub = json('create', 'lab', '--user', 'tester');
  hosted = true;
  assert.equal(hub.network, false);
  assert.equal(status().running, false);
  const first = json('open', '--no-open').url;
  const { pid } = await until('online');
  assert.equal(json('service', 'start').pid, pid);
  const url = new URL(json('open', '--no-open').url);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.origin, new URL(first).origin);
  assert.notEqual(url.href, first);
  const post = (path, key, input) => fetch(url.origin + path, { method: 'POST', body: JSON.stringify(input),
    headers: { origin: url.origin, 'content-type': 'application/json', authorization: 'Bearer ' + key } });
  const code = new URLSearchParams(url.hash.slice(1)).get('launch');
  const { key } = await (await post('/claim', code)).json();
  assert.equal((await post('/claim', code)).status, 403);
  const { state } = await (await post('/action', key, { action: { type: 'status' }, revision: '' })).json();
  assert.equal(state.active, 'lab');
  assert.equal(state.service.running, true);
  assert.equal(state.service.login, false);
  assert.equal((await fetch(hub.url + '/desktop.js')).status, 404);
  for (const [origin, assets] of [[url.origin, ['/', '/desktop.js', '/desktop.css']], [hub.url, ['/', '/dashboard.js']]]) {
    for (const path of [...assets, '/mark.svg', '/dashboard.css', '/dm-sans.woff2', '/licenses.txt']) {
      const response = await fetch(origin + path);
      assert(response.ok && (await response.arrayBuffer()).byteLength > 0, path);
    }
  }
  assert((await (await fetch(hub.url + '/licenses.txt')).text()).includes('GNU AFFERO GENERAL PUBLIC LICENSE'));
  json('service', 'login', 'on');
  assert.equal(status().login, true);
  json('service', 'login', 'off');
  assert.equal(status().login, false);
  await verifyDesktopChat({ cli, env, work, version });
  await verifyAntigravity({ cli, env, work, version });
  await verifyCursor({ cli, env, work, version });
  cli(['install', 'claude']);
  const registration = JSON.parse(readFileSync(join(work, '.claude.json'))).mcpServers.comms;
  assert.equal(registration.command, bin);
  assert.deepEqual(registration.args, ['mcp', '--agent', 'claude-code']);
  assert.equal(json('doctor').agents.claude.state, 'ours');
  const hooks = JSON.parse(readFileSync(join(work, '.claude/settings.json'))).hooks;
  assert(Object.values(hooks).every(items => items[0].hooks[0].command.includes('hook claude')));
  cli(['hook', 'claude', 'SessionStart'], JSON.stringify({ session_id: 'standalone', cwd: work }));
  cli(['uninstall', 'claude']);
  if (process.platform === 'darwin' && (await import('../dist/adapters/executables.js')).bundledCodex()) {
    cli(['install', 'codex']);
    const toml = readFileSync(join(work, '.codex/config.toml'), 'utf8');
    assert(toml.includes(JSON.stringify(bin)) && toml.includes('hook codex'));
    assert.equal(json('doctor').agents.codex.state, 'ours');
    cli(['uninstall', 'codex']);
  }
  const agent = new Client({ name: 'standalone-test', version });
  try {
    await agent.connect(new StdioClientTransport({ command: bin, args: ['mcp', '--agent', 'test'], env, cwd: work }));
    const self = await agent.callTool({ name: 'whoami', arguments: {} });
    const { session } = self.structuredContent;
    const sent = json('send', session.name, 'local check');
    const read = await agent.callTool({ name: 'read_inbox', arguments: {} });
    assert.equal(read.structuredContent.messages[0].id, sent.message.id);
  } finally { await agent.close(); }
  assert.equal(json('service', 'stop').stopped, true);
  await until('stopped');
  assert.equal(json('hub', 'status').state, 'running');
  assert.equal(json('hub', 'stop').state, 'stopped');
  json('service', 'start');
  await until('hub-stopped');
  assert.equal(json('hub', 'status').state, 'stopped');
  assert.equal(json('hub', 'start').network, false);
  console.log('Verified relocated executable with empty PATH, embedded UIs, background service, login, hosted hub, agent installers and MCP.');
} finally {
  if (existsSync(bin)) {
    try { json('service', 'stop'); } finally {
      if (hosted) json('hub', 'stop', '--workspace', 'lab');
    }
  }
  rmSync(work, { recursive: true, force: true });
}
