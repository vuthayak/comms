/**
 * The read-only copy of a Claude Code conversation that answers a question
 * automatically (see src/fork.ts). It is `claude -p` resuming a fork of the
 * conversation, so it knows everything the conversation knows, but:
 *
 *  - it has no tools at all: it answers from what the conversation already
 *    holds, and cannot read files (secrets included), edit, run or fetch;
 *  - no MCP servers load, comms included, so it cannot message anyone;
 *  - hooks are off and the comms hooks also stand down (COMMS_FORK);
 *  - the fork is not saved, so it never shows up in /resume;
 *  - the hub token is not passed on;
 *  - spending is capped.
 */
import { spawn } from 'node:child_process';
import type { ForkRunner } from '../../fork.ts';
import { findClaude, quietClaudeEnv, type ClaudeExecutable } from './executable.ts';

/** Most a single automatic answer may spend, in US dollars. */
export const FORK_BUDGET_USD = '0.50';
/** No built-in tools. A project directory is no boundary for secrets, so the copy reads nothing new. */
export const FORK_TOOLS = '';

/** The arguments for one fork of `sessionId`. Exported so tests can hold the isolation to account. */
export function forkArgs(sessionId: string): string[] {
  return [
    '-p',
    '--resume', sessionId,
    '--fork-session',
    '--no-session-persistence',
    '--tools', FORK_TOOLS,
    '--permission-mode', 'dontAsk',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--settings', '{"disableAllHooks":true}',
    '--max-budget-usd', FORK_BUDGET_USD,
    '--output-format', 'json',
  ];
}

/** Everything the fork inherits from this process, minus what would let it reach the hub. */
export function forkEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || /^COMMS_/.test(name) || name === 'CLAUDE_CODE_SESSION_ID') continue;
    out[name] = value;
  }
  out.COMMS_FORK = '1';
  return out;
}

export interface ClaudeForkOptions {
  /** The conversation to copy, as Claude Code knows it. Undefined when not known: then no fork. */
  sessionId: () => string | undefined;
  env?: Record<string, string | undefined>;
  /**
   * The `claude` executable, for tests. Default: findClaude, which takes an
   * absolute $COMMS_CLAUDE_BIN, else `claude` on PATH, else the Claude desktop
   * app's verified copy (a session in the Code tab). With none, no fork runs.
   */
  command?: string;
  /** Finds Claude Code when neither command nor $COMMS_CLAUDE_BIN is given. Default: findClaude. For tests. */
  locate?: () => ClaudeExecutable | undefined;
}

export function claudeForkRunner(options: ClaudeForkOptions): ForkRunner {
  const env = options.env ?? process.env;
  return {
    agent: 'claude-code',
    answer({ prompt, cwd, signal }) {
      const id = options.sessionId();
      if (!id) return Promise.reject(new Error('this conversation’s Claude Code session ID is not known yet'));
      // One resolver for every environment: an absolute $COMMS_CLAUDE_BIN, PATH, or the
      // desktop app's verified copy. Never a bare name looked up wherever the fork runs.
      const found = options.command ? undefined : (options.locate ?? (() => findClaude({ env })))();
      const command = options.command ?? found?.path;
      if (!command) return Promise.reject(new Error('no trusted Claude Code was found to answer with'));
      const childEnv = found?.source === 'desktop' ? quietClaudeEnv(forkEnv(env)) : forkEnv(env);
      return new Promise((resolve, reject) => {
        const child = spawn(command, forkArgs(id), { cwd, env: childEnv, signal, stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => { if (stdout.length < 1_000_000) stdout += chunk; });
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => { if (stderr.length < 4_000) stderr += chunk; });
        child.on('error', reject);
        child.on('close', (code) => {
          let parsed: { result?: unknown; is_error?: unknown; subtype?: unknown } | undefined;
          try {
            parsed = JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
          } catch {
            // Fall through to the error below.
          }
          if (code === 0 && parsed && parsed.is_error !== true && typeof parsed.result === 'string') {
            resolve({ text: parsed.result });
          } else {
            const detail = typeof parsed?.subtype === 'string' ? parsed.subtype : stderr.trim().split('\n').at(-1) || `exit ${code}`;
            reject(new Error(`claude fork failed: ${detail}`));
          }
        });
        child.stdin.on('error', () => {}); // a child that exits early closes its stdin
        child.stdin.end(prompt);
      });
    },
  };
}
