import { createConnection } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { renderPeerMessage, shouldWakeSession } from '../../adapter.ts';
import type { InboxMessage } from '../../protocol.ts';
import { VERSION } from '../../version.ts';

export const defaultSocket = (env = process.env) => env.COMMS_CODEX_SOCKET ||
  join(env.CODEX_HOME || join(homedir(), '.codex'), 'app-server-control', 'app-server-control.sock');

export interface CodexThread {
  id: string;
  cwd: string;
  modelProvider: string;
  model: string | null;
  parentThreadId?: string | null;
  ephemeral?: boolean;
  forkedFromId?: string | null;
  source?: unknown;
  threadSource?: string | null;
  originator?: string | null;
  status: { type: string };
  canAcceptDirectInput?: boolean;
}

type Pending = {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
};

interface Receipt {
  threadId: string;
  turnId: string;
  output: string;
}

const outputName = 'comms_message';

interface ForkEvents {
  completed: (threadId: string, turn: CompletedTurn) => void;
  denyRequest: (threadId: string) => boolean;
  disconnected: (error: Error) => void;
}

export interface CompletedTurn {
  id: string;
  status: string;
  items: { type: string; phase?: string | null; text?: string }[];
}

/** A second, local-only client on the server the TUI already uses. */
export class CodexConnection {
  private readonly path: string;
  private socket?: WebSocket;
  private connecting?: Promise<void>;
  private readonly requests = new Map<number, Pending>();
  private sequence = 0;
  private stopped = false;
  private readonly events?: ForkEvents;

  constructor(path: string, events?: ForkEvents) {
    if (!isAbsolute(path) || path.includes('\0')) throw new Error('Provide an absolute Codex Unix socket path.');
    this.path = path;
    this.events = events;
  }

  /** Fork notifications and experimental capabilities stay off the bridge socket. */
  forFork(events: ForkEvents): CodexConnection {
    return new CodexConnection(this.path, events);
  }

  private disconnect(socket: WebSocket, error: Error): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.connecting = undefined;
    for (const entry of this.requests.values()) {
      clearTimeout(entry.timeout);
      entry.reject(error);
    }
    this.requests.clear();
    if (this.events) {
      this.stopped = true;
      this.events.disconnected(error);
    }
    socket.terminate();
  }

  private async connect(): Promise<void> {
    // Pass the path directly to net. Treating it as a URL escapes spaces
    // and Unicode in real home directories and interprets ':' as a port.
    const socket = new WebSocket('ws+unix:/codex', {
      createConnection: () => createConnection({ path: this.path }),
      handshakeTimeout: 3000, maxPayload: 4 * 1024 * 1024, perMessageDeflate: false,
    });
    this.socket = socket;
    socket.on('error', (error) => this.disconnect(socket, error));
    socket.on('close', () => this.disconnect(socket, new Error('Codex connection closed.')));
    socket.on('message', (data) => {
      if (this.socket !== socket) return;
      let reply;
      try {
        reply = JSON.parse(data.toString());
      } catch {
        return this.disconnect(socket, new Error('Invalid JSON from the Codex socket.'));
      }
      if (reply?.method === 'turn/completed' && reply.id == null && reply.params?.turn) {
        this.events?.completed(reply.params.threadId, reply.params.turn);
      }
      // Even with MCP off, a thread can inherit host-defined dynamic tools.
      // Deny them only on our own copy. Never handle the live user's requests.
      if (reply?.method && reply.id != null && this.events?.denyRequest(reply.params?.threadId)) {
        socket.send(JSON.stringify({ id: reply.id, error: { code: -32601, message: 'Tools unavailable in this copy.' } }));
      }
      if (!reply || reply.method || typeof reply.id !== 'number') return;
      const entry = this.requests.get(reply.id);
      if (!entry) return;
      this.requests.delete(reply.id);
      clearTimeout(entry.timeout);
      if (reply.error) entry.reject(new Error('Codex request failed: ' + String(reply.error.message)));
      else entry.resolve(reply.result);
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
      socket.once('close', () => reject(new Error('Codex connection closed during startup.')));
    });
    await this.send(socket, 'initialize', {
      clientInfo: { name: 'comms', title: 'Comms', version: VERSION },
      ...(this.events && { capabilities: { experimentalApi: true } }),
    });
    socket.send(JSON.stringify({ method: 'initialized' }));
  }

  private send(socket: WebSocket, method: string, params: object): Promise<unknown> {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.requests.delete(id);
        reject(new Error('Codex did not answer ' + method + ' in time.'));
      }, 4000);
      this.requests.set(id, { resolve, reject, timeout });
      socket.send(JSON.stringify({ id, method, params }), (error) => {
        if (error) this.disconnect(socket, error);
      });
    });
  }

  async request<T>(method: string, params: object): Promise<T> {
    if (this.stopped) throw new Error('Codex connection has stopped.');
    this.connecting ??= this.connect().catch((error: Error) => {
      if (this.socket) this.disconnect(this.socket, error);
      throw error;
    });
    await this.connecting;
    if (!this.socket) throw new Error('Codex is disconnected.');
    return await this.send(this.socket, method, params) as T;
  }

  async loaded(): Promise<string[]> {
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const page: { data: string[]; nextCursor: string | null } =
        await this.request('thread/loaded/list', { cursor });
      ids.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    return ids;
  }

  async thread(threadId: string): Promise<CodexThread | null> {
    const { thread } = await this.request<{ thread: CodexThread }>('thread/read', { threadId, includeTurns: false });
    // Codex 0.177.4 confirms forkedFromId when creating a copy but can
    // omit it on thread/read while the copy is still visible to discovery.
    const copy = thread.ephemeral && (thread.forkedFromId || thread.threadSource === 'comms' || thread.originator === 'comms');
    if (thread.id !== threadId || thread.parentThreadId || copy || thread.canAcceptDirectInput === false ||
      (typeof thread.source === 'object' && thread.source !== null && 'subAgent' in thread.source) ||
      !['idle', 'active'].includes(thread.status.type)) return null;
    return thread;
  }

  /**
   * This one operation works across the idle/active race. Its success only
   * means accepted. Acknowledge on the hub only after the exact tool output
   * appears in the target turn. Do not resume a closed or different thread.
   */
  async enqueue(threadId: string, messages: InboxMessage[], signal?: AbortSignal): Promise<Receipt | null> {
    signal?.throwIfAborted();
    if (!messages.length || !messages.every(shouldWakeSession)) return null;
    if (!(await this.loaded()).includes(threadId) || !(await this.thread(threadId))) return null;
    const output = messages.map(renderPeerMessage).join('\n\n');
    signal?.throwIfAborted();
    const { turn } = await this.request<{ turn: { id: string } }>('turn/start', {
      threadId, input: [], toolOutput: { name: outputName, output },
    });
    return turn?.id ? { threadId, turnId: turn.id, output } : null;
  }

  async confirmed({ threadId, turnId, output }: Receipt, signal?: AbortSignal): Promise<boolean> {
    // This local check is scoped to one turn. No history leaves the machine.
    type Items = { data: { item: { type: string; name?: string; output?: unknown } }[] };
    try {
      // Busy turns may not record queued output until the current model
      // request finishes. The bridge can continue checking in the background.
      const waits = [60, 250, 700, 1500];
      if (signal) waits.push(3000, 5000, 5000, 5000, 5000, 5000);
      for (const wait of waits) {
        await delay(wait, undefined, { signal });
        const { data } = await this.request<Items>('thread/items/list', {
          threadId, turnId, sortDirection: 'desc', limit: 16,
        });
        if (data.some(({ item }) => item.type === 'functionCallOutput' && item.name === outputName && item.output === output)) return true;
      }
    } catch {
      // Old stores cannot page items. Cancellation and disconnect also leave the message unread.
    }
    return false;
  }

  close(): void {
    this.stopped = true;
    if (this.socket) this.disconnect(this.socket, new Error('Codex connection closed.'));
  }
}
