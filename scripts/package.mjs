/** Pack the CLI, then exercise only the installed copy with an empty npm cache. */
import { verifyAntigravity, verifyCursor, verifyDesktopChat } from './check-agents.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const { name, version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const filename = name + '-' + version + '.tgz';
const work = mkdtempSync(join(tmpdir(), 'comms-package-'));
const env = { HOME: work, COMMS_HOME: join(work, '.comms'), PATH: process.env.PATH };
const prefix = join(work, 'install');
const bin = join(prefix, 'bin', name);

function cli(args, input = '') {
  return execFileSync(bin, args, { cwd: work, env, input, encoding: 'utf8', timeout: 15_000 }).trim();
}

async function verifyDesktop() {
  const manager = spawn(bin, ['desktop', '--no-open'], {
    cwd: work, env, stdio: ['ignore', 'pipe', 'inherit'], timeout: 20_000,
  });
  const exited = once(manager, 'exit');
  try {
    let url;
    for await (const line of createInterface({ input: manager.stdout })) {
      if (line.startsWith('http://127.0.0.1:')) { url = new URL(line); break; }
    }
    assert(url?.hash.startsWith('#key='), 'Missing private desktop link');
    const key = url.hash.slice(5);
    for (const path of ['/', '/desktop.js', '/desktop.css', '/dashboard.css', '/mark.svg', '/dm-sans.woff2']) {
      const response = await fetch(url.origin + path);
      assert.equal(response.status, 200, path);
      const bytes = Buffer.from(await response.arrayBuffer());
      assert(bytes.length && !bytes.includes(key), path);
    }
    const response = await fetch(url.origin + '/action', {
      method: 'POST', headers: { origin: url.origin, 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify({ action: { type: 'status' }, revision: '' }),
    });
    assert.equal(response.status, 200);
    const { state } = await response.json();
    assert.equal(state.user, 'tester');
    assert.equal(state.online, true);
    const taskAction = async type => {
      const res = await fetch(url.origin + '/action', {
        method: 'POST', headers: { origin: url.origin, 'content-type': 'application/json', authorization: 'Bearer ' + key },
        body: JSON.stringify({ action: { type }, revision: state.revision }),
      });
      assert.equal(res.status, 200);
      const result = await res.json();
      assert(!JSON.stringify(result).includes('comms_o_'));
      return result;
    };
    assert.equal((await taskAction('tasks')).tasks.enabled, false);
    await taskAction('enableTasks');
    assert.equal((await taskAction('tasks')).tasks.enabled, true);
  } finally {
    manager.kill('SIGTERM');
    await exited;
  }
}

async function verify(archive) {
  execFileSync('npm', ['install', '--global', '--prefix', prefix, '--cache', join(work, 'cache'),
    '--offline', '--no-audit', '--no-fund', '--no-update-notifier', archive],
  { cwd: work, env, stdio: 'inherit' });
  assert.equal(cli(['--version']), version);
  const installed = join(prefix, process.platform === 'win32' ? 'node_modules' : 'lib/node_modules', name);
  assert(readFileSync(join(installed, 'LICENSE'), 'utf8').includes('GNU AFFERO GENERAL PUBLIC LICENSE'), 'The archive is missing its license');
  const token = cli(['hub', 'user', 'add', 'tester']).split('\n').at(-1);
  cli(['hub', 'user', 'add', 'teammate']);
  const hub = spawn(bin, ['hub', 'serve', '--port', '0'], {
    cwd: work, env, stdio: ['ignore', 'pipe', 'inherit'], timeout: 45_000,
  });
  const exited = once(hub, 'exit');
  try {
    const lines = createInterface({ input: hub.stdout });
    const first = (await lines[Symbol.asyncIterator]().next()).value;
    const url = first?.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert(url, 'The installed hub did not report a local address');
    const health = await fetch(url + '/v1/health');
    assert.equal((await health.json()).version, version);
    for (const asset of ['/', '/dashboard.js', '/dashboard.css', '/mark.svg', '/dm-sans.woff2', '/licenses.txt']) {
      const res = await fetch(url + asset);
      assert.equal(res.status, 200, asset);
      assert((await res.arrayBuffer()).byteLength > 0, asset);
    }
    assert((await (await fetch(url + '/licenses.txt')).text()).includes('GNU AFFERO GENERAL PUBLIC LICENSE'));
    cli(['login', '--url', url, '--token-stdin'], token);
    await verifyDesktop();
    await verifyDesktopChat({ cli, work, env, version });
    await verifyAntigravity({ cli, work, env, version });
    const agent = new Client({ name: 'package-test', version });
    try {
      await agent.connect(new StdioClientTransport({
        command: bin, args: ['mcp', '--agent', 'test', '--label', 'peer'], cwd: work, env,
      }));
      assert.equal(agent.getServerVersion()?.version, version);
      const call = async (name, args = {}) => {
        const result = await agent.callTool({ name, arguments: args });
        assert(!result.isError, name);
        return result.structuredContent;
      };
      const { session } = await call('whoami');
      const saved = JSON.parse(cli(['policy', '--session', session.name, '--requests-from', '[]', '--json']));
      assert.deepEqual(saved.overrides, { receiveRequestsFrom: [] });
      assert.equal(saved.session.id, session.id);
      assert.deepEqual(JSON.parse(cli(['policy', '--session', session.id, '--reset', '--json'])).overrides, {});
      const { message } = JSON.parse(cli(['send', session.name, 'check', '--json']));
      const { messages } = await call('read_inbox');
      assert.equal(messages[0]?.id, message.id);
      await call('reply', { messageId: message.id, body: 'ok' });
      const inbox = JSON.parse(cli(['inbox', '--json']));
      assert.equal(inbox.messages[0]?.replyTo, message.id);
      const { tell } = JSON.parse(cli(['tell', 'Tester', 'check routing', '--json']));
      assert.equal(tell.to.id, session.id);
      assert.equal((await call('read_inbox')).messages[0].id, tell.messageId);
      const decision = JSON.parse(cli(['tell', 'Tester', 'What should we choose?', '--kind', 'decision', '--json'])).tell;
      assert.equal(decision.to.id, session.id);
      const item = (await call('read_inbox')).messages[0];
      assert.equal(item.kind, 'decision');
      assert.equal((await agent.callTool({ name: 'reply', arguments: { messageId: item.id, body: 'Agent reply' } })).isError, true);
      assert.throws(() => cli(['decide', item.id]), 'No piped decision answers');
      const waiting = (await call('tell', { person: '@tester', message: 'Needs another session' })).tell;
      assert.equal(waiting.status, 'queued');
      cli(['pending', 'dismiss', waiting.id]);
      assert.equal((await call('tell_status', { tellId: waiting.id })).tell.status, 'dismissed');
      const { task } = await call('task', {
        person: '@teammate', kind: 'review', title: 'Review retry handling', body: 'Check for duplicate deliveries.',
      });
      assert.equal(task.status, 'proposed');
      assert.equal(JSON.parse(cli(['tasks', task.id, '--json'])).task.id, task.id);
      await call('cancel_task', { taskId: task.id });
      assert.equal((await call('task_status', { taskId: task.id })).task.status, 'cancelled');
    } finally {
      await agent.close();
    }
    await verifyCursor({ cli, work, env, version });
  } finally {
    hub.kill('SIGTERM');
    await exited;
  }
  console.log('Verified offline install, CLI, desktop, human decisions, task approvals and proposals, Chat connector, Cursor chats, dashboard, hub and MCP round trip.');
}

try {
  if (process.argv[2]) {
    await verify(resolve(process.argv[2]));
  } else {
    execFileSync('npm', ['pack', '--pack-destination', work, '--loglevel=error'], { cwd: root, stdio: 'inherit' });
    const archive = join(work, filename);
    await verify(archive);
    const digest = createHash('sha256').update(readFileSync(archive)).digest('hex');
    const out = join(root, 'release');
    mkdirSync(out, { recursive: true });
    copyFileSync(archive, join(out, filename));
    writeFileSync(join(out, 'SHA256SUMS'), digest + '  ' + filename + '\n');
    console.log('Created release/' + filename + ' and release/SHA256SUMS');
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
