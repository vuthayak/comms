import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { antigravityInstalled, bundledCodex, macApplications, onPath } from '../adapters/executables.ts';
import { AGENTS, type AgentName as Agent } from './agents.ts';
import { HubClient } from '../client.ts';
import { loadConfig, readConfigFile, saveConfig } from '../config.ts';
import { parse, printable, UsageError } from './client.ts';
import type { CliIo } from './client.ts';
import { localConfig, manageLocal } from './local.ts';

export function detected(roots = macApplications()): Agent[] {
  // Regular Claude Chat is a separate opt-in. Detecting the app should
  // only recommend the coding integration in the default selection.
  const home = process.env.HOME || homedir();
  return AGENTS.filter(name => {
    if (name === 'claude-desktop') return false;
    if (onPath(name)) return true;
    if (name === 'claude') return roots.some(root => existsSync(join(root, 'Claude.app', 'Contents', 'Info.plist')));
    if (name === 'codex') return !!bundledCodex(roots);
    if (name === 'antigravity') return antigravityInstalled(roots);
    return existsSync(join(home, '.cursor'));
  });
}

async function selectAgents(io: CliIo, raw?: string): Promise<Agent[]> {
  if (raw === undefined) {
    const found = detected();
    io.out('Detected agents  ' + (found.join(', ') || 'none'));
    if (found.includes('claude')) io.out('claude covers the Claude Desktop Code tab and terminal. Add claude-desktop for regular Chat.');
    if (found.includes('codex')) io.out('codex covers local desktop and terminal chats.');
    if (found.includes('antigravity')) io.out('antigravity covers the Antigravity CLI and desktop app.');
    if (!io.interactive) {
      if (found.length) io.out('To connect them, run comms init --agents ' + found.join(','));
      return [];
    }
    const fallback = found.join(',') || 'none';
    io.err('Connect which agents for this user? Enter claude,codex,antigravity,cursor,claude-desktop or none [' + fallback + ']');
    raw = (await io.stdin('agents')).trim() || fallback;
  }
  if (raw === 'none') return [];
  const selected = [...new Set(raw.split(',').map((s) => s.trim()))];
  if (selected.some((s) => !AGENTS.some((name) => name === s))) {
    throw new UsageError('Use --agents claude,codex,antigravity,cursor,claude-desktop with any subset, or --agents none.');
  }
  return selected as Agent[];
}

async function install(agent: Agent): Promise<string[]> {
  if (agent === 'cursor' || agent === 'claude-desktop') return (await import('./stdio.ts')).configureStdio(agent, true);
  if (agent === 'codex') return (await import('../adapters/codex/install.ts')).installCodex({ preserveExisting: true });
  if (agent === 'antigravity') return (await import('../adapters/antigravity/install.ts')).installAntigravity({ preserveExisting: true });
  return (await import('../adapters/claude/install.ts')).installClaude({ preserveExisting: true });
}

/** A saved login always wins. A team hub outage must never reconfigure the machine. */
async function connect(io: CliIo, localOnly: boolean, share: boolean) {
  const current = loadConfig();
  const local = localConfig();
  if (current && (!local || current.url !== local.url || current.token !== local.token)) {
    if (share || localOnly) throw new UsageError('A different hub is configured. Use a separate COMMS_HOME for local mode.');
    const user = await new HubClient(current).me();
    io.out(printable('Connected as ' + user.name + ' on ' + current.url + '. Kept the existing login.'));
    return;
  }
  if (!current && (process.env.COMMS_URL || readConfigFile().url)) {
    throw new Error('A hub URL is already configured. Run comms login --token-stdin to finish signing in.');
  }
  const state = await manageLocal('start', share);
  const config = localConfig();
  if (!config || state === 'stopped') throw new Error('Local hub did not start.');
  const user = await new HubClient(config).me();
  if (!current) saveConfig(config, process.env, 'local');
  io.out('Local hub running at ' + config.url + ' as ' + user.name + '. Work sharing ' + (state === 'sharing' ? 'on.' : 'off.'));
  if (share && state !== 'sharing') throw new Error('To enable work sharing, run comms local stop and then comms local start --share-work.');
}

export async function setup(command: 'init' | 'local', args: string[], io: CliIo) {
  if (command === 'local') {
    const { values, positionals } = parse(args, { 'share-work': { type: 'boolean' } });
    const [action] = positionals;
    if (positionals.length !== 1 || (action !== 'start' && action !== 'status' && action !== 'stop') ||
        (action !== 'start' && values['share-work'])) {
      throw new UsageError('Use comms local start [--share-work], comms local status or comms local stop.');
    }
    if (action === 'start') return connect(io, true, !!values['share-work']);
    const state = await manageLocal(action);
    io.out(state === 'stopped' ? 'Local hub stopped.' :
      'Local hub running at ' + localConfig()!.url + '. Work sharing ' + (state === 'sharing' ? 'on.' : 'off.'));
    return;
  }
  const { values, positionals } = parse(args, { agents: { type: 'string' }, 'share-work': { type: 'boolean' } });
  if (positionals.length) throw new UsageError('Use comms init [--agents claude,codex,antigravity,cursor,claude-desktop|none] [--share-work].');
  const selected = await selectAgents(io, values.agents);
  await connect(io, false, !!values['share-work']);
  const current = loadConfig();
  const local = localConfig();
  if (local && current?.url === local.url && current.token === local.token) {
    io.out('After a reboot, run comms local start to bring the local hub back.');
  }
  const failed: Agent[] = [];
  for (const agent of selected) {
    try {
      for (const line of await install(agent)) io.out(printable(line));
    } catch (error) {
      io.err(printable(agent + ' setup failed. ' + (error as Error).message));
      failed.push(agent);
    }
  }
  if (failed.length) throw new Error('Retry the remaining integrations with comms init --agents ' + failed.join(','));
  io.out('Restart your agents, then start a chat and ask "Use comms to show me who\'s online." Run comms doctor to check the setup.');
}
