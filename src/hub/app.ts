/**
 * The hub's HTTP API. Routes, who may call them, and how a message finds its
 * recipients. docs/protocol.md describes the contract; src/protocol.ts holds
 * the shapes.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { z } from 'zod';
import {
  AckRequestSchema,
  CreateUserRequestSchema,
  EVENT_MESSAGE,
  EVENT_PING,
  LIMITS,
  LIST_WINDOW_MS,
  ONLINE_WINDOW_MS,
  PROTOCOL_VERSION,
  RegisterSessionRequestSchema,
  SendMessageRequestSchema,
  UpdateSessionRequestSchema,
} from '../protocol.ts';
import type {
  AckResponse,
  AuditResponse,
  CreateUserResponse,
  ErrorCode,
  ErrorResponse,
  HealthResponse,
  HeartbeatResponse,
  InboxMessage,
  InboxResponse,
  ListSessionsResponse,
  ListUsersResponse,
  MeResponse,
  Message,
  SendMessageResponse,
  Session,
  SessionResponse,
  ThreadResponse,
  User,
} from '../protocol.ts';
import { Bus } from './bus.ts';
import { dashboardAssets } from './dashboard.ts';
import type { SessionRow, Store } from './store.ts';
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
}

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

export class HubError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

type Env = { Variables: { user: User; token: string } };

export function createApp(options: AppOptions): { app: Hono<Env>; bus: Bus } {
  const { store, adminToken } = options;
  const now = options.now ?? (() => new Date());
  const version = options.version ?? '0.0.0';
  const pingMs = (options.pingSeconds ?? 25) * 1000;
  const bus = new Bus();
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
    let raw: unknown;
    try {
      raw = await c.req.json();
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
    c.json<HealthResponse>({ ok: true, name: 'comms-hub', version, protocol: PROTOCOL_VERSION }),
  );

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

  app.get('/v1/me', (c) => c.json<MeResponse>({ user: c.get('user') }));

  // -- sessions --------------------------------------------------------------

  app.post('/v1/sessions', async (c) => {
    const req = await body(c, RegisterSessionRequestSchema);
    const row = store.registerSession(c.get('user').name, req);
    return c.json<SessionResponse>({ session: toSession(row) });
  });

  app.get('/v1/sessions', (c) => {
    const all = ['1', 'true'].includes(c.req.query('all') ?? '');
    return c.json<ListSessionsResponse>({ sessions: listSessions(all, c.req.query('user') || undefined) });
  });

  app.get('/v1/sessions/:id', (c) => {
    const param = c.req.param('id');
    const row = store.getSession(param) ?? store.getSessionByName(decodeURIComponent(param));
    if (!row) throw new HubError('not_found', 'no such session');
    return c.json<SessionResponse>({ session: toSession(row) });
  });

  app.patch('/v1/sessions/:id', async (c) => {
    const own = ownSession(c);
    const patch = await body(c, UpdateSessionRequestSchema);
    const row = store.updateSession(own.id, patch)!;
    return c.json<SessionResponse>({ session: toSession(row) });
  });

  app.post('/v1/sessions/:id/heartbeat', (c) => {
    const own = ownSession(c);
    store.touchSession(own.id);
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
      if (!replyTo || !store.userCanSee(sender.user, replyTo.id)) {
        throw new HubError('not_found', 'no such message to reply to');
      }
    }
    const to = req.to ?? replyTo!.from.id;
    const recipients = resolve(to, sender);
    if (recipients.length === 0) {
      throw new HubError(
        'no_recipients',
        to === '*' ? 'no other session is online' : `${to} has no online session. Address one session by name to leave it a message.`,
      );
    }

    checkSendRate(sender.id);
    store.touchSession(sender.id);
    const message = store.addMessage({
      from: sender,
      to: req.to ?? replyTo!.from.name,
      kind: req.kind ?? (replyTo ? 'reply' : 'note'),
      body: req.body,
      replyTo,
      recipients,
      idempotencyKey: req.idempotencyKey,
    });
    const item: InboxMessage = { ...message, readAt: null };
    for (const r of recipients) bus.publish(r.id, item);

    return c.json<SendMessageResponse>(
      { message, recipients: recipients.map(recipientInfo) },
      201,
    );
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
    store.touchSession(own.id);

    let messages = store.inbox(own.id, { unread, after, limit });
    if (messages.length === 0 && wait > 0) {
      await bus.next(own.id, wait * 1000, c.req.raw.signal);
      if (!stillValid(c)) throw new HubError('unauthorized', 'unknown or revoked token');
      store.touchSession(own.id);
      messages = store.inbox(own.id, { unread, after, limit });
    }
    return c.json<InboxResponse>({ messages, cursor: messages.at(-1)?.seq ?? after });
  });

  app.post('/v1/sessions/:id/ack', async (c) => {
    const own = ownSession(c);
    const req = await body(c, AckRequestSchema);
    const acked = store.ack(own.id, req);
    store.touchSession(own.id);
    return c.json<AckResponse>({ acked, unread: store.unreadCount(own.id) });
  });

  /**
   * Server-sent events. First every unread message (after `after`, if given),
   * then each new one as it arrives. While the stream is open the session
   * counts as online.
   */
  app.get('/v1/sessions/:id/events', (c) => {
    const own = ownSession(c);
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
        store.touchSession(own.id);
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
          if (page.length < LIMITS.inboxPage) break;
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
        store.touchSession(own.id);
      }
    });
  });

  app.get('/v1/threads/:id', (c) => {
    const id = c.req.param('id');
    const user = c.get('user').name;
    const message = store.getMessage(id);
    // Same answer for "does not exist" and "not yours to see".
    if (!message || !store.userCanSee(user, message.id)) throw new HubError('not_found', 'no such thread');
    return c.json<ThreadResponse>({ messages: store.threadFor(user, message.thread) });
  });

  return { app, bus };
}
