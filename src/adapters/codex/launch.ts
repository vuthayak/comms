import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { clientFromConfig } from '../../config.ts';
import { runBridge } from './bridge.ts';
import { builtCli, codexMcpConfig } from './install.ts';
import { CodexConnection, defaultSocket } from './rpc.ts';

function start(args: string[], interactive: boolean) {
  const child = spawn('codex', args, { stdio: interactive ? 'inherit' : ['ignore', 'ignore', 'inherit'] });
  const exited = new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve(code ?? 1));
  });
  async function stop() {
    if (child.exitCode !== null || child.signalCode || !child.pid) return;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    try {
      await exited.catch(() => {});
    } finally {
      clearTimeout(timer);
    }
  }
  return { exited, stop };
}

/** Push runs outside the MCP process because Codex can start stdio servers lazily. */
export async function runCodex(args: string[], log: (message: string) => void): Promise<number> {
  const client = clientFromConfig();
  const controller = new AbortController();
  const { signal } = controller;
  const shutdown = () => controller.abort();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  let folder: string | undefined;
  let backend: ReturnType<typeof start> | undefined;
  let tui: ReturnType<typeof start> | undefined;
  let bridge: Promise<void> | undefined;
  for (const name of signals) process.on(name, shutdown);
  try {
    if (args[0] === '--attach') {
      const { values } = parseArgs({ args, options: { attach: { type: 'string' }, socket: { type: 'string' } } });
      if (!values.attach) throw new Error('Use comms codex --attach <thread-id> [--socket <path>].');
      await runBridge({ client, connection: new CodexConnection(values.socket ?? defaultSocket()), threadId: values.attach, signal, log });
      return 0;
    }
    if (args.some((arg) => arg === '--no-daemon' || arg === '--remote' || arg.startsWith('--remote='))) {
      throw new Error('comms codex manages its own server. Use --attach <thread-id> for an existing one.');
    }
    const config = codexMcpConfig(builtCli());
    folder = mkdtempSync(join(tmpdir(), 'comms-codex-'));
    const path = join(folder, 'bridge.sock');
    const address = 'unix://' + path;
    const overrides = Object.entries(config).flatMap(([key, value]) => ['-c', 'mcp_servers.comms.' + key + '=' + JSON.stringify(value)]);
    backend = start(['app-server', '--listen', address, ...overrides], false);
    const serverStopped = backend.exited.then((code) => { throw new Error('Codex app-server exited (' + code + ').'); });
    const deadline = Date.now() + 15_000;
    while (!existsSync(path)) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for Codex to open its Unix socket.');
      await Promise.race([serverStopped, delay(80, undefined, { signal })]);
    }
    bridge = runBridge({ client, connection: new CodexConnection(path), signal, log });
    tui = start(['--remote', address, ...args], true);
    return await Promise.race([tui.exited, serverStopped, bridge.then(() => 0)]);
  } catch (error) {
    if (signal.aborted) return 130;
    throw error;
  } finally {
    controller.abort();
    await tui?.stop();
    await bridge?.catch(() => {});
    await backend?.stop();
    if (folder) rmSync(folder, { recursive: true, force: true });
    for (const name of signals) process.off(name, shutdown);
  }
}
