/**
 * The hub's HTTP API. Routes, who may call them, and how a message finds its
 * recipients. docs/protocol.md describes the contract; src/protocol.ts holds
 * the shapes.
 */
import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import {
  AckRequestSchema,
  AutoCheckRequestSchema,
  CreateInviteRequestSchema,
  CreateUserRequestSchema,
  INVITE_DEFAULT_SECONDS,
  JoinCheckRequestSchema,
  JoinRequestSchema,
  UpdateHubSettingsRequestSchema,
  EVENT_MESSAGE,
  FindSessionsQuerySchema,
  EVENT_PING,
  LIMITS,
  LIST_WINDOW_MS,
  ONLINE_WINDOW_MS,
  PROTOCOL_VERSION,
  RegisterSessionRequestSchema,
  RoleSchema,
  SendMessageRequestSchema,
  SetPolicyRequestSchema,
  SetSessionPolicyRequestSchema,
  UpdateSessionRequestSchema,
  AssignPendingRequestSchema,
  HUB_SENDER,
  ROUTING_LIMITS,
  SetRoutingSettingsRequestSchema,
  TellRequestSchema,
  TASK_LIMITS,
  TaskStatusSchema,
  CreateTaskRequestSchema,
  CancelTaskRequestSchema,
  ApproveTaskRequestSchema,
  DeclineTaskRequestSchema,
  LaterTaskRequestSchema,
  RetryTaskRequestSchema,
  ReleaseTaskRequestSchema,
  ClaimTaskRequestSchema,
  RenewTaskRequestSchema,
  CompleteTaskRequestSchema,
  FailTaskRequestSchema,
  AnswerDecisionRequestSchema, DeclineDecisionRequestSchema, DECISION_DECLINE_TEXT, DECISION_TTL,
  hasHiddenText,
} from '../protocol.ts';
import type {
  AckResponse,
  Audience,
  AuditResponse,
  AutoCheckResponse,
  CreateInviteResponse,
  CreateUserResponse,
  ErrorCode,
  HubSettings,
  JoinCheckResponse,
  JoinResponse,
  ListInvitesResponse,
  ErrorResponse,
  FindSessionsResponse,
  HealthResponse,
  HeartbeatResponse,
  InboxMessage,
  InboxResponse,
  ListSessionsResponse,
  ListUsersResponse,
  MeResponse,
  Message,
  MessageKind,
  PolicyResponse,
  SessionPolicyResponse,
  SendMessageResponse,
  Session,
  SessionResponse,
  ThreadResponse,
  User,
  ListPendingResponse,
  ListTellsResponse,
  PendingItem,
  RoutingSettings,
  Tell,
  TellKind,
  TellResponse,
  Task,
  OwnerTask,
  TaskResult,
  CreateTaskResponse,
  ListTasksResponse,
  OwnerTaskResponse,
  ListOwnerTasksResponse,
  ClaimTaskResponse,
  RenewTaskResponse,
  OwnerKeyResponse,
  FailTaskRequest,
  AttentionResponse,
  ListDecisionsResponse, DecisionResponse, DecisionStatus
} from '../protocol.ts';
import { Bus } from './bus.ts';
import { dashboardAssets } from './dashboard.ts';
import { findSessions } from './find.ts';
import { overlapNotices } from './overlap.ts';
import { chooseRoute, resolvePerson } from './route.ts';
import type { RouteInput } from './route.ts';
import type { NewTell, SessionRow, Store, TaskRow, TellRow } from './store.ts';
import { randomId, tokensEqual } from './store.ts';

export interface AppOptions {
  store: Store;
  /** Whoever holds this token can add and remove users and read the audit log. */
  adminToken: string;
  version?: string;
  now?: () => Date;
  /** Seconds between keep-alive events on an event stream. */
  pingSeconds?: number;
  /** Most messages one session may send per minute. Default LIMITS.sendsPerMinute. */
  sendsPerMinute?: number;
  /**
   * Accept and show sessions' work context: the paths their branches change
   * and their commit subjects. Off by default; when off, the hub drops what
   * sessions send and forgets what it had.
   */
  shareWork?: boolean;
  /**
   * Where other people can reach this hub, best first, for invite links.
   * Default: the address the request came in on.
   */
  publicUrls?: () => string[];
  /** The hub listens beyond this machine. */
  network?: boolean;
}

/** Most join attempts one address may make per minute. Codes are unguessable; this only stops a flood. */
const JOINS_PER_MINUTE = 20;

/** Largest request body the hub reads: a full message with room for its envelope. */
const MAX_BODY_BYTES = 256 * 1024;

const STATUS: Record<ErrorCode, 400 | 401 | 403 | 404 | 409 | 429 | 500> = {
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  invalid_request: 400,
  no_recipients: 404,
  conflict: 409,
  rate_limited: 429,
  internal: 500,
  owner_required: 403,
  use_task: 400,
  owner_key_exists: 409,
};

const isLoopbackUrl = (url: string): boolean => /^https?:\/\/(127\.\d+\.\d+\.\d+|localhost|\[::1\])(:\d+)?\/?$/i.test(url);

export class HubError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** owner: the request came with the account's owner key, not its token. */
type Env = { Variables: { user: User; token: string; owner?: boolean } };

export function createApp(options: AppOptions): { app: Hono<Env>; bus: Bus; stop: () => void } {
  const { store, adminToken } = options;
  // The start option wins and is remembered; without one, the hub keeps its last setting.
  if (options.shareWork !== undefined) store.setSetting('shareWork', String(options.shareWork));
  let shareWork = store.getSetting('shareWork') === 'true';
  if (!shareWork) store.clearWork();
  const setShareWork = (on: boolean): void => {
    store.setSetting('shareWork', String(on));
    shareWork = on;
    if (!on) store.clearWork();
  };
  const network = options.network === true;
  const now = options.now ?? (() => new Date());
  const version = options.version ?? '0.0.0';
  const pingMs = (options.pingSeconds ?? 25) * 1000;
  const bus = new Bus();
  let stopping = false;
  const app = new Hono<Env>();
  const sendsPerMinute = options.sendsPerMinute ?? LIMITS.sendsPerMinute;
  /** When each session sent its recent messages, for the rate limit. */
  const recentSends = new Map<string, number[]>();

  const checkSendRate = (sessionId: string): void => {
    const at = now().getTime();
    const times = (recentSends.get(sessionId) ?? []).filter((t) => at - t < 60_000);
    if (times.length >= sendsPerMinute) {
      recentSends.set(sessionId, times);
      throw new HubError(
        'rate_limited',
        `this session sent ${sendsPerMinute} messages in the last minute. Stop and check with your user before sending more.`,
      );
    }
    times.push(at);
    recentSends.set(sessionId, times);
  };

  /** Marks a session alive; set up with routing below. */
  let touch: (id: string) => void = (id) => store.touchSession(id);

  /**
   * After a session that was offline is heard from again: what it reported
   * working on before may no longer hold, and its reporter may have stopped
   * sharing. Forget it until the session reports again.
   */
  const forgetStaleWork = (id: string, wasOffline: boolean): void => {
    if (wasOffline) store.clearSessionWork(id);
  };

  /**
   * Marks a session alive. If it was offline, its old work is forgotten first;
   * then, if anything routing looks at changed, waiting tells are retried. An
   * online heartbeat that changes nothing costs one fingerprint comparison.
   */
  let revive: (row: SessionRow, fingerprint: string, wasOffline: boolean) => void = (row) => store.touchSession(row.id);

  const statusOf = (row: SessionRow): Session['status'] => {
    if (row.closedAt) return 'offline';
    if (bus.streaming(row.id)) return 'online';
    return now().getTime() - Date.parse(row.lastSeenAt) < ONLINE_WINDOW_MS ? 'online' : 'offline';
  };

  const toSession = (row: SessionRow): Session => ({
    id: row.id,
    name: row.name,
    user: row.user,
    agent: row.agent,
    repo: row.repo,
    branch: row.branch,
    dir: row.dir,
    host: row.host,
    summary: row.summary,
    work: shareWork ? row.work : null,
    status: statusOf(row),
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
  });

  /** Online sessions first, then by when they were last seen. Without `all`, ones offline for over a day are left out. */
  const listSessions = (all: boolean, user: string | undefined): Session[] => {
    const cutoff = now().getTime() - LIST_WINDOW_MS;
    return store
      .listSessions({ user })
      .filter((row) => store.getUser(row.user) !== null)
      .map(toSession)
      .filter((s) => all || s.status === 'online' || Date.parse(s.lastSeenAt) >= cutoff)
      .sort((a, b) => (a.status === b.status ? b.lastSeenAt.localeCompare(a.lastSeenAt) : a.status === 'online' ? -1 : 1));
  };

  const bearer = (c: Context): string | null => {
    const header = c.req.header('authorization') ?? '';
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    return match ? match[1]! : null;
  };

  /** The session with this id, if it belongs to the caller. */
  const ownSession = (c: Context<Env>): SessionRow => {
    const row = store.getSession(c.req.param('id') ?? '');
    if (!row) throw new HubError('not_found', 'no such session');
    if (row.user !== c.get('user').name) throw new HubError('forbidden', "that session belongs to another user");
    return row;
  };

  async function body<S extends z.ZodType>(c: Context, schema: S, max = MAX_BODY_BYTES): Promise<z.infer<S>> {
    if (Number(c.req.header('content-length') ?? 0) > max) throw new HubError('invalid_request', 'the request body is too large');
    let text: string;
    try {
      text = await c.req.text();
    } catch {
      throw new HubError('invalid_request', 'the request body could not be read');
    }
    if (Buffer.byteLength(text) > max) throw new HubError('invalid_request', 'the request body is too large');
    // Reading a body takes time; a token revoked meanwhile must not get its request through.
    const user = (c as Context<Env>).get('user') as User | undefined;
    if (user && !stillValid(c as Context<Env>)) throw new HubError('unauthorized', 'unknown or revoked token');
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new HubError('invalid_request', 'the request body must be JSON');
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
      throw new HubError('invalid_request', `${where}${issue?.message ?? 'invalid request'}`);
    }
    return parsed.data;
  }

  const numberParam = (
    c: Context,
    name: string,
    fallback: number,
    min: number,
    max: number,
    kind: 'whole' | 'any' = 'whole',
  ): number => {
    const raw = c.req.query(name);
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < min || (kind === 'whole' && !Number.isInteger(value))) {
      throw new HubError('invalid_request', `${name} must be a ${kind === 'whole' ? 'whole ' : ''}number of at least ${min}`);
    }
    return Math.min(value, max);
  };

  /**
   * Whether the token a request arrived with still belongs to the user. A
   * stream or a long poll outlives the check made when it started, and the
   * token can be replaced or the user removed meanwhile, also by the `comms
   * hub user` commands, which change the database from another process.
   */
  const stillValid = (c: Context<Env>): boolean =>
    (c.get('owner') ? store.userByOwnerKey(c.get('token')) : store.userByToken(c.get('token')))?.name === c.get('user').name;

  app.onError((err, c) => {
    if (err instanceof HubError) {
      return c.json<ErrorResponse>({ error: { code: err.code, message: err.message } }, STATUS[err.code]);
    }
    console.error(err);
    return c.json<ErrorResponse>({ error: { code: 'internal', message: 'the hub hit an unexpected error' } }, 500);
  });

  app.notFound((c) => c.json<ErrorResponse>({ error: { code: 'not_found', message: 'no such route' } }, 404));

  // -- open routes -----------------------------------------------------------

  const PAGE_HEADERS = {
    'content-security-policy':
      "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
  };
  for (const asset of dashboardAssets) {
    app.get(asset.path, (c) => c.body(asset.body, 200, { ...PAGE_HEADERS, 'content-type': asset.type }));
  }

  app.get('/v1/health', (c) =>
    c.json<HealthResponse>({ ok: true, name: 'comms-hub', version, protocol: PROTOCOL_VERSION, features: { shareWork, decisionExpiry: true } }),
  );

  // -- invites and joining -----------------------------------------------------

  /** Who issued an invite with the admin token. Not a valid handle, so no user can hold it. */
  const ADMIN = '!admin';

  const hubUrls = (c: Context): string[] => {
    const urls = options.publicUrls?.() ?? [];
    return urls.length ? urls : [new URL(c.req.url).origin];
  };

  const hubSettings = (c: Context): HubSettings => ({
    workspace: store.getSetting('workspace'), shareWork, network, urls: hubUrls(c),
  });

  const updateSettings = async (c: Context): Promise<HubSettings> => {
    const req = await body(c, UpdateHubSettingsRequestSchema);
    setShareWork(req.shareWork);
    return hubSettings(c);
  };

  const issueInvite = async (c: Context, issuer: string): Promise<CreateInviteResponse> => {
    const req = await body(c, CreateInviteRequestSchema);
    if (req.name && store.nameTaken(req.name)) {
      throw new HubError('conflict', `the name "${req.name}" is in use or was used before. Names are not given out twice.`);
    }
    const { invite, code } = store.createInvite(issuer, {
      name: req.name ?? null, expiresInSeconds: req.expiresInSeconds ?? INVITE_DEFAULT_SECONDS,
    });
    // The code goes in the fragment: browsers never send it to the hub or put it in a Referer.
    const links = hubUrls(c).map((url) => `${url.replace(/\/+$/, '')}/#join=${code}`);
    return { invite, code, link: links[0]!, links, localOnly: !network && !options.publicUrls?.().some((u) => !isLoopbackUrl(u)) };
  };

  /** The issuer, an owner or the admin may revoke a pending invite. */
  const revokeInvite = (id: string, caller: string, privileged: boolean) => {
    const invite = store.getInvite(id);
    if (!invite || (!privileged && invite.createdBy !== caller)) throw new HubError('not_found', 'no such invite');
    if (!store.revokeInvite(id)) throw new HubError('conflict', `that invite is already ${invite.status}`);
    return new Response(JSON.stringify({ invite: store.getInvite(id) }), { headers: { 'content-type': 'application/json' } });
  };

  const recentJoins = new Map<string, number[]>();
  const checkJoinRate = (c: Context): void => {
    const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
    const from = incoming?.socket?.remoteAddress ?? 'unknown';
    const at = now().getTime();
    const times = (recentJoins.get(from) ?? []).filter((t) => at - t < 60_000);
    if (times.length >= JOINS_PER_MINUTE) throw new HubError('rate_limited', 'too many join attempts. Wait a minute and retry.');
    times.push(at);
    recentJoins.set(from, times);
    if (recentJoins.size > 10_000) recentJoins.clear();
  };

  app.post('/v1/join/check', async (c) => {
    checkJoinRate(c);
    const { code } = await body(c, JoinCheckRequestSchema);
    const invite = store.pendingInvite(code);
    return c.json<JoinCheckResponse>({
      valid: invite !== null,
      workspace: invite ? store.getSetting('workspace') : null,
      invitedBy: invite ? (invite.createdBy === ADMIN ? null : invite.createdBy) : null,
      name: invite?.name ?? null,
      expiresAt: invite?.expiresAt ?? null,
    });
  });

  app.post('/v1/join', async (c) => {
    checkJoinRate(c);
    const req = await body(c, JoinRequestSchema);
    const pinned = store.pendingInvite(req.code)?.name ?? null;
    const name = req.name ?? pinned;
    if (!name) throw new HubError('invalid_request', 'name: choose a user name');
    const result = store.redeemInvite(req.code, name, req.displayName ?? null);
    if (!result.ok) {
      if (result.reason === 'invalid') throw new HubError('not_found', 'this invite is invalid, expired, revoked or already used. Ask for a new one.');
      if (result.reason === 'name_mismatch') throw new HubError('invalid_request', `this invite is for "${pinned}"`);
      throw new HubError('conflict', `the name "${name}" is in use or was used before. Choose another.`);
    }
    return c.json<JoinResponse>({ user: result.user, token: result.token, workspace: store.getSetting('workspace') }, 201);
  });

  // -- admin -----------------------------------------------------------------

  app.use('/v1/admin/*', async (c, next) => {
    const token = bearer(c);
    if (!token) throw new HubError('unauthorized', 'send the admin token as a Bearer token');
    if (!tokensEqual(token, adminToken)) throw new HubError('forbidden', 'this route needs the admin token');
    await next();
  });

  app.post('/v1/admin/users', async (c) => {
    const req = await body(c, CreateUserRequestSchema);
    const created = store.createUser(req.name, req.displayName ?? null);
    if (!created) {
      throw new HubError('conflict', `the name "${req.name}" is in use or was used before. Names are not given out twice.`);
    }
    return c.json<CreateUserResponse>(created, 201);
  });

  app.get('/v1/admin/users', (c) => c.json<ListUsersResponse>({ users: store.listUsers() }));

  app.post('/v1/admin/users/:name/token', (c) => {
    const name = c.req.param('name');
    const token = store.rotateToken(name);
    const user = store.getUser(name);
    if (!token || !user) throw new HubError('not_found', 'no such user');
    // Whoever held the old token loses what they have open, not only their next request.
    for (const s of store.listSessions({ user: name })) bus.disconnect(s.id);
    return c.json<CreateUserResponse>({ user, token });
  });

  app.delete('/v1/admin/users/:name', (c) => {
    const name = c.req.param('name');
    const sessions = store.listSessions({ user: name });
    if (!store.revokeUser(name)) throw new HubError('not_found', 'no such user');
    for (const s of sessions) bus.disconnect(s.id);
    return c.json({ ok: true });
  });

  // For a lost or leaked owner key: the person claims a new one from their own computer.
  app.delete('/v1/admin/users/:name/owner-key', (c) => {
    if (!store.getUser(c.req.param('name'))) throw new HubError('not_found', 'no such user');
    store.clearOwnerKey(c.req.param('name'));
    return c.json({ ok: true });
  });

  app.patch('/v1/admin/users/:name', async (c) => {
    const { role } = await body(c, z.object({ role: RoleSchema }));
    const name = c.req.param('name');
    if (!store.setRole(name, role)) throw new HubError('not_found', 'no such user');
    return c.json<MeResponse>({ user: store.getUser(name)! });
  });

  app.post('/v1/admin/invites', async (c) => c.json<CreateInviteResponse>(await issueInvite(c, ADMIN), 201));
  app.get('/v1/admin/invites', (c) => c.json<ListInvitesResponse>({ invites: store.listInvites() }));
  app.delete('/v1/admin/invites/:id', (c) => revokeInvite(c.req.param('id'), ADMIN, true));
  app.get('/v1/admin/settings', (c) => c.json<HubSettings>(hubSettings(c)));
  app.put('/v1/admin/settings', async (c) => c.json<HubSettings>(await updateSettings(c)));

  app.get('/v1/admin/sessions', (c) =>
    c.json<ListSessionsResponse>({ sessions: listSessions(true, undefined) }),
  );

  app.get('/v1/admin/threads/:id', (c) => {
    const message = store.getMessage(c.req.param('id'));
    if (!message) throw new HubError('not_found', 'no such thread');
    return c.json<ThreadResponse>({ messages: store.auditThread(message.thread) });
  });

  app.get('/v1/admin/messages', (c) => {
    const after = numberParam(c, 'after', 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = numberParam(c, 'limit', 100, 1, 500);
    const messages = (c.req.query('recent') ? store.recentMessages(limit) : store.allMessages({ after, limit })).map(
      (m) => ({ ...m, recipients: store.recipientsOf(m.seq) }),
    );
    return c.json<AuditResponse>({ messages, cursor: messages.at(-1)?.seq ?? after });
  });

  // -- everything below needs a user token -----------------------------------

  app.use('/v1/*', async (c, next) => {
    // Owner routes take the owner key instead; their own check is below.
    if (c.req.path.startsWith('/v1/owner/')) return next();
    const token = bearer(c);
    if (!token) throw new HubError('unauthorized', 'send your comms token as a Bearer token');
    const user = store.userByToken(token);
    if (!user) throw new HubError('unauthorized', 'unknown or revoked token');
    c.set('user', user);
    c.set('token', token);
    await next();
  });

  // The background monitor only needs a count. Never load pending message bodies here.
  app.get('/v1/me', (c) => {
    const user = c.get('user');
    if (c.req.query('pending') !== '1') return c.json<MeResponse>({ user });
    store.expireTasks();
    return c.json<MeResponse>({ user, pending: store.countQueued(user.name), tasks: store.countTasksAwaiting(user.name) });
  });

  app.get('/v1/me/policy', (c) => {
    const user = c.get('user').name;
    return c.json<PolicyResponse>({ policy: store.getPolicy(user), overrides: store.userSessionOverrides(user) });
  });

  app.put('/v1/me/policy', async (c) => {
    const { policy, expected } = await body(c, SetPolicyRequestSchema);
    const user = c.get('user').name;
    const saved = expected === undefined ? store.setPolicy(user, policy) : store.setPolicyIf(user, policy, expected);
    if (!saved) throw new HubError('conflict', STALE);
    reconsiderQuietly(user);
    return c.json<PolicyResponse>({ policy: saved, overrides: store.userSessionOverrides(user) });
  });

  const sessionPolicy = (row: SessionRow): SessionPolicyResponse => ({
    policy: store.sessionPolicy(row), defaults: store.getPolicy(row.user), overrides: store.getSessionOverrides(row.id),
  });

  // A session's own settings: private to its owner, like the account policy.
  app.get('/v1/sessions/:id/policy', (c) => c.json<SessionPolicyResponse>(sessionPolicy(ownSession(c))));

  app.put('/v1/sessions/:id/policy', async (c) => {
    const row = ownSession(c);
    const { overrides, expected, expectedDefaults } = await body(c, SetSessionPolicyRequestSchema);
    const saved = store.setSessionOverridesIf(row, overrides, expected, expectedDefaults);
    if (!saved) throw new HubError('conflict', STALE);
    reconsiderQuietly(row.user);
    return c.json<SessionPolicyResponse>(sessionPolicy(row));
  });

  // -- sessions --------------------------------------------------------------

  const requireOwner = (c: Context<Env>): void => {
    if (c.get('user').role !== 'owner') throw new HubError('forbidden', 'only an owner of this hub can do that');
  };

  app.post('/v1/invites', async (c) => {
    requireOwner(c);
    return c.json<CreateInviteResponse>(await issueInvite(c, c.get('user').name), 201);
  });

  app.get('/v1/invites', (c) => {
    const user = c.get('user');
    return c.json<ListInvitesResponse>({ invites: store.listInvites(user.role === 'owner' ? undefined : user.name) });
  });

  app.delete('/v1/invites/:id', (c) => {
    const user = c.get('user');
    return revokeInvite(c.req.param('id'), user.name, user.role === 'owner');
  });

  app.get('/v1/hub/settings', (c) => {
    requireOwner(c);
    return c.json<HubSettings>(hubSettings(c));
  });

  app.put('/v1/hub/settings', async (c) => {
    requireOwner(c);
    return c.json<HubSettings>(await updateSettings(c));
  });

  app.post('/v1/sessions', async (c) => {
    const req = await body(c, RegisterSessionRequestSchema);
    const user = c.get('user').name;
    const earlier = store.listSessions({ user }).find((s) => s.key === req.key) ?? null;
    const before = earlier && !earlier.closedAt ? routingFingerprint(earlier) : '';
    const row = store.registerSession(user, req);
    // Coming back after a gap: what it was working on then may no longer hold, and its reporter
    // may have stopped sharing. Forget it until the session reports again, before routing looks.
    if (earlier) forgetStaleWork(row.id, earlier.closedAt !== null || statusOf(earlier) === 'offline');
    afterSessionChange(before, row.id);
    return c.json<SessionResponse>({ session: toSession(store.getSession(row.id) ?? row) });
  });

  app.get('/v1/sessions', (c) => {
    const all = ['1', 'true'].includes(c.req.query('all') ?? '');
    return c.json<ListSessionsResponse>({ sessions: listSessions(all, c.req.query('user') || undefined) });
  });

  // Before /v1/sessions/:id, which would otherwise take "find" for a session name.
  app.get('/v1/sessions/find', (c) => {
    const parsed = FindSessionsQuerySchema.safeParse({
      file: c.req.query('file') || undefined,
      q: c.req.query('q') || undefined,
      repo: c.req.query('repo') || undefined,
      exclude: c.req.query('exclude') || undefined,
    });
    if (!parsed.success) throw new HubError('invalid_request', parsed.error.issues.map((i) => i.message).join('; '));
    const query = parsed.data;
    if (!query.file && !query.q && !query.repo) throw new HubError('invalid_request', 'give file, q or repo');
    return c.json<FindSessionsResponse>({ matches: findSessions(listSessions(false, undefined), query) });
  });

  app.get('/v1/sessions/:id', (c) => {
    const param = c.req.param('id');
    const row = store.getSession(param) ?? store.getSessionByName(decodeURIComponent(param));
    // Removed people, and the hub's own sender, are not looked up like everyone else.
    if (!row || !store.getUser(row.user)) throw new HubError('not_found', 'no such session');
    return c.json<SessionResponse>({ session: toSession(row) });
  });

  app.patch('/v1/sessions/:id', async (c) => {
    const own = ownSession(c);
    const { work, ...rest } = await body(c, UpdateSessionRequestSchema);
    const before = toSession(own);
    const fingerprint = routingFingerprint(own);
    const wasOffline = statusOf(own) === 'offline';
    let row = store.updateSession(own.id, shareWork ? { ...rest, work } : rest)!;
    // Back from offline without a fresh report: the old one is not trusted.
    if (!(shareWork && work !== undefined)) {
      forgetStaleWork(own.id, wasOffline);
      row = store.getSession(own.id)!;
    }
    const after = toSession(row);
    if (shareWork && work !== undefined) noticeOverlaps(before, after);
    afterSessionChange(fingerprint, own.id);
    return c.json<SessionResponse>({ session: after });
  });

  app.post('/v1/sessions/:id/heartbeat', (c) => {
    const own = ownSession(c);
    revive(own, routingFingerprint(own), statusOf(own) === 'offline');
    const fresh = store.getSession(own.id)!;
    return c.json<HeartbeatResponse>({
      session: toSession(fresh),
      unread: store.unreadCount(own.id),
      ...(c.req.query('attention') === '1' && { attention: attentionFor(fresh) }),
    });
  });

  app.delete('/v1/sessions/:id', (c) => {
    const own = ownSession(c);
    store.closeSession(own.id);
    bus.disconnect(own.id);
    return c.json({ ok: true });
  });

  // -- messages --------------------------------------------------------------

  // -- policy ----------------------------------------------------------------

  const inAudience = (audience: Audience, user: string) => audience === '*' || audience.includes(user);

  /** For saves made against a copy that is no longer current. */
  const STALE = 'this setting changed since you loaded it. Reload it, then save again.';

  /**
   * Whether `recipient`'s user lets `sender` reach it with this message. A
   * person's own sessions always reach each other, and a reply to something
   * the recipient's user sent always gets through.
   */
  const mayReceive = (recipient: SessionRow, sender: SessionRow, kind: MessageKind, replyTo: Message | null): boolean => {
    if (recipient.user === sender.user) return true;
    // Only an actual reply, going back to the very session that sent the original.
    if (replyTo && kind === 'reply' && replyTo.from.id === recipient.id) return true;
    const policy = store.sessionPolicy(recipient);
    if (!inAudience(policy.receiveFrom, sender.user)) return false;
    return kind !== 'request' || inAudience(policy.receiveRequestsFrom, sender.user);
  };

  /**
   * Whether a read-only copy of `recipient` may answer a question from
   * `asker` without its user. Direct questions only. '*' never covers the
   * person's own sessions; they must list their own handle.
   */
  const autoAnswerable = (recipient: SessionRow, asker: string, kind: MessageKind, direct: boolean): boolean => {
    if (kind !== 'question' || !direct) return false;
    const policy = store.sessionPolicy(recipient);
    const { enabled, from } = policy.autoAnswer;
    if (!enabled) return false;
    if (asker === recipient.user) return Array.isArray(from) && from.includes(asker);
    // Someone no longer allowed to message the person gets no answers on their behalf either.
    return inAudience(from, asker) && inAudience(policy.receiveFrom, asker);
  };

  /**
   * Whether a quiet question may be marked for a background answer by
   * `recipient`: every check a direct question gets, the person's explicit
   * `autoAnswer.routed`, and an asker who is still there.
   */
  const backgroundAnswerable = (recipient: SessionRow, sender: SessionRow, kind: MessageKind): boolean =>
    kind === 'question' && store.getUser(sender.user) !== null && accountTakesFrom(recipient.user, sender.user)
    && autoAnswerable(recipient, sender.user, kind, true) && store.sessionPolicy(recipient).autoAnswer.routed === true;

  /** The account itself still takes messages from `asker`: a session's own setting never widens it. */
  const accountTakesFrom = (user: string, asker: string): boolean =>
    user === asker || inAudience(store.getPolicy(user).receiveFrom, asker);

  /** A passive message addressed to exactly one session: never `*` or `@person`. */
  const quietDirect = (message: Message): boolean =>
    message.to !== '*' && !message.to.startsWith('@') && store.recipientsOf(message.seq).length === 1;

  /** Why `session` may not answer `question` automatically now, or null if it may. Checked again at send time. */
  const autoReplyProblem = (session: SessionRow, question: Message): { code: NonNullable<AutoCheckResponse['code']>; reason: string } | null => {
    if (!store.autoAnswerFor(session.id, question.seq)) return { code: 'not_marked', reason: 'this question was not marked for an automatic answer' };
    if (!store.getUser(question.from.user)) return { code: 'asker_gone', reason: 'the person who asked no longer has access' };
    if (!autoAnswerable(session, question.from.user, question.kind, true)) {
      return { code: 'not_allowed', reason: 'automatic answers are no longer allowed for this question' };
    }
    // Quiet mail (routed, or a reply in a routed conversation) only with the person's
    // explicit routed setting, still on now, and only as delivered to this one session.
    if (question.routed || question.passive) {
      if (store.sessionPolicy(session).autoAnswer.routed !== true || !accountTakesFrom(session.user, question.from.user)) {
        return { code: 'not_allowed', reason: 'background answers to routed questions are turned off' };
      }
      if (question.passive && !quietDirect(question)) {
        return { code: 'not_allowed', reason: 'only a question to this one session is answered in the background' };
      }
    }
    if (store.hasReplied(session.id, question.id, question.from.id)) return { code: 'answered', reason: 'this session already answered the question' };
    if (store.isRead(session.id, question.seq)) return { code: 'read', reason: 'the session has already seen the question' };
    return null;
  };

  /**
   * Tells two online sessions, once, that they have both started changing the
   * same uncommitted files in one repository. A note from the hub: it waits
   * for a natural moment and never wakes anyone.
   */
  const noticeOverlaps = (before: Session, after: Session): void => {
    const others = listSessions(false, undefined).filter((s) => s.id !== after.id && s.status === 'online' && s.work);
    const notices = overlapNotices(before, after, others);
    if (!notices.length) return;
    const sender = store.hubSender();
    if (!sender) return;
    for (const notice of notices) {
      if (store.messageByIdempotencyKey(sender.id, notice.key)) continue;
      const to = store.getSession(notice.to);
      const about = store.getSession(notice.about);
      if (!to || !about) continue;
      // A notice names someone; only send it to a person who accepts messages from them.
      if (to.user !== about.user && !inAudience(store.sessionPolicy(to).receiveFrom, about.user)) continue;
      const shown = notice.files.slice(0, 5).join(', ') + (notice.files.length > 5 ? ` and ${notice.files.length - 5} more` : '');
      const message = store.addMessage({
        from: sender,
        to: to.name,
        kind: 'note',
        body: [
          `${about.name} (${about.agent} session of ${about.user}) is also changing ${shown} in ${after.repo}, and neither of you has committed it yet.`,
          `If your changes could collide, check with ${about.name} before you go further.`,
        ].join(' '),
        replyTo: null,
        recipients: [to],
        idempotencyKey: notice.key,
        auto: true,
      });
      bus.publish(to.id, { ...message, readAt: null, autoAnswer: false });
    }
  };

  /** Who a message goes to. See AddressSchema in protocol.ts for the forms. */
  const resolve = (to: string, sender: SessionRow): SessionRow[] => {
    if (to === '*') {
      return store.listSessions().filter((s) => s.id !== sender.id && statusOf(s) === 'online');
    }
    if (to.startsWith('@')) {
      const name = to.slice(1);
      if (!store.getUser(name)) throw new HubError('not_found', `no user "${name}"`);
      return store.listSessions({ user: name }).filter((s) => s.id !== sender.id && statusOf(s) === 'online');
    }
    const row = store.getSession(to) ?? store.getSessionByName(to);
    if (!row || !store.getUser(row.user)) {
      throw new HubError('not_found', `no session "${to}". List sessions to see who is there.`);
    }
    if (row.id === sender.id) throw new HubError('invalid_request', 'a session cannot message itself');
    return [row];
  };

  app.post('/v1/messages', async (c) => {
    const req = await body(c, SendMessageRequestSchema);
    const sender = store.getSession(req.from);
    if (!sender) throw new HubError('not_found', 'no such sending session');
    if (sender.user !== c.get('user').name) throw new HubError('forbidden', 'you can only send from your own sessions');
    if (sender.closedAt) throw new HubError('conflict', 'the sending session is closed; register it again first');

    const recipientInfo = (r: SessionRow) => ({ id: r.id, name: r.name, user: r.user, status: statusOf(r) });
    // Reserved keys are refused before any lookup, so a known one cannot fetch what it names.
    if (!req.auto && req.idempotencyKey?.startsWith('auto:')) {
      throw new HubError('invalid_request', 'idempotency keys starting with "auto:" are reserved for automatic answers');
    }
    if (req.idempotencyKey?.startsWith('tell:')) {
      throw new HubError('invalid_request', 'idempotency keys starting with "tell:" are reserved for tells');
    }
    if (req.idempotencyKey?.startsWith('task:')) {
      throw new HubError('invalid_request', 'idempotency keys starting with "task:" are reserved for task notices');
    }
    if (req.idempotencyKey?.startsWith('decision:')) {
      throw new HubError('invalid_request', 'idempotency keys starting with "decision:" are reserved for answers to decisions');
    }
    let replyTo: Message | null = null;
    if (req.replyTo) {
      replyTo = store.getMessage(req.replyTo);
      // Same answer for "does not exist" and "not yours to see", so ids cannot be probed.
      // An agent session replies only to what it sent or received itself; a person at a
      // terminal or browser may answer mail that reached any of their sessions.
      const visible = replyTo && (sender.agent === 'human' ? store.userCanSee(sender.user, replyTo.id) : store.sessionCanSee(sender.id, replyTo.id));
      if (!replyTo || !visible) {
        throw new HubError('not_found', 'no such message to reply to');
      }
    }
    // A decision is the person's to answer, with their owner key: nothing sent here may reply to it directly.
    // Replies to the person's answer are ordinary passive replies, under the usual receive checks.
    if (replyTo?.kind === 'decision') {
      throw new HubError('forbidden', 'only the person can answer a decision, with comms decide or in the comms app');
    }
    const kind = req.kind ?? (replyTo ? 'reply' : 'note');
    if (req.decisionTtlSeconds !== undefined && kind !== 'decision') {
      throw new HubError('invalid_request', 'decisionTtlSeconds is for decisions only');
    }
    const ttl = kind === 'decision' ? req.decisionTtlSeconds ?? DECISION_TTL.default : null;
    // A retry returns what was sent the first time; this comes after the decision check,
    // so a reused key cannot make a reply to a decision look like it went through.
    if (req.idempotencyKey) {
      const earlier = store.messageByIdempotencyKey(sender.id, req.idempotencyKey);
      if (earlier) {
        // Where a decision is involved, only the very same one is a retry: never another message under its key.
        if ((kind === 'decision' || earlier.kind === 'decision')
          && (earlier.kind !== kind || earlier.body !== req.body || earlier.to !== req.to || earlier.replyTo !== (req.replyTo ?? null)
            || (ttl !== null && (store.decisionTtl(earlier.id) ?? DECISION_TTL.default) !== ttl))) {
          throw new HubError('conflict', 'that idempotencyKey was already used for a different message');
        }
        const recipients = store
          .recipientsOf(earlier.seq)
          .map((id) => store.getSession(id))
          .filter((r): r is SessionRow => r !== null);
        return c.json<SendMessageResponse>({ message: earlier, recipients: recipients.map(recipientInfo) });
      }
    }
    if (kind === 'decision') checkDecision(req.body, req.to, replyTo);
    if (req.auto) {
      // An automatic answer goes once, as a reply, to the session that asked, while policy still allows it.
      if (!replyTo || kind !== 'reply') throw new HubError('invalid_request', 'an automatic message must be a reply');
      if (req.idempotencyKey !== 'auto:' + replyTo.id) throw new HubError('invalid_request', 'an automatic reply needs idempotencyKey "auto:<question id>"');
      if (req.to !== undefined && req.to !== replyTo.from.id && req.to !== replyTo.from.name) {
        throw new HubError('forbidden', 'an automatic reply goes only to the session that asked');
      }
      const problem = autoReplyProblem(sender, replyTo);
      // A retry of the same automatic reply returns it through the idempotency check above, before this.
      if (problem) throw new HubError('forbidden', problem.reason);
    }
    const to = req.auto ? replyTo!.from.id : (req.to ?? replyTo!.from.id);
    const direct = to !== '*' && !to.startsWith('@');
    const resolved = resolve(to, sender);
    // Asking another person's agent to act goes through them first, as a task. Broadcasts reach other people too.
    // `@person` counts even when none of their sessions is online, so the answer doesn't depend on who is.
    const toPerson = to.startsWith('@') && to.slice(1) !== sender.user;
    if (kind === 'request' && (to === '*' || toPerson || resolved.some((r) => r.user !== sender.user))) throw useTask();
    if (kind === 'decision' && resolved.some((r) => r.id === sender.id)) {
      throw new HubError('invalid_request', 'a decision goes to another session, not the one asking');
    }
    // A decision passes the same checks its answer will: the account, then the session.
    const recipients = resolved.filter((r) => mayReceive(r, sender, kind, replyTo)
      && (kind !== 'decision' || accountTakesFrom(r.user, sender.user)));
    if (direct && resolved.length && !recipients.length) {
      throw new HubError('forbidden', `${resolved[0]!.user} does not accept ${kind === 'request' ? 'requests' : 'messages'} from ${sender.user}`);
    }
    if (recipients.length === 0) {
      throw new HubError(
        'no_recipients',
        to === '*' ? 'no other session is online' : `${to} has no online session. Address one session by name to leave it a message.`,
      );
    }

    checkSendRate(sender.id);
    touch(sender.id);
    // A reply in a routed conversation is quiet: answered automatically only in the
    // background, under the person's routed setting, and only when sent to one session.
    // Only for those who were part of it: a reply cannot carry the quiet to a session that never saw the conversation.
    const quiet = replyTo !== null && (replyTo.routed === true || replyTo.passive === true)
      && recipients.every((r) => store.sessionCanSee(r.id, replyTo!.id));
    const autoAnswer = new Set(req.auto ? [] : quiet
      ? (direct && recipients.length === 1 ? recipients.filter((r) => backgroundAnswerable(r, sender, kind)).map((r) => r.id) : [])
      : recipients.filter((r) => autoAnswerable(r, sender.user, kind, direct)).map((r) => r.id));
    const message = store.addMessage({
      from: sender,
      to: req.auto ? replyTo!.from.name : (req.to ?? replyTo!.from.name),
      kind,
      body: req.body,
      replyTo,
      recipients,
      idempotencyKey: req.idempotencyKey,
      auto: req.auto === true,
      autoAnswer,
      ...(quiet ? { background: autoAnswer } : { quiet: false as const }),
      ...(ttl !== null ? { decisionTtl: ttl, decisionExpiresAt: new Date(Date.parse(store.timestamp()) + ttl * 1000).toISOString() } : {}),
    });
    for (const r of recipients) {
      const item: InboxMessage = {
        ...message, readAt: null, autoAnswer: autoAnswer.has(r.id), ...(quiet && autoAnswer.has(r.id) ? { background: true } : {}),
      };
      bus.publish(r.id, item);
    }

    return c.json<SendMessageResponse>(
      { message, recipients: recipients.map(recipientInfo) },
      201,
    );
  });


  // -- routing: tell a person ------------------------------------------------
  //
  // tell(person, message) delivers to exactly one of that person's sessions,
  // chosen by the matcher in route.ts, or queues it privately for them. The
  // sender learns only the outcome: which session got it, or that it waits.

  /**
   * Sessions a tell may never go to: people at a terminal or browser, the hub
   * itself, and desktop Chat, which reads its mailbox only when asked.
   */
  const NOT_ROUTABLE = new Set(['human', HUB_SENDER.agent, 'claude-desktop']);

  /** Where a delivered decision tell stands, without reading its text: the message keeps the tell's deadline. */
  const tellDecisionStatus = (t: TellRow, messageId: string): DecisionStatus =>
    store.decisionOutcome(messageId) ?? (t.decisionExpiresAt && t.decisionExpiresAt <= store.timestamp() ? 'expired' : 'pending');

  const tellView = (t: TellRow): Tell => ({
    id: t.id,
    from: { id: t.fromSession, name: t.fromName, user: t.fromUser },
    person: t.toUser,
    kind: t.kind,
    status: t.status,
    reason: t.reason,
    to: t.status === 'delivered' && t.sessionId && t.sessionName ? { id: t.sessionId, name: t.sessionName } : null,
    messageId: t.messageId,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    ...(t.decisionExpiresAt ? { decisionExpiresAt: t.decisionExpiresAt } : {}),
    ...(t.kind === 'decision' && t.status === 'queued' ? { queueExpiresAt: t.expiresAt } : {}),
    ...(t.kind === 'decision' && t.status === 'delivered' && t.messageId ? { decisionStatus: tellDecisionStatus(t, t.messageId) } : {}),
  });

  const pendingView = (t: TellRow): PendingItem => ({
    id: t.id,
    from: { id: t.fromSession, name: t.fromName, user: t.fromUser },
    kind: t.kind,
    body: t.body ?? '',
    reason: t.ownerReason,
    createdAt: t.createdAt,
    expiresAt: t.expiresAt,
  });

  /** A new decision: to exactly one session, starting its own conversation, in text a person can trust they see whole. */
  const checkDecision = (text: string, to: string | undefined, replyTo: Message | null): void => {
    if (replyTo) throw new HubError('invalid_request', 'a decision starts its own conversation: leave out replyTo');
    if (to === undefined || to === '*' || to.startsWith('@')) {
      throw new HubError('invalid_request', 'a decision goes to exactly one session: address it by session name or id, or use tell');
    }
    checkDecisionText(text);
  };

  /** A decision's text: something to read, and all of it visible. */
  const checkDecisionText = (text: string): void => {
    if (hasHiddenText(text)) throw new HubError('invalid_request', 'body: no control, bidirectional or invisible characters');
    if (!text.trim()) throw new HubError('invalid_request', 'body: a decision needs something to decide');
  };

  /** For the old way of asking another person's agent to do something. */
  const useTask = (): HubError => new HubError('use_task',
    'requests to another person\'s agent are tasks now: propose a task, and they approve it before their agent sees it. Notes and questions still go as messages.');

  const clip = (text: string, max = 200): string => (text.length > max ? text.slice(0, max - 1) + '…' : text);

  /**
   * Whether the person's account takes this kind of message from the sender.
   * Checked together with each session's own settings, so a session setting
   * narrows routing but never widens it past the account.
   */
  const accountAccepts = (toUser: string, sender: SessionRow, kind: TellKind): boolean => {
    if (toUser === sender.user) return true;
    const policy = store.getPolicy(toUser);
    return inAudience(policy.receiveFrom, sender.user) && (kind !== 'request' || inAudience(policy.receiveRequestsFrom, sender.user));
  };

  /** The person's sessions that may take this tell now. */
  const routeCandidates = (toUser: string, sender: SessionRow, kind: TellKind): SessionRow[] => {
    if (!store.getUser(toUser) || !accountAccepts(toUser, sender, kind)) return [];
    return store.listSessions({ user: toUser }).filter((r) =>
      r.id !== sender.id && !r.closedAt && statusOf(r) === 'online' && !NOT_ROUTABLE.has(r.agent) && mayReceive(r, sender, kind, null));
  };

  type RouteContext = { rows: SessionRow[]; history: RouteInput['history'] };

  /** Candidates and history for one sender and kind. A sweep shares them across that sender's tells. */
  const routeContext = (toUser: string, sender: SessionRow, kind: TellKind): RouteContext => {
    const rows = routeCandidates(toUser, sender, kind);
    return {
      rows,
      history: rows.length ? store.exchanges(sender.id, rows.map((r) => r.id), ROUTING_LIMITS.history, ROUTING_LIMITS.historyChars) : [],
    };
  };

  /**
   * Runs the matcher. Its reason is a fixed label, never text from people or
   * work. With requireMatch (a retry of a queued tell), being the only
   * session online is not enough: it takes a real match or the default.
   */
  const pickSession = (
    toUser: string, sender: SessionRow, kind: TellKind, text: string, requireMatch: boolean, context = routeContext(toUser, sender, kind),
  ): { row: SessionRow | null; reason: string } => {
    const { rows, history } = context;
    if (rows.length === 0) return { row: null, reason: 'No eligible session is online' };
    const fallback = store.getRoutingDefault(toUser);
    // The person's own name and handle say who the tell is for, not which session: the matcher ignores them.
    const input: RouteInput = {
      recipientName: store.getUser(toUser)?.displayName ?? null,
      sender: toSession(sender),
      candidates: rows.map(toSession),
      body: text,
      defaultSessionId: fallback && rows.some((r) => r.id === fallback) ? fallback : null,
      history,
      now: now().getTime(),
      requireMatch,
    };
    const choice = chooseRoute(input);
    // Only ever one of the candidates offered, whatever the matcher returns.
    const row = choice.session ? rows.find((r) => r.id === choice.session!.id) ?? null : null;
    return { row, reason: clip(choice.reason || (row ? 'Chosen' : 'No session was clearly the right one'), 120) };
  };

  /** The routed message itself: from the sender's session, to the chosen session only. Answered automatically only in the background. */
  const routedMessage = (sender: SessionRow, to: SessionRow, kind: TellKind, text: string) => (tellId: string) => {
    // Decided as it is delivered, and checked again before any answer goes.
    const background = new Set(backgroundAnswerable(to, sender, kind) ? [to.id] : []);
    return {
      from: sender,
      to: '@' + to.name,
      kind,
      body: text,
      replyTo: null,
      recipients: [to],
      idempotencyKey: 'tell:' + tellId,
      routed: true,
      autoAnswer: background,
      background,
    };
  };

  const publishRouted = (to: SessionRow, message: Message): void => {
    const background = store.autoAnswerFor(to.id, message.seq);
    bus.publish(to.id, { ...message, readAt: null, autoAnswer: background, ...(background ? { background: true } : {}) });
  };

  const waitingReason = (person: string) => `waiting for ${person} to choose a session`;

  /** What the sender is told about a delivery. A default is the recipient's private setting, so it is not named. */
  const sentReason = (row: SessionRow, reason: string): string =>
    reason === 'Preferred session' ? `sent to ${row.name}` : clip(`sent to ${row.name}: ${reason}`);

  /**
   * Tries again to place a person's queued tells, after something that could
   * change the answer: a new or returning session, changed session details,
   * policy or default. Bounded by the queue limit, so every item is looked at.
   */
  const reconsider = (toUser: string): void => {
    store.expireTells();
    const contexts = new Map<string, RouteContext>();
    for (const tell of store.queuedFor(toUser, ROUTING_LIMITS.queuedPerRecipient)) {
      const sender = store.getSession(tell.fromSession);
      if (!sender || !store.getUser(sender.user) || tell.body === null || (tell.kind === 'request' && sender.user !== toUser)) {
        store.dismissTell(tell.id, toUser);
        continue;
      }
      const key = `${sender.id} ${tell.kind}`;
      if (!contexts.has(key)) contexts.set(key, routeContext(toUser, sender, tell.kind));
      // A retry: never empty the queue into whichever session happens to be first or last online.
      const { row, reason } = pickSession(toUser, sender, tell.kind, tell.body, true, contexts.get(key));
      if (!row) {
        store.setTellOwnerReason(tell.id, reason);
        continue;
      }
      const done = store.deliverTell(tell, row, sentReason(row, reason), routedMessage(sender, row, tell.kind, tell.body));
      if (done) publishRouted(row, done.message);
    }
  };

  /**
   * For the triggers: a problem placing tells must not fail the heartbeat,
   * registration or settings change that set it off. Each delivery is its own
   * transaction, so the queue is left as it was and the next change retries.
   */
  // Queued text past its time is dropped even when nobody looks: at start, then hourly.
  store.expireTells();
  const sweep = setInterval(() => {
    // A failed sweep (a busy or briefly unavailable database) must not take the hub down: the next one retries.
    try {
      store.expireTells();
      store.pruneTells(ROUTING_LIMITS.keptDays);
      store.expireTasks();
      store.pruneTasks(TASK_LIMITS.keptDays);
    } catch (error) {
      console.error('comms hub: clearing old tells failed; will retry in an hour:', error instanceof Error ? error.message : error);
    }
  }, 3_600_000);
  sweep.unref();

  const reconsiderQuietly = (toUser: string): void => {
    try {
      reconsider(toUser);
    } catch {
      // Left queued.
    }
  };

  /** What about a session can change where tells go. Heartbeats that change none of it rescan nothing. */
  const routingFingerprint = (row: SessionRow | null): string =>
    row ? JSON.stringify([statusOf(row), row.name, row.agent, row.repo, row.branch, row.dir, row.summary, shareWork ? row.work : null]) : '';

  /** Reconsiders the owner's queue if this session's routing-relevant state changed. */
  const afterSessionChange = (before: string, id: string): void => {
    const row = store.getSession(id);
    if (row && routingFingerprint(row) !== before) reconsiderQuietly(row.user);
  };

  revive = (row: SessionRow, fingerprint: string, wasOffline: boolean): void => {
    store.touchSession(row.id);
    forgetStaleWork(row.id, wasOffline);
    afterSessionChange(fingerprint, row.id);
  };

  /** Marks a session alive. One that was offline may be where a waiting tell belongs. */
  touch = (id: string): void => {
    const row = store.getSession(id);
    if (row) revive(row, routingFingerprint(row), statusOf(row) === 'offline');
    else store.touchSession(id);
  };

  /** 201 delivered, 202 waiting, 200 for a replay of one that ended undelivered (dismissed or expired). */
  const tellOutcome = (c: Context<Env>, tell: TellRow, message: Message | null) =>
    c.json<TellResponse>({ tell: tellView(tell), message }, tell.status === 'delivered' ? 201 : tell.status === 'queued' ? 202 : 200);

  app.post('/v1/tell', async (c) => {
    const req = await body(c, TellRequestSchema);
    const sender = store.getSession(req.from);
    if (!sender) throw new HubError('not_found', 'no such sending session');
    if (sender.user !== c.get('user').name) throw new HubError('forbidden', 'you can only send from your own sessions');
    if (sender.closedAt) throw new HubError('conflict', 'the sending session is closed; register it again first');
    const kind = req.kind ?? 'note';
    if (kind === 'decision') checkDecisionText(req.body);
    if (req.decisionTtlSeconds !== undefined && kind !== 'decision') {
      throw new HubError('invalid_request', 'decisionTtlSeconds is for decisions only');
    }
    const ttl = kind === 'decision' ? req.decisionTtlSeconds ?? DECISION_TTL.default : null;
    // The time given is part of what a retry must repeat; the default is left out, so retries from before deadlines still match.
    const payloadHash = createHash('sha256')
      .update(JSON.stringify(ttl !== null && ttl !== DECISION_TTL.default ? [req.person, kind, req.body, ttl] : [req.person, kind, req.body]))
      .digest('hex');

    if (req.requestId) {
      store.expireTells();
      const earlier = store.tellByRequest(sender.id, req.requestId);
      if (earlier) {
        if (earlier.payloadHash !== payloadHash) throw new HubError('conflict', 'that requestId was already used for a different tell');
        const message = earlier.messageId ? store.getMessage(earlier.messageId) : null;
        return tellOutcome(c, earlier, message);
      }
    }

    // Every attempt counts, queued or not, and before any name is looked up: no free probing.
    checkSendRate(sender.id);
    const found = resolvePerson(req.person, store.listUsers());
    if (found === 'ambiguous') {
      throw new HubError('conflict', `"${clip(req.person, 80)}" matches more than one person. Use their @handle; list sessions to see handles.`);
    }
    if (!found) throw new HubError('not_found', `no one named "${clip(req.person, 80)}". List sessions to see who is there.`);
    const toUser = found.name;
    if (kind === 'request' && toUser !== sender.user) throw useTask();
    if (!accountAccepts(toUser, sender, kind)) {
      throw new HubError('forbidden', `${toUser} does not accept ${kind === 'request' ? 'requests' : 'messages'} from ${sender.user}`);
    }
    touch(sender.id);
    store.expireTells();

    const { row, reason } = pickSession(toUser, sender, kind, req.body, false);
    // A decision's deadline runs from now, while it waits too; waiting never outlasts the usual limit.
    const queueEnd = now().getTime() + ROUTING_LIMITS.queuedDays * 86_400_000;
    // On the store's clock, the one deadlines are compared against.
    const deadline = ttl !== null ? Date.parse(store.timestamp()) + ttl * 1000 : null;
    const newTell: NewTell = {
      from: sender, toUser, kind, body: req.body, requestId: req.requestId ?? null, payloadHash,
      reason: waitingReason(toUser), ownerReason: reason,
      expiresAt: new Date(deadline !== null ? Math.min(queueEnd, deadline) : queueEnd).toISOString(),
      decisionExpiresAt: deadline !== null ? new Date(deadline).toISOString() : null,
    };
    if (row) {
      const done = store.deliverTell(newTell, row, sentReason(row, reason), routedMessage(sender, row, kind, req.body));
      if (done) {
        publishRouted(row, done.message);
        return tellOutcome(c, done.tell, done.message);
      }
    }
    // One answer for both limits: a sender learns nothing about how full someone's private queue is.
    if (store.countQueued(toUser) >= ROUTING_LIMITS.queuedPerRecipient
      || store.countQueued(toUser, sender.user) >= ROUTING_LIMITS.queuedPerPair) {
      throw new HubError('rate_limited', `this can't wait for ${toUser} right now. Message one of their sessions directly, or try later.`);
    }
    return tellOutcome(c, store.createTell(newTell), null);
  });

  const tellLimit = (c: Context<Env>) => numberParam(c, 'limit', 20, 1, 100);

  /** A tell, if the caller's user sent it (and from `session`, when given). Same answer for missing and not yours. */
  const ownTell = (c: Context<Env>, id: string, session?: string): TellRow => {
    store.expireTells();
    const tell = store.getTell(id);
    if (!tell || tell.fromUser !== c.get('user').name || (session !== undefined && tell.fromSession !== session)) {
      throw new HubError('not_found', 'no such tell');
    }
    return tell;
  };

  app.get('/v1/tells', (c) => {
    store.expireTells();
    return c.json<ListTellsResponse>({ tells: store.tellsFrom({ user: c.get('user').name }, tellLimit(c)).map(tellView) });
  });

  app.get('/v1/tells/:id', (c) => c.json<{ tell: Tell }>({ tell: tellView(ownTell(c, c.req.param('id'))) }));

  // Status for one session only: what an agent may ask about its own tells.
  app.get('/v1/sessions/:id/tells', (c) => {
    const own = ownSession(c);
    store.expireTells();
    return c.json<ListTellsResponse>({ tells: store.tellsFrom({ user: own.user, session: own.id }, tellLimit(c)).map(tellView) });
  });

  app.get('/v1/sessions/:id/tells/:tellId', (c) => {
    const own = ownSession(c);
    return c.json<{ tell: Tell }>({ tell: tellView(ownTell(c, c.req.param('tellId'), own.id)) });
  });

  /** One of the caller's own open sessions, by id or name. */
  const ownOpenSession = (c: Context<Env>, ref: string): SessionRow => {
    const row = store.getSession(ref) ?? store.getSessionByName(ref);
    if (!row || row.user !== c.get('user').name || row.closedAt) throw new HubError('not_found', 'no such session of yours');
    return row;
  };

  /** The default stays set while its session is closed: it applies again when that session comes back. */
  const routingSettings = (user: string): RoutingSettings => {
    const id = store.getRoutingDefault(user);
    const row = id ? store.getSession(id) : null;
    return { defaultSession: row && row.user === user ? { id: row.id, name: row.name } : null };
  };

  app.get('/v1/me/routing', (c) => c.json<RoutingSettings>(routingSettings(c.get('user').name)));

  app.put('/v1/me/routing', async (c) => {
    const { defaultSession, expected } = await body(c, SetRoutingSettingsRequestSchema);
    const user = c.get('user').name;
    const row = defaultSession === null ? null : ownOpenSession(c, defaultSession);
    if (row && NOT_ROUTABLE.has(row.agent)) throw new HubError('invalid_request', 'tells can only go to agent sessions');
    // Compared with what GET shows, in the same synchronous step as the write: nothing can come between.
    if (expected !== undefined && (routingSettings(user).defaultSession?.id ?? null) !== expected) throw new HubError('conflict', STALE);
    store.setRoutingDefault(user, row?.id ?? null);
    reconsiderQuietly(user);
    return c.json<RoutingSettings>(routingSettings(user));
  });

  // The queue is the recipient's alone: nobody else can list, read, assign or dismiss it.
  app.get('/v1/me/pending', (c) => {
    store.expireTells();
    return c.json<ListPendingResponse>({ pending: store.queuedFor(c.get('user').name, ROUTING_LIMITS.queuedPerRecipient).map(pendingView) });
  });

  const queuedForCaller = (c: Context<Env>): TellRow => {
    store.expireTells();
    const tell = store.getTell(c.req.param('id') ?? '');
    if (!tell || tell.toUser !== c.get('user').name || tell.status !== 'queued') throw new HubError('not_found', 'no such waiting message');
    return tell;
  };

  app.post('/v1/me/pending/:id/assign', async (c) => {
    const { session } = await body(c, AssignPendingRequestSchema);
    const tell = queuedForCaller(c);
    const target = ownOpenSession(c, session);
    const sender = store.getSession(tell.fromSession);
    if (!sender || !store.getUser(sender.user) || tell.body === null) throw new HubError('not_found', 'no such waiting message');
    // From before tasks: another person's request is not handed to an agent, even by its owner. Dismiss it instead.
    if (tell.kind === 'request' && sender.user !== target.user) throw useTask();
    // The person's choice, but within their own rules: nothing here widens them.
    if (NOT_ROUTABLE.has(target.agent)) throw new HubError('invalid_request', 'tells can only go to agent sessions');
    if (target.id === sender.id) throw new HubError('invalid_request', 'a session cannot message itself');
    if (statusOf(target) !== 'online') throw new HubError('conflict', `${target.name} is offline; choose a session that is running`);
    if (!accountAccepts(target.user, sender, tell.kind) || !mayReceive(target, sender, tell.kind, null)) {
      throw new HubError('forbidden', `${target.name} does not accept ${tell.kind === 'request' ? 'requests' : 'messages'} from ${sender.user}`);
    }
    const done = store.deliverTell(tell, target, `sent to ${target.name}`, routedMessage(sender, target, tell.kind, tell.body));
    if (!done) throw new HubError('conflict', 'that message is no longer waiting');
    publishRouted(target, done.message);
    return tellOutcome(c, done.tell, done.message);
  });

  app.post('/v1/me/pending/:id/dismiss', (c) => {
    const tell = queuedForCaller(c);
    const dismissed = store.dismissTell(tell.id, c.get('user').name);
    if (!dismissed) throw new HubError('conflict', 'that message is no longer waiting');
    return c.json<{ tell: Tell }>({ tell: tellView(dismissed) });
  });

  /** The newest messages the caller's sessions sent or received: what a person checks their agents with. */
  app.get('/v1/messages', (c) => {
    const limit = numberParam(c, 'limit', 50, 1, LIMITS.inboxPage);
    return c.json<ThreadResponse>({ messages: store.userMessages(c.get('user').name, limit) });
  });

  app.get('/v1/sessions/:id/inbox', async (c) => {
    const own = ownSession(c);
    const unread = !['0', 'false'].includes(c.req.query('unread') ?? '');
    const after = numberParam(c, 'after', 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = numberParam(c, 'limit', 50, 1, LIMITS.inboxPage);
    const wait = numberParam(c, 'wait', 0, 0, LIMITS.waitSeconds, 'any');
    revive(own, routingFingerprint(own), statusOf(own) === 'offline');

    let messages = store.inbox(own.id, { unread, after, limit });
    if (messages.length === 0 && wait > 0) {
      await bus.next(own.id, wait * 1000, c.req.raw.signal);
      if (stopping) return c.json<InboxResponse>({ messages: [], cursor: after });
      if (!stillValid(c)) throw new HubError('unauthorized', 'unknown or revoked token');
      touch(own.id);
      messages = store.inbox(own.id, { unread, after, limit });
    }
    return c.json<InboxResponse>({ messages, cursor: messages.at(-1)?.seq ?? after });
  });

  app.post('/v1/sessions/:id/auto-check', async (c) => {
    const own = ownSession(c);
    const { messageId, attempt } = await body(c, AutoCheckRequestSchema);
    const question = store.getMessage(messageId);
    // Another person's request from before tasks is hidden from agent sessions, here too.
    if (!question || !store.recipientsOf(question.seq).includes(own.id) || (question.kind === 'request' && question.from.user !== own.user)) {
      throw new HubError('not_found', 'no such message in this inbox');
    }
    const attempted = { allowed: false, code: 'attempted', reason: 'this session already tried to answer the question in the background' } as const;
    if (attempt === 'finish') {
      // Ends the attempt, answered or not. Never a way to a second one.
      store.finishAttempt(own.id, question.seq);
      return c.json<AutoCheckResponse>(attempted);
    }
    const result = store.transaction((): AutoCheckResponse => {
      const problem = autoReplyProblem(own, question);
      if (problem) return { allowed: false, ...problem };
      if (attempt === 'claim' && !store.claimAttempt(own.id, question.seq)) return attempted;
      return { allowed: true };
    });
    return c.json<AutoCheckResponse>(result);
  });

  app.post('/v1/sessions/:id/ack', async (c) => {
    const own = ownSession(c);
    const req = await body(c, AckRequestSchema);
    const acked = store.ack(own.id, req);
    touch(own.id);
    return c.json<AckResponse>({ acked, unread: store.unreadCount(own.id) });
  });

  /**
   * Server-sent events. First every unread message (after `after`, if given),
   * then each new one as it arrives. While the stream is open the session
   * counts as online.
   */
  app.get('/v1/sessions/:id/events', (c) => {
    const own = ownSession(c);
    const fingerprint = routingFingerprint(own);
    const wasOffline = statusOf(own) === 'offline';
    const header = c.req.header('last-event-id');
    const after = header && /^\d+$/.test(header) ? Number(header) : numberParam(c, 'after', 0, 0, Number.MAX_SAFE_INTEGER);

    return streamSSE(c, async (stream) => {
      const queue: InboxMessage[] = [];
      let wake: (() => void) | null = null;
      let open = true;
      const poke = () => {
        wake?.();
        wake = null;
      };
      const stop = bus.stream(own.id, {
        message: (m) => {
          queue.push(m);
          poke();
        },
        close: () => {
          open = false;
          poke();
        },
      });
      stream.onAbort(() => {
        open = false;
        poke();
      });

      try {
        // A session coming back online may be where a waiting tell belongs.
        revive(own, fingerprint, wasOffline);
        let sent = after;
        // The whole backlog goes out first, page by page. The stream subscribed before
        // the first read, so a message stored meanwhile is either in a page or in the
        // queue, and the seq check below drops the ones that are in both.
        for (let page = store.inbox(own.id, { unread: true, after: sent, limit: LIMITS.inboxPage }); open; ) {
          for (const m of page) {
            if (!open) break;
            if (!stillValid(c)) return;
            sent = m.seq;
            // A decision may have ended since it was read or queued: send only one still waiting.
            if (m.kind === 'decision' && store.getMessage(m.id)?.decisionStatus !== 'pending') continue;
            await stream.writeSSE({ event: EVENT_MESSAGE, id: String(m.seq), data: JSON.stringify(m) });
          }
          if (!open || page.length < LIMITS.inboxPage) break;
          page = store.inbox(own.id, { unread: true, after: sent, limit: LIMITS.inboxPage });
        }

        while (open) {
          while (queue.length > 0 && open) {
            const m = queue.shift()!;
            if (m.seq <= sent) continue;
            if (!stillValid(c)) return;
            sent = m.seq;
            // A decision may have ended since it was read or queued: send only one still waiting.
            if (m.kind === 'decision' && store.getMessage(m.id)?.decisionStatus !== 'pending') continue;
            await stream.writeSSE({ event: EVENT_MESSAGE, id: String(m.seq), data: JSON.stringify(m) });
          }
          if (!open) break;
          const timedOut = await new Promise<boolean>((resolvePromise) => {
            const timer = setTimeout(() => resolvePromise(true), pingMs);
            wake = () => {
              clearTimeout(timer);
              resolvePromise(false);
            };
          });
          if (timedOut && open) {
            if (!stillValid(c)) return;
            store.touchSession(own.id);
            await stream.writeSSE({ event: EVENT_PING, data: '{}' });
          }
        }
      } finally {
        stop();
        if (!stopping) store.touchSession(own.id);
      }
    });
  });

  // A thread as one of the caller's sessions saw it: what an agent may read.
  app.get('/v1/sessions/:id/thread/:messageId', (c) => {
    const own = ownSession(c);
    const message = store.getMessage(c.req.param('messageId'));
    if (!message || !store.sessionCanSee(own.id, message.id)) throw new HubError('not_found', 'no such thread');
    return c.json<ThreadResponse>({ messages: store.sessionThread(own.id, message.thread) });
  });

  app.get('/v1/threads/:id', (c) => {
    const id = c.req.param('id');
    const user = c.get('user').name;
    const message = store.getMessage(id);
    // Same answer for "does not exist" and "not yours to see".
    if (!message || !store.userCanSee(user, message.id)) throw new HubError('not_found', 'no such thread');
    return c.json<ThreadResponse>({ messages: store.threadFor(user, message.thread) });
  });

  // -- delegation: tasks -----------------------------------------------------
  //
  // A task asks another person's agent to do something. Its text never goes
  // to their sessions: not as a message, an inbox entry, a wake-up or an
  // automatic answer. The person acts on it with their owner key, which no
  // agent-facing route accepts, and the result goes back only when they
  // release it, as data the requester reads, never as a message.

  const OPEN = ['proposed', 'approved', 'running', 'ready'] as const;
  const REQUESTER_CHOSE = 'Chosen by the requester';
  /** What either side may still close: an open task, or a failed one that could be retried. */
  const CLOSABLE = [...OPEN, 'failed'] as const;
  /** One answer for every cap, so the size of someone else's queue is not revealed. */
  const overCaps = (fromUser: string, toUser: string): boolean =>
    store.countOpenTasks({ from: fromUser, to: toUser }) >= TASK_LIMITS.openPerPair ||
    store.countOpenTasks({ to: toUser }) >= TASK_LIMITS.openPerOwner ||
    store.countOpenTasks({ from: fromUser }) >= TASK_LIMITS.openPerRequester;
  const STALE_TASK = 'this task changed since you loaded it. Reload it and try again.';
  const leaseMs = TASK_LIMITS.leaseMinutes * 60_000;
  const later = (ms: number) => new Date(now().getTime() + ms).toISOString();
  const parseJson = <T>(text: string | null, fallback: T): T => {
    if (!text) return fallback;
    try { return JSON.parse(text) as T; } catch { return fallback; }
  };
  const resultHash = (result: TaskResult): string =>
    createHash('sha256').update(JSON.stringify([result.kind, result.summary, result.body ?? null, result.patch ?? null])).digest('hex');

  /**
   * The requester's view. Which session the matcher suggested is the person's
   * private business, as with tells: shown only once they approved one, or if
   * the requester named it.
   */
  const taskView = (row: TaskRow): Task => ({
    id: row.id,
    from: { id: row.fromSession, name: row.fromName, user: row.fromUser },
    to: {
      user: row.toUser,
      session: row.toSession && (row.approvedBy !== null || row.routeReason === REQUESTER_CHOSE)
        ? { id: row.toSession, name: row.toName ?? row.toSession } : null,
    },
    kind: row.kind,
    title: row.title,
    body: row.body,
    status: row.status,
    reason: clip(row.reason, TASK_LIMITS.reason),
    edited: row.edited === 1,
    revision: row.revision,
    result: row.status === 'released' ? parseJson<TaskResult | null>(row.result, null) : null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    expiresAt: row.expiresAt,
  });

  const ownerTaskView = (row: TaskRow): OwnerTask => ({
    ...taskView(row),
    to: { user: row.toUser, session: row.toSession ? { id: row.toSession, name: row.toName ?? row.toSession } : null },
    instructions: row.instructions,
    suggestedFiles: parseJson<string[]>(row.suggestedFiles, []),
    approvedBy: row.approvedBy,
    route: { reason: row.routeReason, candidates: parseJson<{ id: string; name: string }[]>(row.routeCandidates, []) },
    run: row.runId && row.claimedAt && row.leaseUntil
      ? { id: row.runId, runner: row.runner ?? '', claimedAt: row.claimedAt, leaseUntil: row.leaseUntil } : null,
    result: parseJson<TaskResult | null>(row.result, null),
    resultHash: row.resultHash,
    retries: row.retries,
    laterUntil: row.laterUntil,
  });

  /** One of the caller's own open sessions, by id or name. */
  const ownOpen = (c: Context<Env>, ref: string, what = 'session'): SessionRow => {
    const row = store.getSession(ref) ?? store.getSessionByName(ref);
    if (!row || row.user !== c.get('user').name || row.closedAt) throw new HubError('not_found', `no such ${what} of yours`);
    return row;
  };

  /**
   * Whether the requester may still ask this person, and this session when
   * one is set. Checked when a task is proposed and again at every step that
   * moves it on, so a later change of mind or a removed account stops it.
   */
  const taskAllowed = (row: TaskRow, target: SessionRow | null, needTarget = false): boolean => {
    if (needTarget && !target) return false;
    const sender = store.getSession(row.fromSession);
    if (!sender || !store.getUser(sender.user) || !store.getUser(row.toUser)) return false;
    if (!accountAccepts(row.toUser, sender, 'request')) return false;
    return !target || (target.user === row.toUser && mayReceive(target, sender, 'request', null));
  };

  /** The session a task was approved for: still the person's own. Closed is fine; their runner works without it. */
  const taskSession = (row: TaskRow): SessionRow | null => {
    const target = row.toSession ? store.getSession(row.toSession) : null;
    return target && target.user === row.toUser ? target : null;
  };

  const notLongerAllowed = 'no longer allowed';

  // Owner routes take the owner key only. They are authenticated here, not by the account token check below.
  app.use('/v1/owner/*', async (c, next) => {
    const token = bearer(c);
    if (!token) throw new HubError('unauthorized', 'send your owner key as a Bearer token');
    const user = store.userByOwnerKey(token);
    if (!user) {
      if (store.userByToken(token)) throw new HubError('owner_required', 'approve and run tasks in the comms manager, not with an account token');
      throw new HubError('unauthorized', 'unknown or replaced owner key');
    }
    c.set('user', user);
    c.set('token', token);
    c.set('owner', true);
    await next();
  });

  app.post('/v1/me/owner-key', (c) => {
    const ownerKey = store.claimOwnerKey(c.get('user').name);
    if (!ownerKey) throw new HubError('owner_key_exists', 'this account already has an owner key. Rotate it with the old key, or ask an admin to clear it.');
    return c.json<OwnerKeyResponse>({ ownerKey }, 201);
  });

  app.post('/v1/tasks', async (c) => {
    const req = await body(c, CreateTaskRequestSchema);
    const sender = ownOpen(c, req.from, 'sending session');
    const suggested = [...new Set(req.suggestedFiles ?? [])];
    const payloadHash = createHash('sha256')
      .update(JSON.stringify([req.person ?? null, req.session ?? null, req.kind, req.title, req.body, suggested])).digest('hex');
    store.expireTasks();
    const earlier = store.taskByRequest(sender.id, req.requestId);
    if (earlier) {
      if (earlier.payloadHash !== payloadHash) throw new HubError('conflict', 'that requestId was already used for a different task');
      return c.json<CreateTaskResponse>({ task: taskView(earlier), replay: true }, 200);
    }

    // Every attempt counts, before any name is looked up: no free probing.
    checkSendRate(sender.id);
    let toUser: string;
    let target: SessionRow | null = null;
    if (req.person !== undefined) {
      const found = resolvePerson(req.person, store.listUsers());
      if (found === 'ambiguous') {
        throw new HubError('conflict', `"${clip(req.person, 80)}" matches more than one person. Use their @handle; list sessions to see handles.`);
      }
      if (!found) throw new HubError('not_found', `no one named "${clip(req.person, 80)}". List sessions to see who is there.`);
      toUser = found.name;
    } else {
      const row = store.getSession(req.session!) ?? store.getSessionByName(req.session!);
      if (!row || row.closedAt || NOT_ROUTABLE.has(row.agent)) throw new HubError('not_found', 'no such session');
      toUser = row.user;
      target = row;
    }
    if (toUser === sender.user) {
      throw new HubError('invalid_request', 'tasks are for other people\'s agents. Ask your own sessions directly.');
    }
    if (!store.getUser(toUser)) throw new HubError('not_found', 'no such person');
    const refused = () => new HubError('forbidden', `${toUser} does not accept requests from ${sender.user}`);
    if (!accountAccepts(toUser, sender, 'request')) throw refused();
    if (target && !mayReceive(target, sender, 'request', null)) throw refused();
    if (overCaps(sender.user, toUser)) {
      throw new HubError('rate_limited', `this can't be proposed to ${toUser} right now. Wait for earlier tasks to finish.`);
    }
    touch(sender.id);

    let routeReason = REQUESTER_CHOSE;
    let candidates = target ? [target] : [];
    if (!target) {
      // The sessions the person could approve it for, online or not; the matcher only suggests among online ones.
      candidates = store.listSessions({ user: toUser }).filter((r) =>
        !r.closedAt && !NOT_ROUTABLE.has(r.agent) && mayReceive(r, sender, 'request', null));
      const { row, reason } = pickSession(toUser, sender, 'request', `${req.title}\n${req.body}`, false);
      target = row;
      routeReason = reason;
    }
    const task = store.createTask({
      from: sender, toUser, to: target, kind: req.kind, title: req.title, body: req.body, suggestedFiles: suggested,
      requestId: req.requestId, payloadHash, routeReason, routeCandidates: candidates.map((r) => ({ id: r.id, name: r.name })),
    });
    return c.json<CreateTaskResponse>({ task: taskView(task), replay: false }, 201);
  });

  app.get('/v1/tasks', (c) => {
    store.expireTasks();
    const limit = numberParam(c, 'limit', 50, 1, 200);
    return c.json<ListTasksResponse>({ tasks: store.tasksFrom(c.get('user').name, null, limit).map(taskView) });
  });

  /** A task the caller proposed. The same answer for "none" and "not yours". */
  const requestedTask = (c: Context<Env>, id: string, session?: SessionRow): TaskRow => {
    store.expireTasks();
    const row = store.getTask(id);
    if (!row || row.fromUser !== c.get('user').name || (session && row.fromSession !== session.id)) {
      throw new HubError('not_found', 'no such task');
    }
    return row;
  };

  app.get('/v1/tasks/:id', (c) => c.json<{ task: Task }>({ task: taskView(requestedTask(c, c.req.param('id'))) }));

  app.get('/v1/sessions/:id/tasks', (c) => {
    const session = ownSession(c);
    store.expireTasks();
    const limit = numberParam(c, 'limit', 50, 1, 200);
    return c.json<ListTasksResponse>({ tasks: store.tasksFrom(session.user, session.id, limit).map(taskView) });
  });

  app.get('/v1/sessions/:id/tasks/:taskId', (c) => {
    const session = ownSession(c);
    return c.json<{ task: Task }>({ task: taskView(requestedTask(c, c.req.param('taskId'), session)) });
  });

  app.post('/v1/tasks/:id/cancel', async (c) => {
    const req = await body(c, CancelTaskRequestSchema);
    // Only the session that proposed it, even once closed: another session of the same person is a different chat.
    const sender = store.getSession(req.from) ?? store.getSessionByName(req.from);
    if (!sender || sender.user !== c.get('user').name) throw new HubError('not_found', 'no such task');
    const row = requestedTask(c, c.req.param('id'), sender);
    const done = store.updateTask(row.id, { status: CLOSABLE, revision: req.expectedRevision }, {
      status: 'cancelled', reason: 'cancelled by the requester', body: null, suggestedFiles: '[]', instructions: null, result: null, resultHash: null,
      runId: null, leaseUntil: null, laterUntil: null,
    });
    if (!done) throw new HubError('conflict', CLOSABLE.includes(row.status as never) ? STALE_TASK : 'that task has already ended');
    return c.json<{ task: Task }>({ task: taskView(done) });
  });

  // -- the person's own actions, with the owner key ---------------------------


  /** A task for the caller. The same answer for "none" and "not yours". */
  const ownerTaskRow = (c: Context<Env>): TaskRow => {
    store.expireTasks();
    const row = store.getTask(c.req.param('id') ?? '');
    if (!row || row.toUser !== c.get('user').name) throw new HubError('not_found', 'no such task');
    return row;
  };
  const ownerReply = (c: Context<Env>, row: TaskRow | null, conflict = STALE_TASK) => {
    if (!row) throw new HubError('conflict', conflict);
    return c.json<OwnerTaskResponse>({ task: ownerTaskView(row) });
  };

  app.get('/v1/owner/tasks', (c) => {
    store.expireTasks();
    const status = c.req.query('status');
    const parsed = status === undefined ? undefined : TaskStatusSchema.safeParse(status);
    if (parsed && !parsed.success) throw new HubError('invalid_request', 'status: not a task status');
    const sessionRef = c.req.query('session');
    const session = sessionRef ? (store.getSession(sessionRef) ?? store.getSessionByName(sessionRef)) : null;
    if (sessionRef && (!session || session.user !== c.get('user').name)) throw new HubError('not_found', 'no such session of yours');
    const tasks = store.tasksFor(c.get('user').name, {
      status: parsed?.data, session: session?.id, includeLater: c.req.query('includeLater') === '1',
      limit: numberParam(c, 'limit', 50, 1, 200),
    });
    return c.json<ListOwnerTasksResponse>({ tasks: tasks.map(ownerTaskView) });
  });

  app.get('/v1/owner/tasks/:id', (c) => c.json<OwnerTaskResponse>({ task: ownerTaskView(ownerTaskRow(c)) }));

  app.post('/v1/owner/tasks/:id/approve', async (c) => {
    const req = await body(c, ApproveTaskRequestSchema);
    const row = ownerTaskRow(c);
    const target = ownOpen(c, req.session);
    if (NOT_ROUTABLE.has(target.agent)) throw new HubError('invalid_request', 'tasks can only be approved for agent sessions');
    if (req.standing && row.kind === 'patch') throw new HubError('invalid_request', 'a patch needs your approval each time');
    if (!taskAllowed(row, target)) throw new HubError('forbidden', `${row.fromUser} may no longer send requests to ${target.name}`);
    const edited = req.instructions !== undefined && req.instructions !== row.body;
    return ownerReply(c, store.updateTask(row.id, { status: ['proposed'], revision: req.expectedRevision }, {
      status: 'approved', reason: 'approved', toSession: target.id, toName: target.name,
      instructions: edited ? req.instructions! : null, edited: edited ? 1 : 0,
      approvedBy: req.standing ? 'standing' : 'owner', laterUntil: null, expiresAt: later(TASK_LIMITS.approvedHours * 3_600_000),
    }));
  });

  app.post('/v1/owner/tasks/:id/decline', async (c) => {
    const req = await body(c, DeclineTaskRequestSchema);
    const row = ownerTaskRow(c);
    // From ready too, which discards the result, and from failed, which ends it for good.
    return ownerReply(c, store.updateTask(row.id, { status: CLOSABLE, revision: req.expectedRevision }, {
      status: 'declined', reason: req.reason?.trim() ? req.reason.trim() : 'declined', body: null, suggestedFiles: '[]', instructions: null,
      result: null, resultHash: null, runId: null, leaseUntil: null, laterUntil: null,
    }));
  });

  app.post('/v1/owner/tasks/:id/later', async (c) => {
    const req = await body(c, LaterTaskRequestSchema);
    const row = ownerTaskRow(c);
    const until = new Date(req.until);
    if (until <= now() || until.toISOString() > row.expiresAt) {
      throw new HubError('invalid_request', 'until: a time between now and when the task expires');
    }
    return ownerReply(c, store.updateTask(row.id, { status: ['proposed', 'ready'], revision: req.expectedRevision }, {
      laterUntil: until.toISOString(),
    }));
  });

  app.post('/v1/owner/tasks/:id/retry', async (c) => {
    const req = await body(c, RetryTaskRequestSchema);
    const row = ownerTaskRow(c);
    if (row.retries >= TASK_LIMITS.retries) throw new HubError('conflict', 'this task has been retried as often as it can be');
    const target = taskSession(row);
    if (!target || row.body === null) throw new HubError('conflict', 'this task cannot run again; decline it instead');
    if (!taskAllowed(row, target)) throw new HubError('forbidden', `${row.fromUser} may no longer send requests to ${target.name}`);
    // Running again makes it open again, so it counts against the same limits as a new proposal.
    if (overCaps(row.fromUser, row.toUser)) throw new HubError('rate_limited', 'too many tasks are open right now. Finish or decline some first.');
    return ownerReply(c, store.updateTask(row.id, { status: ['failed'], revision: req.expectedRevision }, {
      status: 'approved', reason: 'approved again', runId: null, runner: null, claimedAt: null, leaseUntil: null,
      retries: row.retries + 1, expiresAt: later(TASK_LIMITS.approvedHours * 3_600_000),
    }));
  });

  app.post('/v1/owner/tasks/:id/claim', async (c) => {
    const req = await body(c, ClaimTaskRequestSchema);
    const row = ownerTaskRow(c);
    const session = store.getSession(req.session) ?? store.getSessionByName(req.session);
    if (!session || session.user !== c.get('user').name || session.id !== row.toSession) {
      throw new HubError('conflict', 'this task is not approved for that session');
    }
    if (!taskAllowed(row, session)) {
      store.updateTask(row.id, { status: ['approved'], revision: req.expectedRevision }, {
        status: 'failed', reason: notLongerAllowed, runId: null, leaseUntil: null,
      });
      throw new HubError('forbidden', `${row.fromUser} may no longer send requests to ${session.name}`);
    }
    const runId = randomId('r', 16);
    const leaseUntil = later(leaseMs);
    // Atomic: only one runner gets it.
    const claimed = store.updateTask(row.id, { status: ['approved'], revision: req.expectedRevision }, {
      status: 'running', reason: 'in progress', runId, runner: req.runner, claimedAt: now().toISOString(), leaseUntil,
    });
    if (!claimed) throw new HubError('conflict', 'this task was claimed, changed or ended meanwhile');
    return c.json<ClaimTaskResponse>({ task: ownerTaskView(claimed), runId, leaseUntil });
  });

  /** A running task's current run, or the reason it cannot go on. */
  const runningTask = (c: Context<Env>, runId: string): TaskRow => {
    const row = ownerTaskRow(c);
    if (row.status === 'cancelled' || row.status === 'declined') throw new HubError('conflict', `the task was ${row.status}`);
    if (row.status !== 'running' || row.runId !== runId) throw new HubError('conflict', 'this run is no longer current');
    return row;
  };

  app.post('/v1/owner/tasks/:id/renew', async (c) => {
    const req = await body(c, RenewTaskRequestSchema);
    const row = runningTask(c, req.runId);
    if (!taskAllowed(row, taskSession(row), true)) {
      // The runner learns at its next renewal and stops; nothing it made is kept.
      store.updateTask(row.id, { status: ['running'], runId: req.runId }, {
        status: 'failed', reason: notLongerAllowed, runId: null, leaseUntil: null,
      });
      throw new HubError('forbidden', `${row.fromUser} may no longer send requests here; stop the run`);
    }
    const leaseUntil = later(leaseMs);
    // Quiet: renewing every few seconds must not invalidate the person's decline in progress.
    const renewed = store.updateTask(row.id, { status: ['running'], runId: req.runId, leased: true }, { leaseUntil }, { quiet: true });
    if (!renewed) throw new HubError('conflict', 'this run is no longer current');
    return c.json<RenewTaskResponse>({ leaseUntil });
  });

  app.post('/v1/owner/tasks/:id/complete', async (c) => {
    // Room for the largest result once encoded as JSON.
    const req = await body(c, CompleteTaskRequestSchema, 4 * MAX_BODY_BYTES);
    const row = runningTask(c, req.runId);
    if (req.result.kind !== row.kind) throw new HubError('invalid_request', `result.kind: this task asks for ${row.kind}`);
    if (!taskAllowed(row, taskSession(row), true)) {
      // Nothing is kept for someone who may no longer ask.
      store.updateTask(row.id, { status: ['running'], runId: req.runId }, {
        status: 'failed', reason: notLongerAllowed, runId: null, leaseUntil: null,
      });
      throw new HubError('forbidden', `${row.fromUser} may no longer send requests here; the result was not kept`);
    }
    return ownerReply(c, store.updateTask(row.id, { status: ['running'], runId: req.runId, leased: true }, {
      status: 'ready', reason: 'waiting for ' + row.toUser, result: JSON.stringify(req.result), resultHash: resultHash(req.result),
      runId: null, leaseUntil: null, expiresAt: later(TASK_LIMITS.readyDays * 86_400_000),
    }), 'this run is no longer current');
  });

  const FAILURES: Record<FailTaskRequest['reason'], string> = {
    stale: 'the work moved on before it ran',
    files_missing: 'files it needed were missing',
    runner_error: 'the run failed',
    cancelled: 'the run was stopped',
    too_large: 'the result was too large',
  };

  app.post('/v1/owner/tasks/:id/fail', async (c) => {
    // The runner's detail stays on the person's computer; the requester sees a fixed label.
    const req = await body(c, FailTaskRequestSchema);
    const row = runningTask(c, req.runId);
    return ownerReply(c, store.updateTask(row.id, { status: ['running'], runId: req.runId }, {
      status: 'failed', reason: FAILURES[req.reason], runId: null, leaseUntil: null,
    }), 'this run is no longer current');
  });

  app.post('/v1/owner/tasks/:id/release', async (c) => {
    const req = await body(c, ReleaseTaskRequestSchema);
    const row = ownerTaskRow(c);
    if (row.status !== 'ready' || row.revision !== req.expectedRevision) throw new HubError('conflict', STALE_TASK);
    if (row.resultHash !== req.resultHash) throw new HubError('conflict', 'that is not the result you are releasing. Reload it first.');
    if (!taskAllowed(row, taskSession(row), true)) {
      throw new HubError('forbidden', `${row.fromUser} may no longer send requests here. Decline the task to discard the result.`);
    }
    const released = store.transaction(() => {
      const done = store.updateTask(row.id, { status: ['ready'], revision: req.expectedRevision }, {
        status: 'released', reason: 'released', laterUntil: null,
      });
      if (!done) return null;
      // A fixed line with the id: the result is read as data, never handed over as a message to act on.
      const requester = store.getSession(row.fromSession);
      const hub = store.hubSender();
      if (requester && hub && !store.messageByIdempotencyKey(hub.id, 'task:' + row.id)) {
        const message = store.addMessage({
          from: hub, to: requester.name, kind: 'note', body: `Task ${row.id} is ready for you.`, replyTo: null,
          recipients: [requester], idempotencyKey: 'task:' + row.id, auto: true, task: row.id,
        });
        return { done, message, requester };
      }
      return { done, message: null, requester };
    });
    if (!released) throw new HubError('conflict', STALE_TASK);
    if (released.message && released.requester) {
      bus.publish(released.requester.id, { ...released.message, readAt: null, autoAnswer: false });
    }
    return c.json<OwnerTaskResponse>({ task: ownerTaskView(released.done) });
  });

  // -- decisions: the person's own answers, with the owner key -----------------

  /**
   * Whether `target` (the one session the decision reached) may still be
   * answered for: the asker's account is active, and the person's account
   * and that session still take messages from them.
   */
  const decisionOpen = (decision: Message, target: SessionRow): SessionRow | null => {
    const sender = store.getSession(decision.from.id);
    if (!sender || !store.getUser(sender.user)) return null;
    if (sender.user === target.user) return sender;
    return accountTakesFrom(target.user, sender.user) && mayReceive(target, sender, 'decision', null) ? sender : null;
  };

  /** Whether `owner`'s list shows this pending decision, which reached `sessionId`. */
  const decisionListed = (owner: string, decision: Message, sessionId: string): boolean => {
    const target = store.getSession(sessionId);
    return target !== null && target.user === owner && decisionOpen(decision, target) !== null;
  };

  app.get('/v1/owner/decisions', (c) => {
    const owner = c.get('user').name;
    const limit = numberParam(c, 'limit', 200, 1, 200);
    const decisions = store.pendingDecisionsFor(owner, limit, (message, sessionId) => decisionListed(owner, message, sessionId));
    return c.json<ListDecisionsResponse>({ decisions });
  });

  /** One decision the list would show: the same rules, without reading the others. */
  app.get('/v1/owner/decisions/:id', (c) => {
    const owner = c.get('user').name;
    const decision = store.getMessage(c.req.param('id'));
    const reached = decision?.kind === 'decision' ? store.recipientsOf(decision.seq) : [];
    // The same answer for "none", "not yours", "answered" and "can no longer be answered".
    if (!decision || reached.length !== 1 || decision.decisionStatus !== 'pending' || !decisionListed(owner, decision, reached[0]!)) {
      throw new HubError('not_found', 'no such decision waiting for you');
    }
    return c.json<DecisionResponse>({ decision });
  });

  /**
   * Settles a decision for its person, once: their answer, or the fixed decline.
   * One transaction, so of two at once one wins, and none gets in after the deadline.
   */
  const settleDecision = (c: Context<Env>, id: string, outcome: { answer: string } | { decline: true }) => {
    const owner = c.get('user').name;
    const { message, sender } = store.transaction(() => {
      // Again under the lock: a key cleared or replaced while this waited no longer settles anything.
      if (!stillValid(c)) throw new HubError('unauthorized', 'unknown or revoked token');
      const decision = store.getMessage(id);
      const reached = decision?.kind === 'decision' ? store.recipientsOf(decision.seq) : [];
      const target = reached.length === 1 ? store.getSession(reached[0]!) : null;
      // The same answer for "none" and "not yours".
      if (!decision || !target || target.user !== owner) throw new HubError('not_found', 'no such decision');
      // Read inside the transaction: the status is as of now.
      if (decision.decisionStatus === 'answered') throw new HubError('conflict', 'this decision is already answered');
      if (decision.decisionStatus === 'declined') throw new HubError('conflict', 'this decision is already declined');
      if (decision.decisionStatus === 'expired') throw new HubError('conflict', 'this decision has expired');
      const asker = decisionOpen(decision, target);
      if (!asker) throw new HubError('forbidden', 'the one who asked can no longer be answered: they lost access, or you no longer take messages from them');
      // From the session it reached, even closed, to the one that asked only.
      const sent = store.addMessage({
        from: target, to: asker.name, kind: 'reply', replyTo: decision, recipients: [asker], idempotencyKey: 'decision:' + decision.id,
        ...('answer' in outcome
          ? { body: outcome.answer, decisionAnswer: true as const }
          : { body: DECISION_DECLINE_TEXT, decisionDeclined: true as const }),
      });
      store.ack(target.id, { ids: [decision.id] });
      return { message: sent, sender: asker };
    });
    bus.publish(sender.id, { ...message, readAt: null, autoAnswer: false });
    return { message, recipients: [{ id: sender.id, name: sender.name, user: sender.user, status: statusOf(sender) }] };
  };

  app.post('/v1/owner/decisions/:id/answer', async (c) => {
    const { body: text } = await body(c, AnswerDecisionRequestSchema);
    return c.json<SendMessageResponse>(settleDecision(c, c.req.param('id'), { answer: text }));
  });

  /** Turned down, with no text of the person's: the asker gets the hub's fixed reply. */
  app.post('/v1/owner/decisions/:id/decline', async (c) => {
    await body(c, DeclineDecisionRequestSchema);
    return c.json<SendMessageResponse>(settleDecision(c, c.req.param('id'), { decline: true }));
  });

  app.post('/v1/owner/key/rotate', (c) => c.json<OwnerKeyResponse>({ ownerKey: store.rotateOwnerKey(c.get('user').name) }));

  // -- attention: what waits for one session, as counts ---------------------

  /** How long a claimed background attempt keeps its question out of `mailSeq`. */
  const IN_FLIGHT_MS = 180_000;

  /**
   * The one session that mentions something waiting for its person: the
   * oldest of their open, online agent sessions that may take it from this
   * sender, ties broken by id. Never more than one, so nothing is repeated
   * across sessions, and nothing is assigned or delivered by choosing it.
   */
  const reminderSession = (rows: SessionRow[], eligible: (r: SessionRow) => boolean): SessionRow | null =>
    rows.filter(eligible).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0] ?? null;

  /** Counts only, never text: computed from what this session may already see, and which session is the one to remind. */
  const attentionFor = (own: SessionRow): AttentionResponse => {
    // Hooks may ask often: each policy is read once per call, however many tasks and tells share it.
    const allowed = new Map<string, boolean>();
    const memo = (key: string, check: () => boolean): boolean => {
      if (!allowed.has(key)) allowed.set(key, check());
      return allowed.get(key)!;
    };
    const takes = (r: SessionRow, sender: SessionRow, kind: MessageKind) =>
      memo(`${r.id} ${sender.user} ${kind}`, () => mayReceive(r, sender, kind, null));
    const accepts = (sender: SessionRow, kind: TellKind) =>
      memo(`account ${sender.user} ${kind}`, () => accountAccepts(own.user, sender, kind));
    // One time for every count here, so a decision passing its deadline leaves all of them together.
    const asOf = store.timestamp();
    const { unread, quiet, last, mail, returned } = store.unreadSummary(own.id, IN_FLIGHT_MS, asOf);
    const user = own.user;
    const live = store.listSessions({ user }).filter((r) =>
      !r.closedAt && statusOf(r) === 'online' && !NOT_ROUTABLE.has(r.agent));
    const senders = new Map<string, SessionRow | null>();
    const senderOf = (id: string): SessionRow | null => {
      if (!senders.has(id)) {
        const row = store.getSession(id);
        senders.set(id, row && store.getUser(row.user) ? row : null);
      }
      return senders.get(id)!;
    };

    const tasks: string[] = [];
    for (const task of store.actionableTasksFor(user)) {
      const sender = senderOf(task.fromSession);
      // Someone no longer allowed to ask is not mentioned; the task stays in the manager.
      if (!sender || !accepts(sender, 'request')) continue;
      // The session it is for, only while it may still take requests from this sender.
      const assigned = task.toSession ? live.find((r) => r.id === task.toSession && takes(r, sender, 'request')) : undefined;
      const remind = assigned ?? reminderSession(live, (r) => takes(r, sender, 'request'));
      // With its revision: a task back from "later" reads as new even if nobody looked while it was away.
      if (remind?.id === own.id) tasks.push(`${task.id}:${task.status}:${task.revision}`);
    }

    const pending: string[] = [];
    for (const tell of store.queuedRefsFor(user, ROUTING_LIMITS.queuedPerRecipient)) {
      const sender = senderOf(tell.fromSession);
      if (!sender || !accepts(sender, tell.kind)) continue;
      // Another person's request from before tasks is never brought back.
      if (tell.kind === 'request' && sender.user !== user) continue;
      if (reminderSession(live, (r) => takes(r, sender, tell.kind))?.id === own.id) pending.push(tell.id);
    }

    // Decisions this session has shown its person, still unanswered, from someone they still take messages from.
    // Decisions outlive inbox reads. Stream their stable sequence order
    // into the digest so a long history doesn't build an array per probe.
    const decisionHash = createHash('sha256');
    let decisions = 0;
    for (const d of store.readPendingDecisions(own.id, asOf)) {
      const sender = senderOf(d.fromSession);
      if (!sender || !accepts(sender, 'decision') || !takes(own, sender, 'decision')) continue;
      decisionHash.update(d.id).update('\n');
      decisions++;
    }
    const decisionVersion = decisionHash.digest('hex');

    const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
    tasks.sort();
    pending.sort();
    return {
      unread, quiet, tasks: tasks.length, pending: pending.length, decisions,
      version: digest([last, unread, quiet, tasks, pending, decisionVersion]),
      // Only what waits for the person's review: mail coming and going leaves it alone.
      reviewVersion: digest([tasks, pending, decisionVersion]),
      mailSeq: mail,
      returnedSeq: returned,
    };
  };

  // Reading it does not mark the session alive: a hook may poll it without keeping a dead session online.
  app.get('/v1/sessions/:id/attention', (c) => c.json<AttentionResponse>(attentionFor(ownSession(c))));

  // Socket shutdown can finish before an awaited write or inbox wait resumes.
  // Signal these handlers before SQLite closes so they can finish without it.
  const stop = (): void => {
    stopping = true;
    clearInterval(sweep);
    bus.disconnectAll();
  };

  return { app, bus, stop };
}
