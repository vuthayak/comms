/** Pack the CLI, then exercise only the installed copy with an empty npm cache. */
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

async function verify(archive) {
  execFileSync('npm', ['install', '--global', '--prefix', prefix, '--cache', join(work, 'cache'),
    '--offline', '--no-audit', '--no-fund', '--no-update-notifier', archive],
  { cwd: work, env, stdio: 'inherit' });
  assert.equal(cli(['--version']), version);
  const token = cli(['hub', 'user', 'add', 'tester']).split('\n').at(-1);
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
    cli(['login', '--url', url, '--token-stdin'], token);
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
      const { message } = JSON.parse(cli(['send', session.name, 'check', '--json']));
      const { messages } = await call('read_inbox');
      assert.equal(messages[0]?.id, message.id);
      await call('reply', { messageId: message.id, body: 'ok' });
      const inbox = JSON.parse(cli(['inbox', '--json']));
      assert.equal(inbox.messages[0]?.replyTo, message.id);
    } finally {
      await agent.close();
    }
  } finally {
    hub.kill('SIGTERM');
    await exited;
  }
  console.log('Verified offline install, CLI, dashboard, hub and MCP round trip.');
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
