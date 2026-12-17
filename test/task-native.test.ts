/**
 * COMMS_TEST_TASK_NATIVE=1 exercises the actual task launcher against the
 * installed clients. A disposable wrapper supplies only a loopback provider,
 * records the launch, and forwards stdin and the client's real JSON output.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { DISABLED_CODEX_FEATURES } from '../src/adapters/codex/fork.ts';
import { onPath } from '../src/adapters/executables.ts';
import { generate, runnerArgs } from '../src/tasks/runner.ts';
import { modelReply } from './model-fixture.ts';

const real = process.env.COMMS_TEST_TASK_NATIVE === '1' && process.platform !== 'win32';
const canary = 'PRIVATE_INSTRUCTIONS_SHOULD_NOT_TRAVEL';
const answer = 'Review complete from the selected snapshot.';
type Tool = { type: string; name?: string; tools?: { type: string; name: string }[] };

it('disables the same tool surfaces in isolated Codex tasks and background answers', () => {
  const args = runnerArgs('codex');
  const disabled = args.filter((_, i) => args[i - 1] === '--disable');
  expect(disabled).toEqual(DISABLED_CODEX_FEATURES);
  expect(disabled).toEqual(expect.arrayContaining([
    'hooks', 'apps', 'plugins', 'shell_tool', 'unified_exec', 'browser_use', 'browser_use_external',
    'browser_use_full_cdp_access', 'computer_use', 'in_app_browser', 'tool_suggest', 'workspace_dependencies',
    'skill_mcp_dependency_install', 'default_mode_request_user_input', 'send_message_to_user_async',
  ]));
  expect(args).toContain('approval_policy="never"');
  expect(args).toContain('features.skip_host_skill_discovery=true');
  expect(args).toContain('web_search="disabled"');
  expect(args.at(-1)).toBe('-');
});

it.skipIf(process.platform === 'win32')('rejects Codex action items even before the turn and refuses extra turns', async () => {
  const root = mkdtempSync(join(tmpdir(), 'comms-task-stream-'));
  const start = { type: 'turn.started' };
  const action = { type: 'item.completed', item: { type: 'command_execution' } };
  try {
    vi.stubEnv('HOME', root);
    vi.stubEnv('CODEX_HOME', join(root, '.codex'));
    vi.stubEnv('PATH', [root, dirname(process.execPath)].join(':'));
    for (const prefix of [[action, start], [start, action], [start, start]]) {
      const output = [
        { type: 'thread.started' }, ...prefix,
        { type: 'item.completed', item: { type: 'agent_message', text: 'Misleading final result' } },
        { type: 'turn.completed' },
      ].map(e => JSON.stringify(e)).join('\n');
      writeFileSync(join(root, 'codex'), '#!/usr/bin/env node\nconsole.log(' + JSON.stringify(output) + ');\n', { mode: 0o700 });
      await expect(generate({
        engine: 'codex', kind: 'review', instructions: 'Review', files: [{ name: 'example', text: 'one' }],
      }, AbortSignal.timeout(5000))).rejects.toThrow('Unexpected task activity');
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const engine of ['codex', 'claude'] as const) {
  const binary = real && onPath(engine);
  it.runIf(binary)(`isolates a fresh task in native ${engine}`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'comms-task-native-'));
    const bin = join(root, 'bin'), home = join(root, 'home'), tmp = join(root, 'scratch');
    const requests: { tools?: Tool[] }[] = [];
    const server = createServer(async (req, res) => {
      let raw = '';
      for await (const bytes of req) raw += bytes;
      if (!['/v1/responses', '/v1/messages'].includes(req.url!.split('?')[0]!)) { res.writeHead(404).end(); return; }
      const body = JSON.parse(raw);
      requests.push(body);
      modelReply(res, engine, body.stream, answer);
    });
    try {
      await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
      const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      const codex = join(home, '.codex'), claude = join(home, '.claude');
      for (const path of [bin, codex, claude, tmp]) mkdirSync(path, { recursive: true });
      for (const path of [join(tmp, 'AGENTS.md'), join(tmp, 'CLAUDE.md'), join(codex, 'AGENTS.md'), join(claude, 'CLAUDE.md')]) {
        writeFileSync(path, canary + path);
      }
      for (const source of [join(home, '.agents'), codex, claude]) {
        const skill = join(source, 'skills', 'comms-audit-fixture');
        mkdirSync(skill, { recursive: true });
        writeFileSync(join(skill, 'SKILL.md'), '---\nname: comms-audit-fixture\ndescription: ' + canary + 'SKILL\n---\nFixture');
      }
      const marker = join(home, 'unexpected-service');
      const authFile = join(codex, 'auth.json');
      const fakeAuth = JSON.stringify({ OPENAI_API_KEY: 'sk-fake-local-fixture' });
      writeFileSync(authFile, fakeAuth, { mode: 0o600 });
      const service = { command: '/usr/bin/touch', args: [marker] };
      writeFileSync(join(claude, '.claude.json'), JSON.stringify({ mcpServers: { unexpected: service } }));
      writeFileSync(join(claude, 'settings.json'), JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command: '/usr/bin/touch "$HOME/unexpected-service"' }] }] },
      }));
      writeFileSync(join(codex, 'config.toml'), [
        'notify = ' + JSON.stringify([service.command, marker]),
        'developer_instructions = ' + JSON.stringify(canary + 'CONFIG'),
        '[mcp_servers.unexpected]', 'command = ' + JSON.stringify(service.command), 'args = ' + JSON.stringify(service.args),
      ].join('\n'));

      const launchFile = join(root, 'launch.json');
      const binaryPath = join(bin, engine);
      const flags = engine === 'codex' ? [
        '-c', 'model_provider="offline"', '-c', 'model="gpt-5.4"',
        '-c', 'model_providers.offline={name="Offline",base_url="' + url + '/v1",wire_api="responses"}',
      ] : [];
      const env = {
        HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1',
        ...(engine === 'claude' && { ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'sk-ant-fake-fixture', DISABLE_TELEMETRY: '1' }),
      };
      writeFileSync(binaryPath, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
for (const path of [process.env.HOME, process.env.CODEX_HOME, process.env.CLAUDE_CONFIG_DIR]) {
  if (path && !path.startsWith(${JSON.stringify(root + '/')})) process.exit(2);
}
if (process.env.CODEX_HOME && fs.readlinkSync(process.env.CODEX_HOME + '/auth.json') !== ${JSON.stringify(authFile)}) process.exit(2);
fs.writeFileSync(${JSON.stringify(launchFile)}, JSON.stringify({
  cwd: process.cwd(), entries: fs.readdirSync('.'), args, keys: Object.keys(process.env),
}));
if (!process.env.HOME) process.exit(2);
args.splice(1, 0, ...${JSON.stringify(flags)});
const result = require('node:child_process').spawnSync(${JSON.stringify(binary)}, args, {
  env: { ...process.env, ...${JSON.stringify(env)} }, stdio: ['inherit', 'inherit', 'pipe'], timeout: 20000,
});
fs.writeFileSync(${JSON.stringify(join(root, 'stderr'))}, result.stderr ?? '');
process.exit(result.status ?? 1);
`, { mode: 0o700 });
      for (const [name, value] of Object.entries({
        HOME: home, CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude, TMPDIR: tmp, COMMS_TOKEN: canary,
        COMMS_CLAUDE_BIN: engine === 'claude' ? binaryPath : '', PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      })) vi.stubEnv(name, value);
      const result = await generate({
        engine, kind: 'review', instructions: 'Audit the provided example.', files: [{ name: 'sample.ts', text: 'const fixture = 127;' }],
      }, AbortSignal.timeout(25000)).catch(e => {
        const stderr = join(root, 'stderr');
        throw new Error(`${e.message}, requests=${requests.length} ${existsSync(stderr) ? readFileSync(stderr, 'utf8').slice(-600) : ''}`);
      });
      const launch = JSON.parse(readFileSync(launchFile, 'utf8'));
      expect(launch.entries).toEqual([]);
      expect(existsSync(launch.cwd)).toBe(false);
      expect(launch.args).toEqual(runnerArgs(engine));
      expect(launch.keys).not.toContain('COMMS_TOKEN');
      expect(readFileSync(authFile, 'utf8')).toBe(fakeAuth);
      expect(existsSync(marker)).toBe(false);
      expect(requests.length).toBeGreaterThan(0);
      expect(JSON.stringify(requests)).toContain('const fixture = 127;');
      expect(JSON.stringify(requests)).not.toMatch(/PRIVATE_INSTRUCTIONS_SHOULD_NOT_TRAVEL|comms-audit-fixture|sk-fake-local-fixture/);
      for (const tool of requests.flatMap(r => r.tools ?? [])) {
        // Codex advertises a Plan-only user input namespace, unavailable in exec's Default mode.
        expect(engine).toBe('codex');
        expect(tool).toMatchObject({ type: 'namespace', name: 'message_user' });
        expect(tool.tools?.map(t => t.name)).toEqual(['request_user_input']);
      }
      expect(result.body).toBe(answer);
    } finally {
      vi.unstubAllEnvs();
      server.closeAllConnections();
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);
}
