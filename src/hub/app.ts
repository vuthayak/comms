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
} from '../protocol.ts';
import { Bus } from './bus.ts';
import { dashboardAssets } from './dashboard.ts';
import { findSessions } from './find.ts';
import { overlapNotices } from './overlap.ts';
import { chooseRoute, resolvePerson } from './route.ts';
import type { RouteInput } from './route.ts';
import type { NewTell, SessionRow, Store, TellRow } from './store.ts';
import { tokensEqual } from './store.ts';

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
};

const isLoopbackUrl = (url: string): boolean => /^https?:\/\/(127\.\d+\.\d+\.\d+|localhost|\[::1\])(:\d+)?\/?$/i.test(url);

export class HubError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

type Env = { Variables: { user: User; token: string } };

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

  async function body<S extends z.ZodType>(c: Context, schema: S): Promise<z.infer<S>> {
    if (Number(c.req.header('content-length') ?? 0) > MAX_BODY_BYTES) throw new HubError('invalid_request', 'the request body is too large');
    let text: string;
    try {
      text = await c.req.text();
    } catch {
      throw new HubError('invalid_request', 'the request body could not be read');
    }
    if (Buffer.byteLength(text) > MAX_BODY_BYTES) throw new HubError('invalid_request', 'the request body is too large');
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
  const stillValid = (c: Context<Env>): boolean => store.userByToken(c.get('token'))?.name === c.get('user').name;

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
    c.json<HealthResponse>({ ok: true, name: 'comms-hub', version, protocol: PROTOCOL_VERSION, features: { shareWork } }),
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
    return c.json<MeResponse>({ user, ...(c.req.query('pending') === '1' && { pending: store.countQueued(user.name) }) });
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
    const { overrides, expected } = await body(c, SetSessionPolicyRequestSchema);
    const saved = expected === undefined ? store.setSessionOverrides(row.id, overrides) : store.setSessionOverridesIf(row.id, overrides, expected);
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
    return c.json<HeartbeatResponse>({
      session: toSession(store.getSession(own.id)!),
      unread: store.unreadCount(own.id),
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

  /** Why `session` may not answer `question` automatically now, or null if it may. Checked again at send time. */
  const autoReplyProblem = (session: SessionRow, question: Message): { code: NonNullable<AutoCheckResponse['code']>; reason: string } | null => {
    if (!store.autoAnswerFor(session.id, question.seq)) return { code: 'not_marked', reason: 'this question was not marked for an automatic answer' };
    if (!store.getUser(question.from.user)) return { code: 'asker_gone', reason: 'the person who asked no longer has access' };
    if (!autoAnswerable(session, question.from.user, question.kind, true)) {
      return { code: 'not_allowed', reason: 'automatic answers are no longer allowed for this question' };
    }
    if (question.routed) return { code: 'not_allowed', reason: 'a message routed by the hub is never answered automatically' };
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
    if (req.idempotencyKey) {
      const earlier = store.messageByIdempotencyKey(sender.id, req.idempotencyKey);
      if (earlier) {
        const recipients = store
          .recipientsOf(earlier.seq)
          .map((id) => store.getSession(id))
          .filter((r): r is SessionRow => r !== null);
        return c.json<SendMessageResponse>({ message: earlier, recipients: recipients.map(recipientInfo) });
      }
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
    const kind = req.kind ?? (replyTo ? 'reply' : 'note');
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
    const recipients = resolved.filter((r) => mayReceive(r, sender, kind, replyTo));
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
    const autoAnswer = new Set(req.auto ? [] : recipients.filter((r) => autoAnswerable(r, sender.user, kind, direct)).map((r) => r.id));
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
    });
    for (const r of recipients) {
      const item: InboxMessage = { ...message, readAt: null, autoAnswer: autoAnswer.has(r.id) };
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

  /** The routed message itself: from the sender's session, to the chosen session only, never answered automatically. */
  const routedMessage = (sender: SessionRow, to: SessionRow, kind: TellKind, text: string) => (tellId: string) => ({
    from: sender,
    to: '@' + to.name,
    kind,
    body: text,
    replyTo: null,
    recipients: [to],
    idempotencyKey: 'tell:' + tellId,
    routed: true,
  });

  const publishRouted = (to: SessionRow, message: Message): void => {
    bus.publish(to.id, { ...message, readAt: null, autoAnswer: false });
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
      if (!sender || !store.getUser(sender.user) || tell.body === null) {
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
    const payloadHash = createHash('sha256').update(JSON.stringify([req.person, kind, req.body])).digest('hex');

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
    if (!accountAccepts(toUser, sender, kind)) {
      throw new HubError('forbidden', `${toUser} does not accept ${kind === 'request' ? 'requests' : 'messages'} from ${sender.user}`);
    }
    touch(sender.id);
    store.expireTells();

    const { row, reason } = pickSession(toUser, sender, kind, req.body, false);
    const newTell: NewTell = {
      from: sender, toUser, kind, body: req.body, requestId: req.requestId ?? null, payloadHash,
      reason: waitingReason(toUser), ownerReason: reason,
      expiresAt: new Date(now().getTime() + ROUTING_LIMITS.queuedDays * 86_400_000).toISOString(),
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
    const { messageId } = await body(c, AutoCheckRequestSchema);
    const question = store.getMessage(messageId);
    if (!question || !store.recipientsOf(question.seq).includes(own.id)) throw new HubError('not_found', 'no such message in this inbox');
    const problem = autoReplyProblem(own, question);
    return c.json<AutoCheckResponse>(problem ? { allowed: false, ...problem } : { allowed: true });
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

  // Socket shutdown can finish before an awaited write or inbox wait resumes.
  // Signal these handlers before SQLite closes so they can finish without it.
  const stop = (): void => {
    stopping = true;
    clearInterval(sweep);
    bus.disconnectAll();
  };

  return { app, bus, stop };
}
