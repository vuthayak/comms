/**
 * The Claude Code adapter.
 *
 * Two ways a message reaches a Claude Code session:
 *
 *  1. Hooks, the default. The hooks in hooks.ts tell the agent that mail is
 *     waiting at its next prompt or tool call, and it reads it
 *     with read_inbox. Hooks cannot wake an idle session.
 *  2. Channel, when the person turned it on and the session was started with
 *     comms in its channel flags (see channelLoaded). The MCP server pushes
 *     the message as a channel event, and Claude Code starts a turn for it if
 *     the session is idle. Only messages someone is waiting on are pushed;
 *     notes, broadcasts and routed tells are left to the hooks.
 *
 * And one way a message is answered without reaching it: when the person
 * allows automatic answers, an eligible question goes to a read-only copy of
 * the conversation (fork.ts) and the session itself never sees it. If the
 * copy cannot answer, the question stays unread and the hooks mention it at
 * the next natural moment; it is not pushed or held as urgent.
 */
import { randomUUID } from 'node:crypto';
import { reviewSignal } from '../../attention.ts';
import type { AdapterContext, AgentAdapter, DeliveryOutcome } from '../../adapter.ts';
import { MCP_SERVER_NAME, renderPeerMessage, shouldWakeSession, TOOL_READ_INBOX } from '../../adapter.ts';
import { autoAnswer, wantsAutoAnswer } from '../../fork.ts';
import type { ForkRunner } from '../../fork.ts';
import type { InboxMessage } from '../../protocol.ts';
import { claudeForkRunner } from './fork.ts';
import { channelLoaded, claudePid, processStart } from './process.ts';
import { claudeSessionKey, readHookState, removeRunFiles, watchHookState, writeRunState } from './state.ts';
import type { RunState } from './state.ts';

export const CHANNEL_CAPABILITY = 'claude/channel';
export const CHANNEL_NOTIFICATION = 'notifications/claude/channel';

export const isWaitedOn = shouldWakeSession;

export interface ClaudeAdapterOptions {
  env?: Record<string, string | undefined>;
  /** Overrides the detected `claude` pid. For tests. */
  pid?: number;
  /** Overrides channel detection. For tests. */
  channel?: boolean;
  /** Overrides the read-only copy used for automatic answers. For tests. */
  forkRunner?: ForkRunner;
  /** Where the copy runs: the project directory. Default $CLAUDE_PROJECT_DIR, else the current directory. */
  cwd?: string;
}

export function claudeAdapter(options: ClaudeAdapterOptions = {}): AgentAdapter {
  const env = options.env ?? process.env;
  const pid = options.pid ?? claudePid(env);
  // The stdio environment is a snapshot. Hooks know about --continue,
  // /clear and /resume. Without either ID, isolate this connection.
  const start = processStart(pid);
  let key = claudeSessionKey(env.CLAUDE_CODE_SESSION_ID) ?? 'claude-code:temporary:' + randomUUID();
  let nativeId = claudeSessionKey(env.CLAUDE_CODE_SESSION_ID) ? env.CLAUDE_CODE_SESSION_ID : undefined;
  const sessionKey = () => {
    const hook = readHookState(pid, env);
    if (hook.key && hook.processStart === start) {
      if (hook.key !== key) nativeId = undefined;
      key = hook.key;
      if (hook.nativeId) nativeId = hook.nativeId;
    }
    return key;
  };
  let state: RunState | null = null;

  // Automatic answers: which questions a copy is working on, has answered, or gave back.
  // A copy is bound to the conversation that owned this mailbox when the question arrived.
  const runnerFor = (conversation: string): ForkRunner => options.forkRunner ?? claudeForkRunner({ sessionId: () => conversation, env });
  const cwd = options.cwd ?? env.CLAUDE_PROJECT_DIR ?? process.cwd();
  const forking = new Set<string>();
  const answered = new Set<string>();
  const givenBack = new Set<string>();
  let lastUnread: InboxMessage[] = [];
  let readThrough = 0;
  let stopping = new AbortController();
  let reviewTimer: NodeJS.Timeout | undefined;
  const unreadEntries = (messages: InboxMessage[]) => messages
    .filter((m) => m.seq > readThrough && !forking.has(m.id) && !answered.has(m.id))
    .map((m) => ({ id: m.id, seq: m.seq, waiting: isWaitedOn(m) && !givenBack.has(m.id) }));

  const save = (context: AdapterContext, change: Partial<RunState>): void => {
    if (!state || context.session.id !== state.sessionId || state.key !== sessionKey()) return;
    state = { ...state, ...change, updatedAt: new Date().toISOString() };
    try {
      writeRunState(state, env);
    } catch (err) {
      context.log(`comms: could not write session state: ${(err as Error).message}`);
    }
  };

  return {
    agent: 'claude-code',

    sessionKey,

    watchSession(changed, signal) {
      watchHookState(pid, env, () => {
        if (!signal.aborted && state?.key !== sessionKey()) changed();
      }, signal);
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
      // stop() aborts copies in flight; a mailbox for the next conversation starts fresh.
      if (stopping.signal.aborted) stopping = new AbortController();
      const channel = options.channel ?? channelLoaded(MCP_SERVER_NAME, pid, env);
      state = {
        claudePid: pid, serverPid: process.pid, key: context.key ?? sessionKey(),
        sessionId: context.session.id, sessionName: context.session.name, channel,
        unread: [], updatedAt: new Date().toISOString(),
      };
      save(context, {});
      // Session hooks and model turns never wait on this probe. Cache only a
      // count-derived signal, and discard late responses after /clear.
      const lifetime = stopping.signal;
      let probing = false;
      const probe = async () => {
        if (probing || lifetime.aborted) return;
        probing = true;
        try {
          const signal = AbortSignal.any([lifetime, AbortSignal.timeout(5000)]);
          // Decisions can expire or be handled in the terminal without a
          // stream event. Keep everything that arrived during this check.
          const known = lastUnread.length;
          const newest = lastUnread.at(-1)?.seq ?? 0;
          const info = await context.client.attention(context.session.id, signal);
          if (signal.aborted) return;
          if (info.unread < known && context.reconcileUnread) {
            await context.reconcileUnread(newest, info.unread, signal);
            if (signal.aborted) return;
          }
          const review = reviewSignal(info);
          const cleared = info.unread === 0 && newest > readThrough;
          if (cleared) readThrough = newest;
          if (cleared || review?.version !== state?.review?.version) {
            save(context, { review, unread: unreadEntries(lastUnread) });
          }
        } catch { /* Old or offline hub. Normal mail still works. */ }
        finally { probing = false; }
      };
      void probe();
      reviewTimer = setInterval(probe, 15_000).unref();
      context.log(
        channel
          ? 'comms: channel loaded; messages someone is waiting on are pushed into this session'
          : `comms: hooks point the agent at ${TOOL_READ_INBOX}; an idle session is not woken`,
      );
    },

    async deliver(message, context): Promise<DeliveryOutcome> {
      if (!isWaitedOn(message) && !message.background) return 'none';
      if (answered.has(message.id)) return 'shown';
      if (forking.has(message.id) || givenBack.has(message.id)) return 'none';
      const current = sessionKey();
      const conversation = nativeId;
      // Only when this mailbox still belongs to the conversation Claude Code is in, and we know its ID.
      const ours = (context.key ?? state?.key) === current && claudeSessionKey(conversation) === current;
      if (wantsAutoAnswer(message, env) && ours && conversation) {
        // Answer in the background; deliveries are serialized and a copy can take minutes.
        forking.add(message.id);
        save(context, { unread: unreadEntries(lastUnread) });
        const run = stopping.signal;
        void autoAnswer(message, context, runnerFor(conversation), { cwd, env, signal: run }).then(async (outcome) => {
          if (run.aborted) return; // stopped meanwhile: this mailbox is gone, its sets were cleared
          forking.delete(message.id);
          if (outcome === 'answered') {
            answered.add(message.id);
            // Through the mailbox when it offers that, so its own unread list drops the question too.
            await (context.ack ? context.ack(message) : context.client.ack(context.session.id, { ids: [message.id] }).then(() => {}))
              .catch((error: unknown) => context.log(`comms: could not mark ${message.id} read: ${(error as Error).message}`));
          } else {
            // Declined, failed, or no longer allowed: the session sees it at its next prompt, unhurried.
            givenBack.add(message.id);
          }
          // A newer message may have been hinted while this one was hidden.
          save(context, { unread: unreadEntries(lastUnread), ...(outcome !== 'answered' && { returnedId: message.id }) });
        });
        return 'none';
      }
      if (!isWaitedOn(message) || !state?.channel || state.sessionId !== context.session.id || state.key !== sessionKey()) return 'none';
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
      lastUnread = messages;
      save(context, { unread: unreadEntries(messages) });
    },

    stop() {
      clearInterval(reviewTimer);
      stopping.abort();
      forking.clear();
      answered.clear();
      givenBack.clear();
      lastUnread = [];
      readThrough = 0;
      if (state) removeRunFiles(pid, env, state.key);
      state = null;
    },
  };
}
