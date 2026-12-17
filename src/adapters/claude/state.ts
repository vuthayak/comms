/**
 * Files under ~/.comms/run, keyed by Claude's process so the MCP server and
 * short-lived hooks can find each other. Only the conversation ID determines
 * the durable mailbox. A PID or working directory can be reused.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, unwatchFile, watchFile, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commsHome } from '../../config.ts';
import type { ReviewSignal } from '../../attention.ts';

type Env = Record<string, string | undefined>;

export interface UnreadEntry {
  id: string;
  seq: number;
  /** A question, request or reply addressed to this one session. */
  waiting: boolean;
}

/** Written by the MCP server. */
export interface RunState {
  claudePid: number;
  serverPid: number;
  key: string;
  sessionId: string | null;
  sessionName: string | null;
  channel: boolean;
  unread: UnreadEntry[];
  review?: ReviewSignal;
  returnedId?: string;
  updatedAt: string;
}

/** Written by hooks. The hook's ID can change while the MCP environment stays fixed. */
export interface HookState {
  key?: string;
  /**
   * Claude Code's own ID for the conversation, which `--resume` takes. Kept
   * only in this owner-only file, for automatic answers; the hub sees a hash.
   */
  nativeId?: string;
  processStart?: string;
  hintedSeq: number;
  reviewVersion?: string;
  returnedId?: string;
}

export function runDir(env: Env = process.env): string {
  return join(commsHome(env), 'run');
}

const statePath = (pid: number, env: Env) => join(runDir(env), `claude-${pid}.json`);
const hookStatePath = (pid: number, env: Env) => join(runDir(env), `claude-${pid}.hooks.json`);

/** Do not publish the host's raw resume identifier. */
export function claudeSessionKey(id: unknown): string | undefined {
  if (typeof id !== 'string' || !/^[\w-]{1,160}$/.test(id)) return;
  return 'claude-code:session:' + createHash('sha256').update(id).digest('hex');
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

function writeJson(path: string, value: unknown, env: Env): void {
  mkdirSync(runDir(env), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function readRunState(pid: number, env: Env = process.env): RunState | null {
  return readJson<RunState>(statePath(pid, env));
}

export function writeRunState(state: RunState, env: Env = process.env): void {
  writeJson(statePath(state.claudePid, env), state, env);
}

export function readHookState(pid: number, env: Env = process.env): HookState {
  const stored = readJson<Partial<HookState>>(hookStatePath(pid, env));
  const key = stored?.key;
  return {
    key: typeof key === 'string' && /^claude-code:session:[a-f0-9]{64}$/.test(key) ? key : undefined,
    nativeId: typeof stored?.nativeId === 'string' && claudeSessionKey(stored.nativeId) === key ? stored.nativeId : undefined,
    processStart: stored?.processStart,
    hintedSeq: Number(stored?.hintedSeq) || 0,
    ...(stored?.reviewVersion && { reviewVersion: stored.reviewVersion }),
    ...(stored?.returnedId && { returnedId: stored.returnedId }),
  };
}

export function writeHookState(pid: number, state: HookState, env: Env = process.env): void {
  writeJson(hookStatePath(pid, env), state, env);
}

/** Observe atomic file replacement, including when the first hook runs after MCP starts. */
export function watchHookState(pid: number, env: Env, changed: () => void, signal: AbortSignal): void {
  const path = hookStatePath(pid, env);
  watchFile(path, { persistent: false, interval: 250 }, changed);
  signal.addEventListener('abort', () => unwatchFile(path, changed), { once: true });
}

export function removeRunFiles(pid: number, env: Env, key: string): void {
  const state = readRunState(pid, env);
  if (state && (state.serverPid !== process.pid || state.key !== key)) return;
  rmSync(statePath(pid, env), { force: true });
  // A newer SessionStart may already have handed us the next conversation.
  const next = readHookState(pid, env).key;
  if (!next || next === key) rmSync(hookStatePath(pid, env), { force: true });
}
