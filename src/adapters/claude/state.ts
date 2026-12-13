/**
 * Files the Claude Code adapter keeps under ~/.comms/run, one set per running
 * `claude` process. The MCP server writes what is unread; the hooks, which
 * are separate short-lived processes, read it without calling the hub.
 */
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commsHome } from '../../config.ts';
import { isAlive } from './process.ts';

type Env = Record<string, string | undefined>;

export interface UnreadEntry {
  id: string;
  seq: number;
  /** True for a question, request or reply sent to this session or its user: someone is waiting. */
  waiting: boolean;
}

/** Written by the MCP server. */
export interface RunState {
  claudePid: number;
  serverPid: number;
  key: string;
  sessionId: string | null;
  sessionName: string | null;
  /** True when messages are pushed into the session as channel events. */
  channel: boolean;
  unread: UnreadEntry[];
  updatedAt: string;
}

/** Written by the hooks: how far they have already told the agent about unread messages. */
export interface HookState {
  hintedSeq: number;
  stopSeq: number;
}

export function runDir(env: Env = process.env): string {
  return join(commsHome(env), 'run');
}

const statePath = (pid: number, env: Env) => join(runDir(env), `claude-${pid}.json`);
const hookStatePath = (pid: number, env: Env) => join(runDir(env), `claude-${pid}.hooks.json`);
const slotPath = (base: string, slot: number, env: Env) => join(runDir(env), `claude-slot-${base}-${slot}`);

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

function writeJson(path: string, value: unknown, env: Env): void {
  mkdirSync(runDir(env), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  renameSync(temp, path);
}

export function readRunState(pid: number, env: Env = process.env): RunState | null {
  return readJson<RunState>(statePath(pid, env));
}

export function writeRunState(state: RunState, env: Env = process.env): void {
  writeJson(statePath(state.claudePid, env), state, env);
}

export function readHookState(pid: number, env: Env = process.env): HookState {
  const stored = readJson<Partial<HookState>>(hookStatePath(pid, env));
  return { hintedSeq: Number(stored?.hintedSeq) || 0, stopSeq: Number(stored?.stopSeq) || 0 };
}

export function writeHookState(pid: number, state: HookState, env: Env = process.env): void {
  writeJson(hookStatePath(pid, env), state, env);
}

export function removeRunFiles(pid: number, env: Env = process.env): void {
  rmSync(statePath(pid, env), { force: true });
  rmSync(hookStatePath(pid, env), { force: true });
}

/**
 * The registration key for a Claude Code session: one per machine and project
 * directory, so that restarting Claude Code in a project comes back as the
 * same hub session with its mailbox. A second session running in the same
 * directory at the same time takes the next slot and is a separate session.
 */
export function claimSessionKey(
  input: { host: string; projectDir: string; claudePid: number },
  env: Env = process.env,
): { key: string; release: () => void } {
  const base = createHash('sha256').update(`${input.host}\0${input.projectDir}`).digest('hex').slice(0, 24);
  mkdirSync(runDir(env), { recursive: true, mode: 0o700 });
  for (let slot = 0; ; slot++) {
    const path = slotPath(base, slot, env);
    let mine = false;
    try {
      const fd = openSync(path, 'wx', 0o600);
      writeFileSync(fd, String(input.claudePid));
      closeSync(fd);
      mine = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const holder = Number(readJson<number>(path));
      if (holder === input.claudePid) {
        mine = true;
      } else if (!Number.isInteger(holder) || holder <= 1 || !isAlive(holder)) {
        // Left behind by a session that is gone. Take it over.
        rmSync(path, { force: true });
        slot--;
        continue;
      }
    }
    if (mine) {
      return {
        key: `claude-code:${base}${slot === 0 ? '' : `#${slot + 1}`}`,
        release: () => rmSync(path, { force: true }),
      };
    }
  }
}
