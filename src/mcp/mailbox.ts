import type { AdapterContext, AgentAdapter } from '../adapter.ts';
import { LIMITS } from '../protocol.ts';
import type { InboxMessage } from '../protocol.ts';

type Log = AdapterContext['log'];

/** Both the host bridge and the MCP server consume the same ordered, replayable stream. */
export async function followInbox(
  { client, session, log }: Pick<AdapterContext, 'client' | 'session' | 'log'>,
  signal: AbortSignal,
  receive: (message: InboxMessage) => Promise<void>,
): Promise<void> {
  let last = 0;
  await client.subscribe(session.id, {
    signal,
    onDisconnect: (error) => log('inbox disconnected: ' + error.message),
    async onMessage(message) {
      if (signal.aborted || message.readAt || message.seq <= last) return;
      await receive(message);
      last = message.seq;
    },
  });
}

export function diagnostic(log: Log, action: string, error: unknown): void {
  log(action + ': ' + (error instanceof Error ? error.message : String(error)));
}

/**
 * Serializes adapter calls with local read receipts. An inbox request can
 * finish before its corresponding SSE event, even on the same connection.
 */
export class Mailbox {
  readonly context: AdapterContext;
  private readonly adapter: AgentAdapter;
  private readonly unread = new Map<string, InboxMessage>();
  private readonly readAhead = new Map<string, number>();
  private lastEvent = 0;
  private started = false;
  private lifetime: AbortSignal;
  private pending: Promise<void> = Promise.resolve();

  constructor(context: AdapterContext, adapter: AgentAdapter, signal: AbortSignal = new AbortController().signal) {
    this.context = context;
    this.adapter = adapter;
    this.lifetime = signal;
  }

  get signal(): AbortSignal { return this.lifetime; }

  /** A multiplexed client identifies each tool call separately. Never
   * reconsume its proof or send a prompt to a different conversation. */
  get dedicated() { return !this.adapter.sessionFromRequest; }

  async assertCurrent(): Promise<void> {
    this.signal.throwIfAborted();
    if (this.adapter.watchSession && this.context.key !== await this.adapter.sessionKey()) {
      throw new Error('Conversation changed. Retry in the current conversation.');
    }
    this.signal.throwIfAborted();
  }

  private serialize(task: () => Promise<void>): Promise<void> {
    const next = this.pending.then(task);
    this.pending = next.catch(() => {});
    return next;
  }

  private async publishUnread(): Promise<void> {
    if (!this.adapter.unread) return;
    try {
      await this.adapter.unread([...this.unread.values()], this.context);
    } catch (error) {
      diagnostic(this.context.log, 'could not update local unread state', error);
    }
  }

  async start(signal: AbortSignal): Promise<void> {
    this.lifetime = signal;
    const { client, session, log } = this.context;
    if (!this.started) {
      await this.adapter.start?.(this.context);
      this.started = true;
    }
    if (this.adapter.unread) {
      this.unread.clear();
      let after = 0;
      while (!signal.aborted) {
        const page = await client.inbox(session.id, { after, limit: LIMITS.inboxPage }, signal);
        for (const message of page.messages) this.unread.set(message.id, message);
        if (page.messages.length < LIMITS.inboxPage || page.cursor <= after) break;
        after = page.cursor;
      }
      if (!signal.aborted) await this.publishUnread();
    }
    if (signal.aborted) return;
    // Subscribe even for pull-only adapters. The stream maintains presence.
    void followInbox(this.context, signal, (message) => this.serialize(async () => {
      if (signal.aborted) return;
      this.lastEvent = message.seq;
      // An ack before a reconnect can remove an item from SSE replay.
      for (const [id, seq] of this.readAhead) if (seq < message.seq) this.readAhead.delete(id);
      if (this.readAhead.delete(message.id)) return;
      if (this.adapter.unread && !this.unread.has(message.id)) {
        this.unread.set(message.id, message);
        await this.publishUnread();
      }
      try {
        const outcome = await this.adapter.deliver?.(message, this.context);
        if (outcome === 'shown') await this.markRead([message]);
      } catch (error) {
        // One broken channel must not lose this message or stall later deliveries.
        diagnostic(log, 'message remains unread', error);
      }
    })).catch((error: unknown) => diagnostic(log, 'inbox stream stopped', error));
  }

  ack(messages: InboxMessage[]): Promise<void> {
    return this.serialize(() => this.markRead(messages));
  }

  /** Expiration and owner actions have no incoming event in this mailbox.
   * Only remove known entries. New deliveries and local acks can race the read. */
  async reconcileUnread(through: number, count: number, signal: AbortSignal): Promise<void> {
    const stale = new Set<string>();
    for (const m of this.unread.values()) if (m.seq <= through) stale.add(m.id);
    if (count >= stale.size) return;
    if (count > 0) {
      const { client, session } = this.context;
      let after = 0;
      while (after < through) {
        const page = await client.inbox(session.id, { after, limit: LIMITS.inboxPage }, signal);
        for (const m of page.messages) stale.delete(m.id);
        if (page.messages.length < LIMITS.inboxPage || page.cursor <= after) break;
        after = page.cursor;
      }
    }
    await this.serialize(async () => {
      if (signal.aborted || this.signal.aborted) return;
      for (const id of stale) this.unread.delete(id);
      if (stale.size) await this.publishUnread();
    });
  }

  private async markRead(messages: InboxMessage[]): Promise<void> {
    const { client, session } = this.context;
    const unread = messages.filter((m) => !m.readAt);
    if (!unread.length) return;
    await this.assertCurrent();
    await client.ack(session.id, { ids: unread.map((m) => m.id) });
    for (const message of unread) {
      this.unread.delete(message.id);
      if (!this.adapter.sessionFromRequest && message.seq > this.lastEvent) this.readAhead.set(message.id, message.seq);
    }
    await this.publishUnread();
  }

  async stop(): Promise<void> {
    await this.pending;
    await this.adapter.stop?.();
  }
}
