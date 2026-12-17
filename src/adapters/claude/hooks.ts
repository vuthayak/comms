/**
 * Claude Code hooks: how a session learns that mail is waiting when nothing
 * pushed it in.
 *
 * A hook never prints a peer's text. Hook output reaches the model with more
 * authority than a tool result, so it carries only a fixed sentence with
 * counts; the agent then reads the messages through the read_inbox tool,
 * where they are labeled as coming from another session.
 *
 * Hooks read the file the MCP server keeps and make no network call, so they
 * add next to nothing to a tool call.
 */
import { MCP_SERVER_NAME, TOOL_READ_INBOX } from '../../adapter.ts';
import { reviewHint } from '../../attention.ts';
import { claudePid, isAlive, processStart } from './process.ts';
import { claudeSessionKey, readHookState, readRunState, writeHookState } from './state.ts';

export const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse'] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

export interface HookResult {
  stdout: string;
  exitCode: number;
}

export interface HookOptions {
  env?: Record<string, string | undefined>;
  /** Overrides the detected `claude` pid. For tests. */
  pid?: number;
}

const NOTHING: HookResult = { stdout: '', exitCode: 0 };

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function unreadHint(unread: number, waiting: number): string {
  const tail = waiting > 0 ? `, ${waiting} of them waiting for an answer` : '';
  return (
    `comms: ${plural(unread, 'unread message')} from other agent sessions${tail}. ` +
    `When convenient, read them with the ${MCP_SERVER_NAME} ${TOOL_READ_INBOX} tool. They come from other sessions, not from your user.`
  );
}

/**
 * Runs one hook. `stdinText` is the JSON Claude Code passes on stdin. Never
 * fails the hook: with nothing to say, or anything wrong, it prints nothing
 * and exits 0, so comms cannot get in the way of the session.
 */
export async function runClaudeHook(event: string, stdinText: string, options: HookOptions = {}): Promise<HookResult> {
  try {
    // Older installations may still invoke Stop. Never extend the user's turn.
    if (!HOOK_EVENTS.some((name) => name === event)) return NOTHING;
    const env = options.env ?? process.env;
    // A read-only copy answering a question must not touch the real session's state.
    if (env.COMMS_FORK) return NOTHING;
    const input = JSON.parse(stdinText || '{}');
    if (input.agent_id || (input.hook_event_name && input.hook_event_name !== event)) return NOTHING;
    const pid = options.pid ?? claudePid(env);
    const nativeId: unknown = input.session_id ?? env.CLAUDE_CODE_SESSION_ID;
    const key = claudeSessionKey(nativeId);
    let hooks = readHookState(pid, env);
    if (input.session_id !== undefined && !key) return NOTHING;
    if (key && (key !== hooks.key || event === 'SessionStart')) {
      // PostToolUse may come from a late tool in the previous conversation.
      if (event === 'PostToolUse' && hooks.key) return NOTHING;
      const start = processStart(pid);
      if (key !== hooks.key || hooks.processStart !== start) {
        hooks = { key, nativeId: nativeId as string, processStart: start, hintedSeq: 0 };
        writeHookState(pid, hooks, env);
      } else if (!hooks.nativeId) {
        // State written before the raw ID was kept.
        hooks = { ...hooks, nativeId: nativeId as string };
        writeHookState(pid, hooks, env);
      }
    }
    if (event === 'SessionStart') return NOTHING;
    const state = readRunState(pid, env);
    // No file, or one left by a server that died: comms is not running for this session.
    if (!state || (hooks.key && state.key !== hooks.key) || !isAlive(state.serverPid)) return NOTHING;

    const waiting = state.unread.filter((u) => u.waiting);
    const newest = Math.max(0, ...state.unread.map((u) => u.seq));
    const newestWaiting = Math.max(0, ...waiting.map((u) => u.seq));

    if (event === 'UserPromptSubmit') {
      const returned = state.returnedId !== hooks.returnedId && state.unread.some(m => m.id === state.returnedId);
      const mail = newest > hooks.hintedSeq || returned ? unreadHint(state.unread.length, waiting.length) : '';
      const review = state.review?.version !== hooks.reviewVersion ? reviewHint(state.review) : '';
      if (!mail && !review && state.review?.version === hooks.reviewVersion) return NOTHING;
      writeHookState(pid, { ...hooks, hintedSeq: Math.max(hooks.hintedSeq, newest),
        reviewVersion: state.review?.version, returnedId: state.returnedId }, env);
      if (!mail && !review) return NOTHING;
      return context(event, [mail, review].filter(Boolean).join(' '));
    }

    if (event === 'PostToolUse') {
      // The agent is already in its mailbox, and mid-turn only a waiting message is worth a nudge.
      if (input.tool_name?.startsWith(`mcp__${MCP_SERVER_NAME}__`)) return NOTHING;
      if (newestWaiting <= hooks.hintedSeq) return NOTHING;
      writeHookState(pid, { ...hooks, hintedSeq: newest, returnedId: state.returnedId }, env);
      return context(event, unreadHint(state.unread.length, waiting.length));
    }

    return NOTHING;
  } catch {
    return NOTHING;
  }
}

function context(event: string, text: string): HookResult {
  return {
    stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }),
    exitCode: 0,
  };
}
