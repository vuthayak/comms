/**
 * Typed client for the hub's HTTP API. The MCP server, the CLI and the agent
 * adapters all talk to the hub through this.
 */
import { EVENT_MESSAGE } from './events.ts';
import type {
  AttentionResponse,
  ListDecisionsResponse,
  DecisionResponse,
  ListPendingResponse,
  ListTellsResponse,
  PendingItem,
  RoutingSettings,
  Tell,
  TellRequest,
  TellResponse,
  AckRequest,
  AckResponse,
  AuditResponse,
  CreateInviteRequest,
  CreateInviteResponse,
  CreateUserRequest,
  CreateUserResponse,
  HubSettings,
  Invite,
  JoinCheckResponse,
  JoinRequest,
  JoinResponse,
  ListInvitesResponse,
  ErrorCode,
  FindSessionsQuery,
  FindSessionsResponse,
  HealthResponse,
  HeartbeatResponse,
  InboxMessage,
  InboxQuery,
  InboxResponse,
  ListSessionsResponse,
  ListUsersResponse,
  MeResponse,
  Message,
  AutoCheckResponse,
  Policy,
  PolicyResponse,
  RegisterSessionRequest,
  SessionPolicyOverrides,
  SessionPolicyResponse,
  SendMessageRequest,
  SendMessageResponse,
  Session,
  SessionMatch,
  ThreadResponse,
  UpdateSessionRequest,
  User,
  ApproveTaskRequest, CancelTaskRequest, ClaimTaskRequest, ClaimTaskResponse, CompleteTaskRequest, CreateTaskRequest,
  CreateTaskResponse, DeclineTaskRequest, FailTaskRequest, LaterTaskRequest, ListOwnerTasksResponse, ListTasksResponse,
  OwnerKeyResponse, OwnerTask, OwnerTaskResponse, ReleaseTaskRequest, RenewTaskRequest, RenewTaskResponse, RetryTaskRequest,
  Task, TaskStatus,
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
    // An empty token is for the open routes, such as joining: send no credential at all.
    const headers: Record<string, string> = this.token ? { authorization: `Bearer ${this.token}` } : {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    const limit = timeoutMs === null ? undefined : AbortSignal.timeout(Math.ceil(timeoutMs));
    const signals = [signal, limit].filter((s): s is AbortSignal => s !== undefined);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.url}${path}`, {
        method,
        headers,
        // A hub never redirects. Following one could carry a token, or an invite's account, to another server.
        redirect: 'error',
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

  async connectionStatus(): Promise<MeResponse> {
    return this.request<MeResponse>('GET', '/v1/me?pending=1');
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

  /** What the caller allows for their own sessions. */
  async getPolicy(): Promise<Policy> {
    return (await this.request<PolicyResponse>('GET', '/v1/me/policy')).policy;
  }

  /** The account policy and the caller's per-session settings, in one call. */
  getPolicies(): Promise<PolicyResponse> {
    return this.request('GET', '/v1/me/policy');
  }

  /** What applies to one of the caller's sessions, its account defaults and its own settings. */
  getSessionPolicy(sessionId: string): Promise<SessionPolicyResponse> {
    return this.request('GET', `/v1/sessions/${encodeURIComponent(sessionId)}/policy`);
  }

  /** Replaces a session's own settings. {} puts it back on the account policy. */
  /** With `expected` (the overrides as read), the save is refused with conflict if they changed meanwhile. */
  /**
   * With `expected` (the overrides as read) and `expectedDefaults` (the account
   * policy as read, `defaults`), the save is refused with conflict if either
   * changed meanwhile.
   */
  setSessionPolicy(
    sessionId: string, overrides: SessionPolicyOverrides, expected?: SessionPolicyOverrides, expectedDefaults?: Policy,
  ): Promise<SessionPolicyResponse> {
    return this.request('PUT', `/v1/sessions/${encodeURIComponent(sessionId)}/policy`, { overrides, expected, expectedDefaults });
  }

  /** With `expected` (what was read), the save is refused with conflict if the policy changed meanwhile. */
  async setPolicy(policy: Policy, expected?: Policy): Promise<Policy> {
    return (await this.request<PolicyResponse>('PUT', '/v1/me/policy', { policy, expected })).policy;
  }

  /** Asks the hub, just before a fork starts, whether this session may still answer the question automatically. */
  autoAnswerCheck(sessionId: string, messageId: string, signal?: AbortSignal, attempt?: 'claim' | 'finish'): Promise<AutoCheckResponse> {
    return this.request('POST', `/v1/sessions/${sessionId}/auto-check`, { messageId, ...(attempt ? { attempt } : {}) }, signal);
  }

  /** Who is working on a path, a topic or in a repository, best match first. */
  async findSessions(query: FindSessionsQuery): Promise<SessionMatch[]> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value) params.set(key, value);
    return (await this.request<FindSessionsResponse>('GET', `/v1/sessions/find?${params}`)).matches;
  }

  async getSession(idOrName: string): Promise<Session> {
    return (await this.request<{ session: Session }>('GET', `/v1/sessions/${encodeURIComponent(idOrName)}`)).session;
  }

  async updateSession(id: string, patch: UpdateSessionRequest): Promise<Session> {
    return (await this.request<{ session: Session }>('PATCH', `/v1/sessions/${id}`, patch)).session;
  }

  // -- routing: tell a person ----------------------------------------------

  /** Sends to exactly one of a person's sessions, chosen by the hub, or queues it for them. */
  tell(req: TellRequest): Promise<TellResponse> {
    return this.request('POST', '/v1/tell', req);
  }

  /** The caller's own sent tells, newest first. */
  async tells(limit?: number): Promise<Tell[]> {
    const query = limit === undefined ? '' : `?limit=${limit}`;
    return (await this.request<ListTellsResponse>('GET', `/v1/tells${query}`)).tells;
  }

  async getTell(id: string): Promise<Tell> {
    return (await this.request<{ tell: Tell }>('GET', `/v1/tells/${encodeURIComponent(id)}`)).tell;
  }

  /** Tells sent from one of the caller's sessions: all an agent needs to follow up on its own. */
  async sessionTells(sessionId: string, limit?: number): Promise<Tell[]> {
    const query = limit === undefined ? '' : `?limit=${limit}`;
    return (await this.request<ListTellsResponse>('GET', `/v1/sessions/${encodeURIComponent(sessionId)}/tells${query}`)).tells;
  }

  async sessionTell(sessionId: string, tellId: string): Promise<Tell> {
    return (await this.request<{ tell: Tell }>(
      'GET', `/v1/sessions/${encodeURIComponent(sessionId)}/tells/${encodeURIComponent(tellId)}`,
    )).tell;
  }

  routing(): Promise<RoutingSettings> {
    return this.request('GET', '/v1/me/routing');
  }

  /**
   * Id or name of one of the caller's sessions, or null for none. With
   * `expectedId` (the default's id as read, or null), the save is refused with
   * conflict if it changed meanwhile.
   */
  setRouting(defaultSession: string | null, expectedId?: string | null): Promise<RoutingSettings> {
    return this.request('PUT', '/v1/me/routing', { defaultSession, expected: expectedId });
  }

  /** Tells waiting for the caller to choose a session, oldest first. */
  async pending(): Promise<PendingItem[]> {
    return (await this.request<ListPendingResponse>('GET', '/v1/me/pending')).pending;
  }

  assignPending(id: string, session: string): Promise<TellResponse> {
    return this.request('POST', `/v1/me/pending/${encodeURIComponent(id)}/assign`, { session });
  }

  async dismissPending(id: string): Promise<Tell> {
    return (await this.request<{ tell: Tell }>('POST', `/v1/me/pending/${encodeURIComponent(id)}/dismiss`)).tell;
  }

  // -- delegation: tasks (account token) -------------------------------------

  /** Proposes a task to a person's agent. Nothing reaches their sessions; they approve it themselves. */
  createTask(req: CreateTaskRequest): Promise<CreateTaskResponse> {
    return this.request('POST', '/v1/tasks', req);
  }

  /** The caller's own proposed tasks, newest first. */
  async tasks(limit?: number): Promise<Task[]> {
    const query = limit === undefined ? '' : `?limit=${limit}`;
    return (await this.request<ListTasksResponse>('GET', `/v1/tasks${query}`)).tasks;
  }

  async getTask(id: string): Promise<Task> {
    return (await this.request<{ task: Task }>('GET', `/v1/tasks/${encodeURIComponent(id)}`)).task;
  }

  /** Tasks proposed from one of the caller's sessions. */
  async sessionTasks(sessionId: string, limit?: number): Promise<Task[]> {
    const query = limit === undefined ? '' : `?limit=${limit}`;
    return (await this.request<ListTasksResponse>('GET', `/v1/sessions/${encodeURIComponent(sessionId)}/tasks${query}`)).tasks;
  }

  async sessionTask(sessionId: string, taskId: string): Promise<Task> {
    return (await this.request<{ task: Task }>(
      'GET', `/v1/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}`,
    )).task;
  }

  async cancelTask(id: string, req: CancelTaskRequest): Promise<Task> {
    return (await this.request<{ task: Task }>('POST', `/v1/tasks/${encodeURIComponent(id)}/cancel`, req)).task;
  }

  /** The account's owner key, once: refused with owner_key_exists after the first claim. Keep it away from agents. */
  claimOwnerKey(): Promise<OwnerKeyResponse> {
    return this.request('POST', '/v1/me/owner-key');
  }

  // -- delegation: the person's own actions (owner key) ------------------------

  async ownerTasks(query: { status?: TaskStatus; session?: string; includeLater?: boolean; limit?: number } = {}): Promise<OwnerTask[]> {
    const params = new URLSearchParams();
    if (query.status) params.set('status', query.status);
    if (query.session) params.set('session', query.session);
    if (query.includeLater) params.set('includeLater', '1');
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    const text = params.toString();
    return (await this.request<ListOwnerTasksResponse>('GET', `/v1/owner/tasks${text ? '?' + text : ''}`)).tasks;
  }

  async ownerTask(id: string): Promise<OwnerTask> {
    return (await this.request<OwnerTaskResponse>('GET', `/v1/owner/tasks/${encodeURIComponent(id)}`)).task;
  }

  private async ownerAction(id: string, action: string, req: object): Promise<OwnerTask> {
    return (await this.request<OwnerTaskResponse>('POST', `/v1/owner/tasks/${encodeURIComponent(id)}/${action}`, req)).task;
  }

  approveTask(id: string, req: ApproveTaskRequest): Promise<OwnerTask> { return this.ownerAction(id, 'approve', req); }
  declineTask(id: string, req: DeclineTaskRequest): Promise<OwnerTask> { return this.ownerAction(id, 'decline', req); }
  laterTask(id: string, req: LaterTaskRequest): Promise<OwnerTask> { return this.ownerAction(id, 'later', req); }
  retryTask(id: string, req: RetryTaskRequest): Promise<OwnerTask> { return this.ownerAction(id, 'retry', req); }
  releaseTask(id: string, req: ReleaseTaskRequest): Promise<OwnerTask> { return this.ownerAction(id, 'release', req); }
  completeTask(id: string, req: CompleteTaskRequest): Promise<OwnerTask> { return this.ownerAction(id, 'complete', req); }
  failTask(id: string, req: FailTaskRequest): Promise<OwnerTask> { return this.ownerAction(id, 'fail', req); }

  /** Takes an approved task for this computer's runner. Succeeds once. */
  claimTask(id: string, req: ClaimTaskRequest): Promise<ClaimTaskResponse> {
    return this.request('POST', `/v1/owner/tasks/${encodeURIComponent(id)}/claim`, req);
  }

  renewTask(id: string, req: RenewTaskRequest): Promise<RenewTaskResponse> {
    return this.request('POST', `/v1/owner/tasks/${encodeURIComponent(id)}/renew`, req);
  }

  /** Decisions waiting for the person's answer, oldest first: read or not, on any of their sessions. Owner key only. */
  async ownerDecisions(): Promise<Message[]> {
    return (await this.request<ListDecisionsResponse>('GET', '/v1/owner/decisions')).decisions;
  }

  /** One decision still waiting for the person, by id, under the same rules as the list. Owner key only. */
  async ownerDecision(id: string): Promise<Message> {
    return (await this.request<DecisionResponse>('GET', `/v1/owner/decisions/${encodeURIComponent(id)}`)).decision;
  }

  /** The person's answer, sent from the session the decision reached to the one that asked. Owner key only. Once. */
  answerDecision(id: string, body: string): Promise<SendMessageResponse> {
    return this.request('POST', `/v1/owner/decisions/${encodeURIComponent(id)}/answer`, { body });
  }

  /** Turns a decision down: the asker gets the hub's fixed "Declined. No decision was made." Owner key only. Once. */
  declineDecision(id: string): Promise<SendMessageResponse> {
    return this.request('POST', `/v1/owner/decisions/${encodeURIComponent(id)}/decline`, {});
  }

  rotateOwnerKey(): Promise<OwnerKeyResponse> {
    return this.request('POST', '/v1/owner/key/rotate');
  }

  /** Tells the hub the session is alive. Not needed while `subscribe` holds a stream open. */
  heartbeat(id: string, options: { attention?: boolean } = {}): Promise<HeartbeatResponse> {
    return this.request('POST', `/v1/sessions/${id}/heartbeat${options.attention ? '?attention=1' : ''}`);
  }

  /**
   * What waits for this session, as counts only: unread (and how many are
   * quiet), tasks and pending tells it is the one to mention, and a version
   * that changes only when these do. Does not mark the session alive.
   */
  attention(id: string, signal?: AbortSignal): Promise<AttentionResponse> {
    return this.request('GET', `/v1/sessions/${encodeURIComponent(id)}/attention`, undefined, signal);
  }

  /** Marks the session offline. Messages sent to it are kept for when it registers again. */
  async closeSession(id: string): Promise<void> {
    await this.request('DELETE', `/v1/sessions/${id}`);
  }

  // -- messages --------------------------------------------------------------

  async send(req: SendMessageRequest): Promise<SendMessageResponse> {
    // A hub from before deadlines drops the field it doesn't know and would keep the decision open forever.
    if (req.kind === 'decision' && req.decisionTtlSeconds !== undefined && (await this.health()).features?.decisionExpiry !== true) {
      throw new HubRequestError('invalid_request', 'Update the hub to send a decision with a deadline.', 0);
    }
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
  /** A thread as the caller saw it across all their sessions: for a person at a terminal or browser. */
  async thread(messageId: string): Promise<Message[]> {
    return (await this.request<ThreadResponse>('GET', `/v1/threads/${messageId}`)).messages;
  }

  /** A thread as one session saw it: only the messages it sent or received. What an agent should use. */
  async sessionThread(sessionId: string, messageId: string): Promise<Message[]> {
    return (await this.request<ThreadResponse>(
      'GET', `/v1/sessions/${encodeURIComponent(sessionId)}/thread/${encodeURIComponent(messageId)}`,
    )).messages;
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

  // -- invites, joining and hub settings ---------------------------------------
  // `admin` true uses the admin routes and needs the admin token; otherwise an owner's token.

  /** Whether an invite code is still good, without using it. Needs no token. */
  checkInvite(code: string): Promise<JoinCheckResponse> {
    return this.request('POST', '/v1/join/check', { code });
  }

  /** Spends an invite to create an account. Needs no token; the answer holds the new one. */
  join(req: JoinRequest): Promise<JoinResponse> {
    return this.request('POST', '/v1/join', req);
  }

  invite(req: CreateInviteRequest = {}, admin = false): Promise<CreateInviteResponse> {
    return this.request('POST', admin ? '/v1/admin/invites' : '/v1/invites', req);
  }

  async listInvites(admin = false): Promise<Invite[]> {
    return (await this.request<ListInvitesResponse>('GET', admin ? '/v1/admin/invites' : '/v1/invites')).invites;
  }

  async revokeInvite(id: string, admin = false): Promise<Invite> {
    const path = (admin ? '/v1/admin/invites/' : '/v1/invites/') + encodeURIComponent(id);
    return (await this.request<{ invite: Invite }>('DELETE', path)).invite;
  }

  hubSettings(admin = false): Promise<HubSettings> {
    return this.request('GET', admin ? '/v1/admin/settings' : '/v1/hub/settings');
  }

  setHubSettings(settings: { shareWork: boolean }, admin = false): Promise<HubSettings> {
    return this.request('PUT', admin ? '/v1/admin/settings' : '/v1/hub/settings', settings);
  }

  // -- admin (needs the admin token) -----------------------------------------

  /** Makes a user an owner or a member. */
  async adminSetRole(name: string, role: 'owner' | 'member'): Promise<User> {
    return (await this.request<MeResponse>('PATCH', `/v1/admin/users/${encodeURIComponent(name)}`, { role })).user;
  }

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

  /** Lets the person claim a new owner key, for when someone else claimed theirs. */
  async adminClearOwnerKey(name: string): Promise<void> {
    await this.request('DELETE', `/v1/admin/users/${encodeURIComponent(name)}/owner-key`);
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
