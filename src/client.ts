/**
 * Typed client for the hub's HTTP API. The MCP server, the CLI and the agent
 * adapters all talk to the hub through this.
 */
import { EVENT_MESSAGE } from './events.ts';
import type {
  AckRequest,
  AckResponse,
  AuditResponse,
  CreateUserRequest,
  CreateUserResponse,
  ErrorCode,
  HealthResponse,
  HeartbeatResponse,
  InboxMessage,
  InboxQuery,
  InboxResponse,
  ListSessionsResponse,
  ListUsersResponse,
  MeResponse,
  Message,
  RegisterSessionRequest,
  SendMessageRequest,
  SendMessageResponse,
  Session,
  ThreadResponse,
  UpdateSessionRequest,
  User,
} from './protocol.ts';

export interface HubClientOptions {
  /** Base URL of the hub, such as "http://127.0.0.1:4477". */
  url: string;
  /** A user token, or the admin token for the `admin*` methods. */
  token: string;
  fetch?: typeof fetch;
  /**
   * How long an ordinary request may take before it fails as unreachable, in
   * milliseconds. Default 15 000. A long-polling inbox call gets its wait on
   * top; an event stream has no limit.
   */
  timeoutMs?: number;
}

/** The hub answered with an error, or could not be reached (`code` is then "unreachable"). */
export class HubRequestError extends Error {
  readonly code: ErrorCode | 'unreachable';
  /** HTTP status, or 0 when the hub could not be reached. */
  readonly status: number;
  constructor(code: ErrorCode | 'unreachable', message: string, status: number) {
    super(message);
    this.name = 'HubRequestError';
    this.code = code;
    this.status = status;
  }
}

export interface SubscribeOptions {
  /** Only messages with a higher seq. Unread messages after it are replayed first. */
  after?: number;
  /** Abort to stop. */
  signal?: AbortSignal;
  onMessage: (message: InboxMessage) => void | Promise<void>;
  /** Called each time the stream is (re)established. */
  onConnect?: () => void;
  /** Called when the stream drops; the client reconnects on its own unless the error is final. */
  onDisconnect?: (error: HubRequestError) => void;
  /** Longest pause between reconnect attempts, in milliseconds. Default 15 000. */
  maxBackoffMs?: number;
}

export class HubClient {
  readonly url: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: HubClientOptions) {
    this.url = options.url.replace(/\/+$/, '');
    this.token = options.token;
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  // -- plumbing --------------------------------------------------------------

  /** `timeoutMs` null means no limit, for the event stream. */
  private async raw(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    timeoutMs: number | null = this.timeoutMs,
  ): Promise<Response> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const limit = timeoutMs === null ? undefined : AbortSignal.timeout(Math.ceil(timeoutMs));
    const signals = [signal, limit].filter((s): s is AbortSignal => s !== undefined);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.url}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      const why = limit?.aborted ? `no answer within ${Math.round(timeoutMs! / 1000)} seconds` : (err as Error).message;
      throw new HubRequestError('unreachable', `could not reach the hub at ${this.url}: ${why}`, 0);
    }
    if (!response.ok) {
      let code: ErrorCode = 'internal';
      let message = `the hub answered ${response.status}`;
      try {
        const parsed = (await response.json()) as { error?: { code?: ErrorCode; message?: string } };
        if (parsed.error?.code) code = parsed.error.code;
        if (parsed.error?.message) message = parsed.error.message;
      } catch {
        // Not JSON: keep the generic message.
      }
      throw new HubRequestError(code, message, response.status);
    }
    return response;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<T> {
    const response = await this.raw(method, path, body, signal, timeoutMs);
    try {
      return (await response.json()) as T;
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new HubRequestError('unreachable', `the answer from the hub at ${this.url} was cut off`, 0);
    }
  }

  // -- identity --------------------------------------------------------------

  health(): Promise<HealthResponse> {
    return this.request('GET', '/v1/health');
  }

  async me(): Promise<User> {
    return (await this.request<MeResponse>('GET', '/v1/me')).user;
  }

  // -- sessions --------------------------------------------------------------

  /** Registers this session, or resumes the one registered earlier under the same key. */
  async registerSession(req: RegisterSessionRequest): Promise<Session> {
    return (await this.request<{ session: Session }>('POST', '/v1/sessions', req)).session;
  }

  /** Sessions on the hub, online first. Without `all`, ones offline for more than a day are left out. */
  async listSessions(filter: { all?: boolean; user?: string } = {}): Promise<Session[]> {
    const params = new URLSearchParams();
    if (filter.all) params.set('all', '1');
    if (filter.user) params.set('user', filter.user);
    const query = params.size ? `?${params}` : '';
    return (await this.request<ListSessionsResponse>('GET', `/v1/sessions${query}`)).sessions;
  }

  async getSession(idOrName: string): Promise<Session> {
    return (await this.request<{ session: Session }>('GET', `/v1/sessions/${encodeURIComponent(idOrName)}`)).session;
  }

  async updateSession(id: string, patch: UpdateSessionRequest): Promise<Session> {
    return (await this.request<{ session: Session }>('PATCH', `/v1/sessions/${id}`, patch)).session;
  }

  /** Tells the hub the session is alive. Not needed while `subscribe` holds a stream open. */
  heartbeat(id: string): Promise<HeartbeatResponse> {
    return this.request('POST', `/v1/sessions/${id}/heartbeat`);
  }

  /** Marks the session offline. Messages sent to it are kept for when it registers again. */
  async closeSession(id: string): Promise<void> {
    await this.request('DELETE', `/v1/sessions/${id}`);
  }

  // -- messages --------------------------------------------------------------

  send(req: SendMessageRequest): Promise<SendMessageResponse> {
    return this.request('POST', '/v1/messages', req);
  }

  /** Messages addressed to the session, oldest first. With `wait`, holds until one arrives. */
  inbox(id: string, query: InboxQuery = {}, signal?: AbortSignal): Promise<InboxResponse> {
    const params = new URLSearchParams();
    if (query.unread === false) params.set('unread', '0');
    if (query.after !== undefined) params.set('after', String(query.after));
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    if (query.wait !== undefined) params.set('wait', String(query.wait));
    const suffix = params.size ? `?${params}` : '';
    const timeout = this.timeoutMs + (query.wait ?? 0) * 1000;
    return this.request('GET', `/v1/sessions/${id}/inbox${suffix}`, undefined, signal, timeout);
  }

  /** Marks messages read for the session. */
  ack(id: string, req: AckRequest): Promise<AckResponse> {
    return this.request('POST', `/v1/sessions/${id}/ack`, req);
  }

  /** Every message of a conversation the caller takes part in. Accepts any message id of the thread. */
  async thread(messageId: string): Promise<Message[]> {
    return (await this.request<ThreadResponse>('GET', `/v1/threads/${messageId}`)).messages;
  }

  /** The newest messages the caller's own sessions sent or received, oldest first. */
  async myMessages(limit?: number): Promise<Message[]> {
    const suffix = limit === undefined ? '' : `?limit=${limit}`;
    return (await this.request<ThreadResponse>('GET', `/v1/messages${suffix}`)).messages;
  }

  /**
   * One event stream: unread messages first, then new ones as they arrive.
   * Ends when the connection drops. Most callers want `subscribe`, which
   * reconnects.
   */
  async *events(
    id: string,
    options: { after?: number; signal?: AbortSignal; onOpen?: () => void } = {},
  ): AsyncGenerator<InboxMessage, void, void> {
    const query = options.after !== undefined ? `?after=${options.after}` : '';
    const response = await this.raw('GET', `/v1/sessions/${id}/events${query}`, undefined, options.signal, null);
    // The hub has accepted the stream; messages may still be a long way off.
    options.onOpen?.();
    if (!response.body) return;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        // Normalized over the whole buffer: a CR LF pair can arrive split across two chunks.
        buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
        let end: number;
        while ((end = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          let event = 'message';
          const data: string[] = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
          }
          if (event === EVENT_MESSAGE && data.length > 0) yield JSON.parse(data.join('\n')) as InboxMessage;
        }
      }
    } finally {
      reader.cancel().catch(() => {});
    }
  }

  /**
   * Keeps an event stream open, reconnecting with a growing pause, and calls
   * `onMessage` for each message in order. Resolves when `signal` aborts.
   * Rejects when the hub refuses the session for good (bad token, session
   * gone, not the owner).
   */
  async subscribe(id: string, options: SubscribeOptions): Promise<void> {
    const maxBackoff = options.maxBackoffMs ?? 15_000;
    let after = options.after;
    let backoff = 500;
    while (!options.signal?.aborted) {
      const stream = this.events(id, {
        after,
        signal: options.signal,
        onOpen: () => {
          backoff = 500;
          options.onConnect?.();
        },
      });
      try {
        for (;;) {
          const next = await stream.next();
          if (next.done) break;
          await options.onMessage(next.value);
          after = next.value.seq;
        }
        options.onDisconnect?.(new HubRequestError('unreachable', 'the event stream ended', 0));
      } catch (err) {
        // A callback that threw leaves the stream mid-read: close it before reconnecting.
        await stream.return().catch(() => {});
        if (options.signal?.aborted) return;
        const error =
          err instanceof HubRequestError ? err : new HubRequestError('unreachable', (err as Error).message, 0);
        if (['unauthorized', 'forbidden', 'not_found'].includes(error.code)) throw error;
        options.onDisconnect?.(error);
      }
      if (options.signal?.aborted) return;
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', wake);
          resolve();
        };
        const timer = setTimeout(wake, backoff);
        options.signal?.addEventListener('abort', wake, { once: true });
      });
      backoff = Math.min(backoff * 2, maxBackoff);
    }
  }

  // -- admin (needs the admin token) -----------------------------------------

  adminCreateUser(req: CreateUserRequest): Promise<CreateUserResponse> {
    return this.request('POST', '/v1/admin/users', req);
  }

  async adminListUsers(): Promise<User[]> {
    return (await this.request<ListUsersResponse>('GET', '/v1/admin/users')).users;
  }

  async adminListSessions(): Promise<Session[]> {
    return (await this.request<ListSessionsResponse>('GET', '/v1/admin/sessions')).sessions;
  }

  async adminThread(messageId: string): Promise<Message[]> {
    return (await this.request<ThreadResponse>('GET', '/v1/admin/threads/' + encodeURIComponent(messageId))).messages;
  }

  /** Issues a new token for the user; the old one stops working. */
  adminRotateToken(name: string): Promise<CreateUserResponse> {
    return this.request('POST', `/v1/admin/users/${encodeURIComponent(name)}/token`);
  }

  async adminRemoveUser(name: string): Promise<void> {
    await this.request('DELETE', `/v1/admin/users/${encodeURIComponent(name)}`);
  }

  /** The audit log, oldest first. With `recent`, the newest `limit` messages instead. */
  adminMessages(query: { after?: number; limit?: number; recent?: boolean } = {}): Promise<AuditResponse> {
    const params = new URLSearchParams();
    if (query.after !== undefined) params.set('after', String(query.after));
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    if (query.recent) params.set('recent', '1');
    const suffix = params.size ? `?${params}` : '';
    return this.request('GET', `/v1/admin/messages${suffix}`);
  }
}
