/**
 * In-memory fan-out from "a message was stored" to whoever is waiting for it:
 * open event streams and long-polling inbox calls. Nothing here is durable;
 * the store is the record, and a reconnecting adapter reads what it missed.
 */
import type { InboxMessage } from '../protocol.ts';

export interface StreamHandlers {
  message: (m: InboxMessage) => void;
  /** The hub is ending the stream: the session was closed or its user removed. */
  close: () => void;
}

export class Bus {
  private readonly streams = new Map<string, Set<StreamHandlers>>();
  private readonly waiters = new Map<string, Set<() => void>>();

  /** Registers an open event stream. Returns the function that removes it. */
  stream(sessionId: string, handlers: StreamHandlers): () => void {
    let set = this.streams.get(sessionId);
    if (!set) this.streams.set(sessionId, (set = new Set()));
    set.add(handlers);
    return () => {
      set.delete(handlers);
      if (set.size === 0 && this.streams.get(sessionId) === set) this.streams.delete(sessionId);
    };
  }

  /** True while the session has at least one event stream open. */
  streaming(sessionId: string): boolean {
    return (this.streams.get(sessionId)?.size ?? 0) > 0;
  }

  publish(sessionId: string, message: InboxMessage): void {
    for (const s of [...(this.streams.get(sessionId) ?? [])]) s.message(message);
    for (const wake of [...(this.waiters.get(sessionId) ?? [])]) wake();
  }

  /** Ends every open stream and pending wait of a session. */
  disconnect(sessionId: string): void {
    for (const s of [...(this.streams.get(sessionId) ?? [])]) s.close();
    for (const wake of [...(this.waiters.get(sessionId) ?? [])]) wake();
  }

  /** Release all stream and long-poll timers when the hub stops. */
  disconnectAll(): void {
    for (const id of new Set([...this.streams.keys(), ...this.waiters.keys()])) this.disconnect(id);
  }

  /** Resolves when a message is published for the session, the time is up, or the request is aborted. */
  next(sessionId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      let set = this.waiters.get(sessionId);
      if (!set) this.waiters.set(sessionId, (set = new Set()));
      const waiters = set;
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        waiters.delete(done);
        if (waiters.size === 0 && this.waiters.get(sessionId) === waiters) this.waiters.delete(sessionId);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      signal?.addEventListener('abort', done, { once: true });
      waiters.add(done);
      if (signal?.aborted) done();
    });
  }
}
