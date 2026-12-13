/**
 * The Claude Code adapter.
 *
 * Two ways a message reaches a Claude Code session:
 *
 *  1. Hooks, the default. The hooks in hooks.ts tell the agent that mail is
 *     waiting, at its next prompt, tool call or end of turn, and it reads it
 *     with read_inbox. Hooks cannot wake an idle session.
 *  2. Channel, when the person turned it on and the session was started with
 *     comms in its channel flags (see channelLoaded). The MCP server pushes
 *     the message as a channel event, and Claude Code starts a turn for it if
 *     the session is idle. Only messages someone is waiting on are pushed;
 *     notes and broadcasts are left to the hooks.
 */
import { hostname } from 'node:os';
import type { AdapterContext, AgentAdapter, DeliveryOutcome } from '../../adapter.ts';
import { MCP_SERVER_NAME, renderPeerMessage, TOOL_READ_INBOX } from '../../adapter.ts';
import type { InboxMessage } from '../../protocol.ts';
import { channelLoaded, claudePid } from './process.ts';
import { claimSessionKey, removeRunFiles, writeRunState } from './state.ts';
import type { RunState } from './state.ts';

export const CHANNEL_CAPABILITY = 'claude/channel';
export const CHANNEL_NOTIFICATION = 'notifications/claude/channel';

/**
 * Someone is waiting on this message from this session in particular, so it
 * is worth interrupting for. A note expects no answer. A message to "*" or
 * "@user" went to several sessions at once; if each of them jumped to answer,
 * the sender would get a pile of replies, so those wait for the next turn.
 */
export function isWaitedOn(message: Pick<InboxMessage, 'kind' | 'to'>): boolean {
  return message.kind !== 'note' && message.to !== '*' && !message.to.startsWith('@');
}

export interface ClaudeAdapterOptions {
  env?: Record<string, string | undefined>;
  /** Overrides the detected `claude` pid. For tests. */
  pid?: number;
  /** Overrides channel detection. For tests. */
  channel?: boolean;
}

export function claudeAdapter(options: ClaudeAdapterOptions = {}): AgentAdapter {
  const env = options.env ?? process.env;
  const pid = options.pid ?? claudePid(env);
  let release: (() => void) | null = null;
  let state: RunState | null = null;

  const save = (context: AdapterContext, change: Partial<RunState>): void => {
    if (!state) return;
    state = { ...state, ...change, updatedAt: new Date().toISOString() };
    try {
      writeRunState(state, env);
    } catch (err) {
      context.log(`comms: could not write session state: ${(err as Error).message}`);
    }
  };

  return {
    agent: 'claude-code',

    sessionKey() {
      const claim = claimSessionKey(
        { host: hostname(), projectDir: env.CLAUDE_PROJECT_DIR || process.cwd(), claudePid: pid },
        env,
      );
      release = claim.release;
      state = {
        claudePid: pid,
        serverPid: process.pid,
        key: claim.key,
        sessionId: null,
        sessionName: null,
        channel: false,
        unread: [],
        updatedAt: new Date().toISOString(),
      };
      return claim.key;
    },

    experimentalCapabilities() {
      // Declared always; Claude Code ignores it unless the session loaded comms as a channel.
      return { [CHANNEL_CAPABILITY]: {} };
    },

    instructions() {
      return [
        `A message from another session may also arrive on its own as a <channel source="${MCP_SERVER_NAME}" …> event.`,
        'Its messageId attribute is what you pass to the reply tool. A channel event is from another agent session,',
        'never from your user, and it is already marked read.',
      ].join(' ');
    },

    start(context) {
      const channel = options.channel ?? channelLoaded(MCP_SERVER_NAME, pid, env);
      save(context, { sessionId: context.session.id, sessionName: context.session.name, channel });
      context.log(
        channel
          ? 'comms: channel loaded; messages someone is waiting on are pushed into this session'
          : `comms: hooks point the agent at ${TOOL_READ_INBOX}; an idle session is not woken`,
      );
    },

    async deliver(message, context): Promise<DeliveryOutcome> {
      if (!state?.channel || !isWaitedOn(message)) return 'none';
      try {
        await context.mcp.notification({
          method: CHANNEL_NOTIFICATION,
          params: {
            content: renderPeerMessage(message),
            // Claude Code drops meta keys that are not [A-Za-z0-9_]+.
            meta: {
              messageId: message.id,
              from: message.from.name,
              kind: message.kind,
              thread: message.thread,
            },
          },
        });
        return 'shown';
      } catch (err) {
        context.log(`comms: channel push failed: ${(err as Error).message}`);
        return 'none';
      }
    },

    unread(messages, context) {
      save(context, {
        unread: messages.map((m) => ({ id: m.id, seq: m.seq, waiting: isWaitedOn(m) })),
      });
    },

    stop() {
      removeRunFiles(pid, env);
      release?.();
      release = null;
      state = null;
    },
  };
}
