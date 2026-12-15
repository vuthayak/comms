import { setTimeout as delay } from 'node:timers/promises';
import type { HubClient } from '../../client.ts';
import { wantsAutoAnswer } from '../../fork.ts';
import type { InboxMessage, Session } from '../../protocol.ts';
import { diagnostic, followInbox } from '../../mcp/mailbox.ts';
import { sessionInfo } from '../../mcp/session.ts';
import { WORK_INTERVAL_MS, WorkReporter } from '../../mcp/work.ts';
import { answerQuestion, codexKey, wakesCodex } from './index.ts';
import type { CodexConnection } from './rpc.ts';

export interface BridgeOptions {
  client: HubClient;
  connection: CodexConnection;
  /** Omitted only on the private app-server created for this launch. */
  threadId?: string;
  signal: AbortSignal;
  log: (line: string) => void;
}

interface Watch {
  abort: AbortController;
  done: Promise<void>;
}

async function watch(
  options: BridgeOptions, threadId: string, cwd: string, session: Session, signal: AbortSignal,
): Promise<void> {
  const { client, connection, log } = options;
  const confirmations = new Set<Promise<void>>();
  const end = new AbortController();
  const checking = AbortSignal.any([signal, end.signal]);
  const context = { client, session, log };
  const work = new WorkReporter(client, cwd, { signal: checking });
  const refresh = () => void work.refresh(context);
  const timer = setInterval(refresh, WORK_INTERVAL_MS);
  timer.unref();
  refresh();
  let processed = 0;
  try {
    await followInbox(context, signal, async (message) => {
      if (!wakesCodex(message)) return;
      // A batch can span an automatic question. Handle it by its own SSE
      // event even if later messages have already been submitted to Codex.
      // followInbox rejects replayed sequence numbers across reconnects.
      if (wantsAutoAnswer(message)) {
        void answerQuestion(message, context, connection, threadId, checking);
        return;
      }
      if (message.seq <= processed) return;
      try {
        // Coalesce a burst, and check that a simultaneous read_inbox hasn't
        // picked it up already. Only individual, directed messages can wake.
        await delay(120, undefined, { signal });
        const result = await client.inbox(session.id, { after: message.seq - 1, limit: 20 }, signal);
        const batch: InboxMessage[] = [];
        let size = 0;
        for (const item of result.messages) {
          if (!wakesCodex(item) || wantsAutoAnswer(item)) continue;
          if (batch.length && size + item.body.length > 16_000) break;
          size += item.body.length + 300;
          batch.push(item);
          processed = item.seq;
        }
        if (!batch.length) return;
        // Submit in order without holding newer messages behind a long model
        // step. Bound the number of simultaneous local confirmation checks.
        if (confirmations.size >= 8) await Promise.race(confirmations);
        const receipt = await connection.enqueue(threadId, batch, signal);
        if (!receipt) return;
        const confirmation = connection.confirmed(receipt, checking).then(async (shown) => {
          if (shown) await client.ack(session.id, { ids: batch.map((item) => item.id) });
          else if (!checking.aborted) log('Codex receipt unavailable. Check read_inbox.');
        }).catch((error: unknown) => diagnostic(log, 'Codex read receipt failed', error))
          .finally(() => { confirmations.delete(confirmation); });
        confirmations.add(confirmation);
      } catch (error) {
        if (!signal.aborted) diagnostic(log, 'Codex delivery unconfirmed, check read_inbox', error);
      }
    });
  } finally {
    clearInterval(timer);
    end.abort();
    await Promise.all(confirmations);
    await client.closeSession(session.id).catch((error: unknown) => diagnostic(log, 'session close', error));
  }
}

/** Follow only loaded root threads. Never resume a thread to deliver a message. */
export async function runBridge(options: BridgeOptions): Promise<void> {
  const { connection, threadId, signal, log, client } = options;
  const active = new Map<string, Watch>();
  let attached = false;
  let disconnected = false;
  try {
    while (!signal.aborted) {
      let loaded: Set<string>;
      try {
        loaded = new Set(await connection.loaded());
        disconnected = false;
      } catch (error) {
        if (threadId || signal.aborted) throw error;
        // A transient failure of our second socket must not take down a
        // healthy TUI. The launcher separately monitors the actual server.
        if (!disconnected) diagnostic(log, 'Codex bridge disconnected, retrying', error);
        disconnected = true;
        await delay(1200, undefined, { signal });
        continue;
      }
      if (threadId && !loaded.has(threadId)) {
        if (attached) return;
        throw new Error('The selected thread is not loaded on this Codex server.');
      }
      for (const [id, entry] of active) {
        if (!loaded.has(id)) {
          entry.abort.abort();
          await entry.done;
        }
      }
      for (const id of threadId ? [threadId] : loaded) {
        if (signal.aborted || active.has(id)) continue;
        try {
          const thread = await connection.thread(id);
          if (!thread) {
            if (threadId) throw new Error('Select an idle or active root Codex thread.');
            continue;
          }
          const session = await client.registerSession({
            ...await sessionInfo(thread.cwd), key: codexKey(id), agent: 'codex',
          });
          const abort = new AbortController();
          const done = watch(options, id, thread.cwd, session, AbortSignal.any([signal, abort.signal]))
            .catch((error: unknown) => diagnostic(log, 'Codex inbox stopped', error))
            .finally(() => { active.delete(id); });
          active.set(id, { abort, done });
          attached = true;
          log('Live delivery for ' + session.name + '.');
        } catch (error) {
          if (threadId) throw error;
          diagnostic(log, 'could not register Codex thread', error);
        }
      }
      await delay(1200, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    for (const entry of active.values()) entry.abort.abort();
    connection.close();
    await Promise.all([...active.values()].map((entry) => entry.done));
  }
}
