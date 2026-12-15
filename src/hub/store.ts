/**
 * The hub's storage: users, sessions, messages and who has read what, in one
 * SQLite file. Everything here is synchronous and does no authorization; the
 * HTTP layer in app.ts decides who may call what.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_POLICY, DisplayNameSchema, HUB_SENDER, PolicySchema, SessionPolicyOverridesSchema } from '../protocol.ts';
import type {
  InboxMessage, Invite, Message, MessageKind, Policy, RegisterSessionRequest, Role, SessionPolicyOverrides, TellKind, TellStatus,
  UpdateSessionRequest, User, Work,
} from '../protocol.ts';

// node:sqlite still announces itself as experimental on every start. Drop that one
// warning; every other warning prints as usual.
const defaultWarningListeners = process.listeners('warning');
process.removeAllListeners('warning');
process.on('warning', (warning) => {
  if (warning.name === 'ExperimentalWarning' && /SQLite/i.test(warning.message)) return;
  for (const listener of defaultWarningListeners) listener.call(process, warning);
});

/** A session as stored. `status` is added by the HTTP layer, which knows who is connected. */
export interface SessionRow {
  id: string;
  name: string;
  user: string;
  key: string;
  agent: string;
  repo: string | null;
  branch: string | null;
  dir: string | null;
  host: string | null;
  summary: string | null;
  /** What the session's branch is changing, as the session last reported it. */
  work: Work | null;
  createdAt: string;
  lastSeenAt: string;
  /** Set when the adapter said goodbye; cleared when it registers again. */
  closedAt: string | null;
}

export interface NewMessage {
  from: SessionRow;
  to: string;
  kind: MessageKind;
  body: string;
  replyTo: Message | null;
  recipients: SessionRow[];
  idempotencyKey?: string;
  /** An automatic answer or a hub notice. */
  auto?: boolean;
  /** Ids of the recipient sessions whose user lets a read-only copy answer this one. */
  autoAnswer?: Set<string>;
  /** Delivered by `tell` to a session the hub chose. */
  routed?: boolean;
}

/** A tell as stored. The body is kept only while the tell is queued. */
export interface TellRow {
  id: string;
  fromSession: string;
  fromName: string;
  fromUser: string;
  toUser: string;
  kind: TellKind;
  body: string | null;
  requestId: string | null;
  payloadHash: string;
  status: TellStatus;
  /** What the sender may see. */
  reason: string;
  /** What the recipient may see about why it is waiting. */
  ownerReason: string;
  sessionId: string | null;
  sessionName: string | null;
  messageId: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface NewTell {
  from: SessionRow;
  toUser: string;
  kind: TellKind;
  body: string;
  requestId: string | null;
  payloadHash: string;
  reason: string;
  ownerReason: string;
  expiresAt: string;
}

/** One direct message between the sending session and a candidate, for the matcher. */
export interface ExchangeRow {
  sessionId: string;
  body: string;
  at: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  name         TEXT PRIMARY KEY,
  display_name TEXT,
  token_hash   TEXT NOT NULL UNIQUE,
  created_at   TEXT NOT NULL,
  revoked_at   TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL UNIQUE,
  user         TEXT NOT NULL REFERENCES users(name),
  key          TEXT NOT NULL,
  agent        TEXT NOT NULL,
  repo         TEXT,
  branch       TEXT,
  dir          TEXT,
  host         TEXT,
  summary      TEXT,
  work         TEXT,
  created_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  closed_at    TEXT,
  UNIQUE (user, key)
);
CREATE TABLE IF NOT EXISTS messages (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  id           TEXT NOT NULL UNIQUE,
  thread       TEXT NOT NULL,
  reply_to     TEXT,
  from_session TEXT NOT NULL,
  from_name    TEXT NOT NULL,
  from_user    TEXT NOT NULL,
  from_agent   TEXT NOT NULL,
  to_addr      TEXT NOT NULL,
  kind         TEXT NOT NULL,
  body         TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  idem_key     TEXT
);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread, seq);
CREATE UNIQUE INDEX IF NOT EXISTS messages_idem ON messages(from_session, idem_key) WHERE idem_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS deliveries (
  session_id   TEXT NOT NULL,
  message_seq  INTEGER NOT NULL,
  read_at      TEXT,
  PRIMARY KEY (session_id, message_seq)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS deliveries_unread ON deliveries(session_id, message_seq) WHERE read_at IS NULL;
`;

/**
 * A session's stored settings. A damaged row fails closed: no messages,
 * requests or automatic answers from other people, because the account
 * policy may allow more than the session did.
 */
export const DAMAGED_OVERRIDES: SessionPolicyOverrides = Object.freeze({
  receiveFrom: [], receiveRequestsFrom: [], autoAnswer: { enabled: false, from: [] },
});

/** Equal as JSON values: object keys in any order, undefined members ignored. */
export function sameValue(a: unknown, b: unknown): boolean {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).sort(([x], [y]) => (x < y ? -1 : 1))
        .map(([k, v]) => [k, canonical(v)]));
    }
    return value;
  };
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function parseOverrides(text: string): SessionPolicyOverrides {
  try {
    return SessionPolicyOverridesSchema.parse(JSON.parse(text));
  } catch {
    return { ...DAMAGED_OVERRIDES };
  }
}

const USER_COLUMNS = 'name, display_name AS displayName, created_at AS createdAt, role';

const INVITE_SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS invites (
  id          TEXT PRIMARY KEY,
  code_hash   TEXT NOT NULL UNIQUE,
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  name        TEXT,
  used_at     TEXT,
  used_by     TEXT,
  revoked_at  TEXT
);
`;
const INVITE_COLUMNS = 'id, created_by, created_at, expires_at, name, used_at, used_by, revoked_at';

interface InviteRecord {
  id: string;
  created_by: string;
  created_at: string;
  expires_at: string;
  name: string | null;
  used_at: string | null;
  used_by: string | null;
  revoked_at: string | null;
}

/** Hub-wide settings kept in the database, so they survive a restart. */
export type SettingKey = 'workspace' | 'shareWork';
type InviteCode = `ci_${string}`;

const SESSION_COLUMNS = `id, name, user, key, agent, repo, branch, dir, host, summary, work,
  created_at AS createdAt, last_seen_at AS lastSeenAt, closed_at AS closedAt`;

const MESSAGE_COLUMNS = `m.seq, m.id, m.thread, m.reply_to, m.from_session, m.from_name, m.from_user,
  m.from_agent, m.to_addr, m.kind, m.body, m.auto, m.routed, m.created_at`;

/** SQL condition, taking the user's name twice: the user sent message `m`, or one of their sessions received it. */
const VISIBLE_TO_USER = `(m.from_user = ? OR EXISTS (
  SELECT 1 FROM deliveries d JOIN sessions s ON s.id = d.session_id
  WHERE d.message_seq = m.seq AND s.user = ?))`;

/** SQL condition, taking the session id twice: the session sent message `m`, or received it. */
const VISIBLE_TO_SESSION = `(m.from_session = ? OR EXISTS (
  SELECT 1 FROM deliveries d WHERE d.message_seq = m.seq AND d.session_id = ?))`;

interface MessageRecord {
  seq: number;
  id: string;
  thread: string;
  reply_to: string | null;
  from_session: string;
  from_name: string;
  from_user: string;
  from_agent: string;
  to_addr: string;
  kind: string;
  body: string;
  auto: number | null;
  routed?: number | null;
  created_at: string;
  read_at?: string | null;
  auto_answer?: number | null;
}

function toMessage(r: MessageRecord): Message {
  return {
    id: r.id,
    seq: r.seq,
    thread: r.thread,
    replyTo: r.reply_to,
    from: { id: r.from_session, name: r.from_name, user: r.from_user, agent: r.from_agent },
    to: r.to_addr,
    kind: r.kind as MessageKind,
    body: r.body,
    auto: r.auto === 1,
    ...(r.routed === 1 ? { routed: true } : {}),
    createdAt: r.created_at,
  };
}

/** Most of one session's newest messages, each way, that the matcher's history is drawn from. */
const EXCHANGE_SCAN = 500;

const TELL_SCHEMA = `
CREATE TABLE IF NOT EXISTS tells (
  id            TEXT PRIMARY KEY,
  from_session  TEXT NOT NULL,
  from_name     TEXT NOT NULL,
  from_user     TEXT NOT NULL,
  to_user       TEXT NOT NULL,
  kind          TEXT NOT NULL,
  body          TEXT,
  request_id    TEXT,
  payload_hash  TEXT NOT NULL,
  status        TEXT NOT NULL,
  reason        TEXT NOT NULL,
  owner_reason  TEXT NOT NULL,
  session_id    TEXT,
  session_name  TEXT,
  message_id    TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS tells_request ON tells(from_session, request_id) WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tells_queue ON tells(to_user, status, created_at);
CREATE INDEX IF NOT EXISTS tells_from ON tells(from_user, created_at);
CREATE INDEX IF NOT EXISTS tells_expiry ON tells(expires_at) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS messages_from ON messages(from_session, seq);
CREATE TABLE IF NOT EXISTS routing_defaults (
  user        TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL
);
`;

const TELL_COLUMNS = `id, from_session AS fromSession, from_name AS fromName, from_user AS fromUser, to_user AS toUser, kind, body,
  request_id AS requestId, payload_hash AS payloadHash, status, reason, owner_reason AS ownerReason, session_id AS sessionId,
  session_name AS sessionName, message_id AS messageId, created_at AS createdAt, updated_at AS updatedAt, expires_at AS expiresAt`;

const ID_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

export function randomId(prefix: string, length = 12): string {
  const bytes = randomBytes(length);
  let out = '';
  for (const b of bytes) out += ID_ALPHABET[b % ID_ALPHABET.length];
  return `${prefix}_${out}`;
}

export function newToken(kind: 'u' | 'a'): string {
  return `comms_${kind}_${randomBytes(24).toString('base64url')}`;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function tokensEqual(a: string, b: string): boolean {
  const ha = Buffer.from(hashToken(a), 'hex');
  const hb = Buffer.from(hashToken(b), 'hex');
  return timingSafeEqual(ha, hb);
}

/** Turn free text (a repo name, a directory) into a valid session label, or null if nothing usable is left. */
export function toLabel(text: string | null | undefined): string | null {
  if (!text) return null;
  const last = text.replace(/\.git$/, '').split('/').filter(Boolean).pop() ?? '';
  const label = last
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 40)
    .replace(/[^a-z0-9]+$/, '');
  return label || null;
}

export class Store {
  readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(path: string, options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    // Hubs created before work context lack the column.
    const has = (table: string, column: string) =>
      (this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);
    if (!has('sessions', 'work')) this.db.exec('ALTER TABLE sessions ADD COLUMN work TEXT');
    // Hubs created before policies and automatic answers.
    if (!has('messages', 'auto')) this.db.exec('ALTER TABLE messages ADD COLUMN auto INTEGER NOT NULL DEFAULT 0');
    if (!has('deliveries', 'auto_answer')) this.db.exec('ALTER TABLE deliveries ADD COLUMN auto_answer INTEGER NOT NULL DEFAULT 0');
    this.db.exec('CREATE TABLE IF NOT EXISTS policies (user TEXT PRIMARY KEY REFERENCES users(name), policy TEXT NOT NULL)');
    this.db.exec('CREATE TABLE IF NOT EXISTS session_policies (session_id TEXT PRIMARY KEY REFERENCES sessions(id), overrides TEXT NOT NULL)');
    // Hubs created before invites.
    if (!has('users', 'role')) this.db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member'");
    this.db.exec(INVITE_SCHEMA);
    // Hubs created before routing.
    if (!has('messages', 'routed')) this.db.exec('ALTER TABLE messages ADD COLUMN routed INTEGER NOT NULL DEFAULT 0');
    this.db.exec(TELL_SCHEMA);
  }

  // -- hub settings ----------------------------------------------------------

  getSetting(key: SettingKey): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setSetting(key: SettingKey, value: string | null): void {
    if (value === null) this.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    else this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  // -- invites ---------------------------------------------------------------

  /** A single-use invite. The code is returned once; only its hash is kept. */
  createInvite(createdBy: string, options: { name?: string | null; expiresInSeconds: number }): { invite: Invite; code: InviteCode } {
    const code = `ci_${randomBytes(32).toString('base64url')}` as InviteCode;
    const id = 'inv_' + randomBytes(8).toString('hex');
    const created = this.now();
    const expires = new Date(created.getTime() + options.expiresInSeconds * 1000);
    this.db
      .prepare('INSERT INTO invites (id, code_hash, created_by, created_at, expires_at, name) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, hashToken(code), createdBy, created.toISOString(), expires.toISOString(), options.name ?? null);
    return { invite: this.getInvite(id)!, code };
  }

  getInvite(id: string): Invite | null {
    const row = this.db.prepare(`SELECT ${INVITE_COLUMNS} FROM invites WHERE id = ?`).get(id) as InviteRecord | undefined;
    return row ? this.invite(row) : null;
  }

  /** Every invite, or the ones one person issued, newest first. */
  listInvites(createdBy?: string): Invite[] {
    const rows = (createdBy === undefined
      ? this.db.prepare(`SELECT ${INVITE_COLUMNS} FROM invites ORDER BY created_at DESC, id`).all()
      : this.db.prepare(`SELECT ${INVITE_COLUMNS} FROM invites WHERE created_by = ? ORDER BY created_at DESC, id`).all(createdBy)
    ) as unknown as InviteRecord[];
    return rows.map((row) => this.invite(row));
  }

  /** Revokes a pending invite. False when there is none, or it was already used, revoked or expired. */
  revokeInvite(id: string): boolean {
    const invite = this.getInvite(id);
    if (!invite || invite.status !== 'pending') return false;
    return this.db.prepare('UPDATE invites SET revoked_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL')
      .run(this.timestamp(), id).changes > 0;
  }

  /** The pending invite for a code, without using it. */
  pendingInvite(code: string): Invite | null {
    const row = this.db.prepare(`SELECT ${INVITE_COLUMNS} FROM invites WHERE code_hash = ?`).get(hashToken(code)) as InviteRecord | undefined;
    const invite = row ? this.invite(row) : null;
    return invite?.status === 'pending' ? invite : null;
  }

  /**
   * Uses an invite to create the account, in one transaction: either the
   * person gets the account and the invite is spent, or neither happens.
   */
  redeemInvite(code: string, name: string, displayName: string | null):
    | { ok: true; user: User; token: string }
    | { ok: false; reason: 'invalid' | 'name_taken' | 'name_mismatch' } {
    return this.transaction(() => {
      const invite = this.pendingInvite(code);
      if (!invite) return { ok: false, reason: 'invalid' } as const;
      if (invite.name && invite.name !== name) return { ok: false, reason: 'name_mismatch' } as const;
      const created = this.createUserIn(name, displayName, 'member');
      if (!created) return { ok: false, reason: 'name_taken' } as const;
      this.db.prepare('UPDATE invites SET used_at = ?, used_by = ? WHERE id = ?').run(this.timestamp(), name, invite.id);
      return { ok: true, ...created } as const;
    });
  }

  private invite(row: InviteRecord): Invite {
    const status = row.used_at ? 'used' : row.revoked_at ? 'revoked'
      : Date.parse(row.expires_at) <= this.now().getTime() ? 'expired' : 'pending';
    return {
      id: row.id, createdBy: row.created_by, createdAt: row.created_at, expiresAt: row.expires_at,
      name: row.name, status, usedBy: row.used_by,
    };
  }

  // -- policies --------------------------------------------------------------

  getPolicy(user: string): Policy {
    const row = this.db.prepare('SELECT policy FROM policies WHERE user = ?').get(user) as { policy: string } | undefined;
    if (!row) return DEFAULT_POLICY;
    try {
      return PolicySchema.parse(JSON.parse(row.policy));
    } catch {
      // A damaged policy fails closed: the person may have allowed far less than the default.
      return { ...DEFAULT_POLICY, ...DAMAGED_OVERRIDES } as Policy;
    }
  }

  setPolicy(user: string, policy: Policy): Policy {
    this.db
      .prepare('INSERT INTO policies (user, policy) VALUES (?, ?) ON CONFLICT(user) DO UPDATE SET policy = excluded.policy')
      .run(user, JSON.stringify(policy));
    return this.getPolicy(user);
  }

  /**
   * Saves only if the policy is still `expected`, checked and written in one
   * transaction, so an editor holding an old copy cannot undo a newer change.
   * Null when it changed meanwhile.
   */
  setPolicyIf(user: string, policy: Policy, expected: Policy): Policy | null {
    return this.transaction(() => (sameValue(this.getPolicy(user), expected) ? this.setPolicy(user, policy) : null));
  }

  /** A session's own settings over its user's policy. Empty when it has none. */
  getSessionOverrides(sessionId: string): SessionPolicyOverrides {
    const row = this.db.prepare('SELECT overrides FROM session_policies WHERE session_id = ?').get(sessionId) as { overrides: string } | undefined;
    return row ? parseOverrides(row.overrides) : {};
  }

  /** Replaces a session's overrides; {} removes them. */
  setSessionOverrides(sessionId: string, overrides: SessionPolicyOverrides): SessionPolicyOverrides {
    const clean = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined));
    if (!Object.keys(clean).length) this.db.prepare('DELETE FROM session_policies WHERE session_id = ?').run(sessionId);
    else {
      this.db
        .prepare('INSERT INTO session_policies (session_id, overrides) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET overrides = excluded.overrides')
        .run(sessionId, JSON.stringify(clean));
    }
    return this.getSessionOverrides(sessionId);
  }

  /** setSessionOverrides, only if the session's settings are still `expected`. Null when they changed meanwhile. */
  setSessionOverridesIf(sessionId: string, overrides: SessionPolicyOverrides, expected: SessionPolicyOverrides): SessionPolicyOverrides | null {
    return this.transaction(() =>
      sameValue(this.getSessionOverrides(sessionId), expected) ? this.setSessionOverrides(sessionId, overrides) : null);
  }

  /** Every session of this user that has its own settings, by session ID. */
  userSessionOverrides(user: string): Record<string, SessionPolicyOverrides> {
    const rows = this.db
      .prepare('SELECT p.session_id AS id, p.overrides FROM session_policies p JOIN sessions s ON s.id = p.session_id WHERE s.user = ? ORDER BY s.name')
      .all(user) as { id: string; overrides: string }[];
    const result: Record<string, SessionPolicyOverrides> = {};
    for (const row of rows) {
      const overrides = parseOverrides(row.overrides);
      if (Object.keys(overrides).length) result[row.id] = overrides;
    }
    return result;
  }

  /** What applies to one session: its user's policy with the session's own settings on top. */
  sessionPolicy(session: { id: string; user: string }): Policy {
    return { ...this.getPolicy(session.user), ...this.getSessionOverrides(session.id) };
  }

  /** Whether this session has marked the message read: its agent or person has seen it. */
  isRead(sessionId: string, messageSeq: number): boolean {
    const row = this.db
      .prepare('SELECT read_at FROM deliveries WHERE session_id = ? AND message_seq = ?')
      .get(sessionId, messageSeq) as { read_at: string | null } | undefined;
    return row?.read_at != null;
  }

  /** Whether this session already sent a reply to the message back to `askerSessionId`. */
  hasReplied(sessionId: string, messageId: string, askerSessionId: string): boolean {
    return this.db
      .prepare(
        `SELECT 1 FROM messages m JOIN deliveries d ON d.message_seq = m.seq
         WHERE m.from_session = ? AND m.reply_to = ? AND m.kind = 'reply' AND d.session_id = ? LIMIT 1`,
      )
      .get(sessionId, messageId, askerSessionId) !== undefined;
  }

  /** Whether this session's copy of a message was marked for an automatic answer. */
  autoAnswerFor(sessionId: string, messageSeq: number): boolean {
    const row = this.db
      .prepare(`SELECT d.auto_answer FROM deliveries d JOIN messages m ON m.seq = d.message_seq
                WHERE d.session_id = ? AND d.message_seq = ? AND m.routed = 0`)
      .get(sessionId, messageSeq) as { auto_answer: number } | undefined;
    // A routed message is never answered automatically, whatever an older row says.
    return row?.auto_answer === 1;
  }

  /**
   * The hub's own sender, created on first use: a reserved user that can
   * never sign in or be listed, with one session. Null if a person already
   * holds the reserved name, in which case the hub sends no notices.
   */
  hubSender(): SessionRow | null {
    return this.transaction(() => {
      const user = this.db.prepare('SELECT token_hash FROM users WHERE name = ?').get(HUB_SENDER.user) as
        | { token_hash: string }
        | undefined;
      if (user && !user.token_hash.startsWith('system:')) return null;
      const at = this.timestamp();
      if (!user) {
        this.db
          .prepare('INSERT INTO users (name, display_name, token_hash, created_at, revoked_at) VALUES (?, ?, ?, ?, ?)')
          .run(HUB_SENDER.user, 'comms hub', 'system:' + randomBytes(16).toString('hex'), at, at);
      }
      const name = `${HUB_SENDER.user}/${HUB_SENDER.label}`;
      const existing = this.getSessionByName(name);
      if (existing) return existing;
      const id = randomId('s');
      this.db
        .prepare(
          `INSERT INTO sessions (id, name, user, key, agent, created_at, last_seen_at, closed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, name, HUB_SENDER.user, 'hub', HUB_SENDER.agent, at, at, at);
      return this.getSession(id);
    });
  }

  /** Forget every session's work context, for a hub that has stopped sharing it. */
  clearWork(): void {
    this.db.exec('UPDATE sessions SET work = NULL WHERE work IS NOT NULL');
  }

  private session(row: (Omit<SessionRow, 'work'> & { work: string | null }) | undefined): SessionRow | null {
    if (!row) return null;
    let work: Work | null = null;
    try {
      work = row.work ? (JSON.parse(row.work) as Work) : null;
    } catch {
      // A damaged value is the same as none.
    }
    return { ...row, work };
  }

  close(): void {
    this.db.close();
  }

  private timestamp(): string {
    return this.now().toISOString();
  }

  /** Runs fn atomically. Inside another transaction, it joins that one. */
  transaction<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // -- users ---------------------------------------------------------------

  /**
   * Returns null when the name has ever been used. A removed user's name
   * stays reserved: their sessions, mailboxes and history hang off it, and a
   * new person given the same name would inherit all of that.
   */
  createUser(name: string, displayName: string | null, role: Role = 'member'): { user: User; token: string } | null {
    return this.transaction(() => this.createUserIn(name, displayName, role));
  }

  /** createUser's body, for callers already inside a transaction. */
  private createUserIn(name: string, displayName: string | null, role: Role): { user: User; token: string } | null {
    // Every way in (HTTP, admin CLI, local mode) gets the same check: no invisible look-alikes.
    if (displayName !== null) {
      const checked = DisplayNameSchema.safeParse(displayName);
      if (!checked.success) throw new Error('a display name may not contain control or invisible characters');
      displayName = checked.data;
    }
    const token = newToken('u');
    if (this.db.prepare('SELECT 1 FROM users WHERE name = ?').get(name)) return null;
    this.db
      .prepare('INSERT INTO users (name, display_name, token_hash, created_at, role) VALUES (?, ?, ?, ?, ?)')
      .run(name, displayName, hashToken(token), this.timestamp(), role);
    return { user: this.getUser(name)!, token };
  }

  /** Whether a name was ever given out, removed users included. */
  nameTaken(name: string): boolean {
    return this.db.prepare('SELECT 1 FROM users WHERE name = ?').get(name) !== undefined;
  }

  /** Makes a current user an owner or a member. False when there is no such user. */
  setRole(name: string, role: Role): boolean {
    return this.db.prepare('UPDATE users SET role = ? WHERE name = ? AND revoked_at IS NULL').run(role, name).changes > 0;
  }

  getUser(name: string): User | null {
    const row = this.db
      .prepare('SELECT ' + USER_COLUMNS + ' FROM users WHERE name = ? AND revoked_at IS NULL')
      .get(name) as User | undefined;
    return row ?? null;
  }

  listUsers(): User[] {
    return this.db
      .prepare('SELECT ' + USER_COLUMNS + ' FROM users WHERE revoked_at IS NULL ORDER BY name')
      .all() as unknown as User[];
  }

  userByToken(token: string): User | null {
    const row = this.db
      .prepare(
        'SELECT ' + USER_COLUMNS + ' FROM users WHERE token_hash = ? AND revoked_at IS NULL',
      )
      .get(hashToken(token)) as User | undefined;
    return row ?? null;
  }

  /** Replaces the user's token. The old one stops working at once. */
  rotateToken(name: string): string | null {
    const token = newToken('u');
    const result = this.db
      .prepare('UPDATE users SET token_hash = ? WHERE name = ? AND revoked_at IS NULL')
      .run(hashToken(token), name);
    return result.changes > 0 ? token : null;
  }

  /** Ends the user's access and closes their sessions. Their messages stay in the log. */
  revokeUser(name: string): boolean {
    return this.transaction(() => {
      const at = this.timestamp();
      const result = this.db.prepare('UPDATE users SET revoked_at = ? WHERE name = ? AND revoked_at IS NULL').run(at, name);
      if (result.changes === 0) return false;
      this.db.prepare('UPDATE sessions SET closed_at = ? WHERE user = ? AND closed_at IS NULL').run(at, name);
      // Nothing waits for, or from, someone who is gone.
      this.expireTellsOf(name);
      return true;
    });
  }

  // -- sessions ------------------------------------------------------------

  /** Creates the session, or returns the one this user already registered under the same key. */
  registerSession(user: string, req: RegisterSessionRequest): SessionRow {
    return this.transaction(() => {
      const at = this.timestamp();
      const existing = this.session(
        this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE user = ? AND key = ?`).get(user, req.key) as never,
      );
      if (existing) {
        const name = req.label && `${user}/${req.label}` !== existing.name ? this.freeName(user, req.label, existing.id) : existing.name;
        this.db
          .prepare(
            `UPDATE sessions SET name = ?, agent = ?, repo = ?, branch = ?, dir = ?, host = ?,
               summary = ?, work = CASE WHEN repo IS ? THEN work END, last_seen_at = ?, closed_at = NULL WHERE id = ?`,
          )
          .run(
            name,
            req.agent,
            req.repo === undefined ? existing.repo : req.repo,
            req.branch === undefined ? existing.branch : req.branch,
            req.dir === undefined ? existing.dir : req.dir,
            req.host === undefined ? existing.host : req.host,
            req.summary === undefined ? existing.summary : req.summary,
            // Work from one repository says nothing about another.
            req.repo === undefined ? existing.repo : req.repo,
            at,
            existing.id,
          );
        return this.getSession(existing.id)!;
      }
      const id = randomId('s');
      const label = req.label ?? toLabel(req.repo) ?? toLabel(req.dir) ?? toLabel(req.agent) ?? 'session';
      this.db
        .prepare(
          `INSERT INTO sessions (id, name, user, key, agent, repo, branch, dir, host, summary, created_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          this.freeName(user, label, id),
          user,
          req.key,
          req.agent,
          req.repo ?? null,
          req.branch ?? null,
          req.dir ?? null,
          req.host ?? null,
          req.summary ?? null,
          at,
          at,
        );
      return this.getSession(id)!;
    });
  }

  /** "<user>/<label>", with "-2", "-3", … appended until no other session has it. */
  private freeName(user: string, label: string, ownId: string): string {
    const taken = this.db.prepare('SELECT 1 FROM sessions WHERE name = ? AND id <> ?');
    for (let n = 1; ; n++) {
      const name = n === 1 ? `${user}/${label}` : `${user}/${label}-${n}`;
      if (!taken.get(name, ownId)) return name;
    }
  }

  getSession(id: string): SessionRow | null {
    return this.session(this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = ?`).get(id) as never);
  }

  getSessionByName(name: string): SessionRow | null {
    return this.session(this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE name = ?`).get(name) as never);
  }

  listSessions(filter: { user?: string } = {}): SessionRow[] {
    const rows = filter.user
      ? this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE user = ? ORDER BY last_seen_at DESC`).all(filter.user)
      : this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions ORDER BY last_seen_at DESC`).all();
    return rows.map((row) => this.session(row as never)!);
  }

  updateSession(id: string, patch: UpdateSessionRequest): SessionRow | null {
    return this.transaction(() => {
      const existing = this.getSession(id);
      if (!existing) return null;
      const name = patch.label ? this.freeName(existing.user, patch.label, id) : existing.name;
      this.db
        .prepare('UPDATE sessions SET name = ?, repo = ?, branch = ?, dir = ?, summary = ?, work = ?, last_seen_at = ? WHERE id = ?')
        .run(
          name,
          patch.repo === undefined ? existing.repo : patch.repo,
          patch.branch === undefined ? existing.branch : patch.branch,
          patch.dir === undefined ? existing.dir : patch.dir,
          patch.summary === undefined ? existing.summary : patch.summary,
          patch.work !== undefined
            ? patch.work && JSON.stringify(patch.work)
            : patch.repo !== undefined && patch.repo !== existing.repo
              ? null // work from one repository says nothing about another
              : existing.work && JSON.stringify(existing.work),
          this.timestamp(),
          id,
        );
      return this.getSession(id);
    });
  }

  /** Forgets one session's work context, until the session reports it again. */
  clearSessionWork(id: string): void {
    this.db.prepare('UPDATE sessions SET work = NULL WHERE id = ? AND work IS NOT NULL').run(id);
  }

  /** Records that the session is alive. A closed session stays closed until it registers again. */
  touchSession(id: string): void {
    this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(this.timestamp(), id);
  }

  closeSession(id: string): void {
    this.db.prepare('UPDATE sessions SET closed_at = ? WHERE id = ? AND closed_at IS NULL').run(this.timestamp(), id);
  }

  // -- messages ------------------------------------------------------------

  addMessage(input: NewMessage): Message {
    return this.transaction(() => {
      const id = randomId('m');
      const thread = input.replyTo ? input.replyTo.thread : id;
      const createdAt = this.timestamp();
      const result = this.db
        .prepare(
          `INSERT INTO messages (id, thread, reply_to, from_session, from_name, from_user, from_agent, to_addr, kind, body, auto, routed, created_at, idem_key)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          thread,
          input.replyTo?.id ?? null,
          input.from.id,
          input.from.name,
          input.from.user,
          input.from.agent,
          input.to,
          input.kind,
          input.body,
          input.auto ? 1 : 0,
          input.routed ? 1 : 0,
          createdAt,
          input.idempotencyKey ?? null,
        );
      const seq = Number(result.lastInsertRowid);
      const deliver = this.db.prepare('INSERT OR IGNORE INTO deliveries (session_id, message_seq, auto_answer) VALUES (?, ?, ?)');
      for (const recipient of input.recipients) deliver.run(recipient.id, seq, input.autoAnswer?.has(recipient.id) ? 1 : 0);
      return {
        id,
        seq,
        thread,
        replyTo: input.replyTo?.id ?? null,
        from: { id: input.from.id, name: input.from.name, user: input.from.user, agent: input.from.agent },
        to: input.to,
        kind: input.kind,
        body: input.body,
        auto: input.auto === true,
        ...(input.routed ? { routed: true } : {}),
        createdAt,
      };
    });
  }

  getMessage(id: string): Message | null {
    const row = this.db.prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.id = ?`).get(id) as
      | MessageRecord
      | undefined;
    return row ? toMessage(row) : null;
  }

  /** The message this session already sent under the key, if any. */
  messageByIdempotencyKey(sessionId: string, key: string): Message | null {
    const row = this.db
      .prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.from_session = ? AND m.idem_key = ?`)
      .get(sessionId, key) as MessageRecord | undefined;
    return row ? toMessage(row) : null;
  }

  /** Messages addressed to the session, oldest first. */
  inbox(sessionId: string, query: { unread: boolean; after: number; limit: number }): InboxMessage[] {
    const rows = this.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS}, d.read_at, d.auto_answer FROM deliveries d JOIN messages m ON m.seq = d.message_seq
         WHERE d.session_id = ? AND d.message_seq > ? ${query.unread ? 'AND d.read_at IS NULL' : ''}
         ORDER BY d.message_seq LIMIT ?`,
      )
      .all(sessionId, query.after, query.limit) as unknown as MessageRecord[];
    return rows.map((r) => ({ ...toMessage(r), readAt: r.read_at ?? null, autoAnswer: r.auto_answer === 1 && (r.routed ?? 0) === 0 }));
  }

  unreadCount(sessionId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM deliveries WHERE session_id = ? AND read_at IS NULL')
      .get(sessionId) as { n: number };
    return Number(row.n);
  }

  /** Marks messages read for one session. Returns how many changed. */
  ack(sessionId: string, target: { ids?: string[]; upTo?: number }): number {
    return this.transaction(() => {
      const at = this.timestamp();
      let changed = 0;
      if (target.upTo !== undefined) {
        changed += Number(
          this.db
            .prepare('UPDATE deliveries SET read_at = ? WHERE session_id = ? AND message_seq <= ? AND read_at IS NULL')
            .run(at, sessionId, target.upTo).changes,
        );
      }
      if (target.ids?.length) {
        const one = this.db.prepare(
          `UPDATE deliveries SET read_at = ? WHERE session_id = ? AND read_at IS NULL
             AND message_seq = (SELECT seq FROM messages WHERE id = ?)`,
        );
        for (const id of target.ids) changed += Number(one.run(at, sessionId, id).changes);
      }
      return changed;
    });
  }

  /**
   * The messages of a thread that one of the user's sessions sent or
   * received, oldest first. Being part of a thread does not show the rest of
   * it: a reply sent to someone else stays between those two.
   */
  threadFor(user: string, threadId: string): Message[] {
    const rows = this.db
      .prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.thread = ? AND ${VISIBLE_TO_USER} ORDER BY m.seq`)
      .all(threadId, user, user) as unknown as MessageRecord[];
    return rows.map(toMessage);
  }

  /** Full audit view, available only to the admin. */
  auditThread(threadId: string): Message[] {
    const rows = this.db
      .prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.thread = ? ORDER BY m.seq`)
      .all(threadId) as unknown as MessageRecord[];
    return rows.map(toMessage);
  }

  /** A thread as one session saw it: only the messages it sent or received. */
  sessionThread(sessionId: string, threadId: string): Message[] {
    const rows = this.db
      .prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.thread = ? AND ${VISIBLE_TO_SESSION} ORDER BY m.seq`)
      .all(threadId, sessionId, sessionId) as unknown as MessageRecord[];
    return rows.map(toMessage);
  }

  /** True when this session sent or received this message. */
  sessionCanSee(sessionId: string, messageId: string): boolean {
    return this.db.prepare(`SELECT 1 FROM messages m WHERE m.id = ? AND ${VISIBLE_TO_SESSION}`).get(messageId, sessionId, sessionId) !== undefined;
  }

  /** True when one of the user's sessions sent or received this message. */
  userCanSee(user: string, messageId: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 FROM messages m WHERE m.id = ? AND ${VISIBLE_TO_USER}`)
      .get(messageId, user, user);
    return row !== undefined;
  }

  /** Every message, oldest first: the audit log. */
  allMessages(query: { after: number; limit: number }): Message[] {
    const rows = this.db
      .prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.seq > ? ORDER BY m.seq LIMIT ?`)
      .all(query.after, query.limit) as unknown as MessageRecord[];
    return rows.map(toMessage);
  }

  /** The newest messages, oldest first. */
  recentMessages(limit: number): Message[] {
    const rows = this.db
      .prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages m ORDER BY m.seq DESC LIMIT ?`)
      .all(limit) as unknown as MessageRecord[];
    return rows.map(toMessage).reverse();
  }

  /** The newest messages that one of the user's sessions sent or received, oldest first. */
  userMessages(user: string, limit: number): Message[] {
    const rows = this.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE ${VISIBLE_TO_USER} ORDER BY m.seq DESC LIMIT ?`,
      )
      .all(user, user, limit) as unknown as MessageRecord[];
    return rows.map(toMessage).reverse();
  }

  /** Which sessions a message was delivered to. */
  recipientsOf(seq: number): string[] {
    const rows = this.db.prepare('SELECT session_id FROM deliveries WHERE message_seq = ?').all(seq) as unknown as {
      session_id: string;
    }[];
    return rows.map((r) => r.session_id);
  }

  // -- tells -----------------------------------------------------------------

  createTell(input: NewTell): TellRow {
    const id = randomId('t');
    const at = this.timestamp();
    this.db
      .prepare(
        `INSERT INTO tells (id, from_session, from_name, from_user, to_user, kind, body, request_id, payload_hash, status,
           reason, owner_reason, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`,
      )
      .run(
        id, input.from.id, input.from.name, input.from.user, input.toUser, input.kind, input.body, input.requestId,
        input.payloadHash, input.reason, input.ownerReason, at, at, input.expiresAt,
      );
    return this.getTell(id)!;
  }

  getTell(id: string): TellRow | null {
    return (this.db.prepare(`SELECT ${TELL_COLUMNS} FROM tells WHERE id = ?`).get(id) as TellRow | undefined) ?? null;
  }

  tellByRequest(fromSession: string, requestId: string): TellRow | null {
    return (this.db.prepare(`SELECT ${TELL_COLUMNS} FROM tells WHERE from_session = ? AND request_id = ?`)
      .get(fromSession, requestId) as TellRow | undefined) ?? null;
  }

  /** Tells sent by a user, or by one of their sessions, newest first. */
  tellsFrom(filter: { user: string; session?: string }, limit: number): TellRow[] {
    return (filter.session
      ? this.db.prepare(`SELECT ${TELL_COLUMNS} FROM tells WHERE from_user = ? AND from_session = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
        .all(filter.user, filter.session, limit)
      : this.db.prepare(`SELECT ${TELL_COLUMNS} FROM tells WHERE from_user = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
        .all(filter.user, limit)) as unknown as TellRow[];
  }

  /** Marks queued tells past their time as expired and drops their bodies. */
  expireTells(): void {
    this.db
      .prepare(`UPDATE tells SET status = 'expired', body = NULL, reason = 'not delivered in time', updated_at = ?
                WHERE status = 'queued' AND expires_at <= ?`)
      .run(this.timestamp(), this.timestamp());
  }

  /** Queued tells for a person, oldest first. */
  queuedFor(user: string, limit: number): TellRow[] {
    return this.db
      .prepare(`SELECT ${TELL_COLUMNS} FROM tells WHERE to_user = ? AND status = 'queued' AND expires_at > ? ORDER BY created_at, rowid LIMIT ?`)
      .all(user, this.timestamp(), limit) as unknown as TellRow[];
  }

  countQueued(toUser: string, fromUser?: string): number {
    const row = (fromUser
      ? this.db.prepare(`SELECT COUNT(*) AS n FROM tells WHERE to_user = ? AND from_user = ? AND status = 'queued' AND expires_at > ?`)
        .get(toUser, fromUser, this.timestamp())
      : this.db.prepare(`SELECT COUNT(*) AS n FROM tells WHERE to_user = ? AND status = 'queued' AND expires_at > ?`)
        .get(toUser, this.timestamp())) as { n: number };
    return Number(row.n);
  }

  /**
   * Delivers a tell: records it as delivered and creates its message, in one
   * transaction. `from` 'new' stores a tell that never queued; 'queued' claims
   * a queued one, and returns null when it is no longer queued (delivered,
   * dismissed or expired by someone else first), so nothing goes twice.
   */
  deliverTell(
    tell: { id: string } | NewTell,
    to: SessionRow,
    reason: string,
    message: (tellId: string) => NewMessage,
  ): { tell: TellRow; message: Message } | null {
    return this.transaction(() => {
      const id = 'id' in tell ? tell.id : this.createTell(tell).id;
      const at = this.timestamp();
      const claimed = this.db
        .prepare(`UPDATE tells SET status = 'delivered', body = NULL, reason = ?, session_id = ?, session_name = ?, updated_at = ?
                  WHERE id = ? AND status = 'queued' AND to_user = ? AND expires_at > ?`)
        .run(reason, to.id, to.name, at, id, to.user, at);
      if (Number(claimed.changes) !== 1) {
        // A tell made just now must not be left queued behind a failed claim: undo it all.
        if (!('id' in tell)) throw new Error('could not deliver a new tell');
        return null;
      }
      const sent = this.addMessage(message(id));
      this.db.prepare('UPDATE tells SET message_id = ? WHERE id = ?').run(sent.id, id);
      return { tell: this.getTell(id)!, message: sent };
    });
  }

  /** Dismisses a queued tell for its recipient. Null when it is not theirs or no longer queued. */
  dismissTell(id: string, owner: string): TellRow | null {
    const changed = this.db
      .prepare(`UPDATE tells SET status = 'dismissed', body = NULL, reason = 'not delivered', updated_at = ?
                WHERE id = ? AND to_user = ? AND status = 'queued' AND expires_at > ?`)
      .run(this.timestamp(), id, owner, this.timestamp());
    return Number(changed.changes) === 1 ? this.getTell(id) : null;
  }

  /** Updates why a queued tell is waiting, as its recipient sees it. */
  setTellOwnerReason(id: string, ownerReason: string): void {
    this.db.prepare(`UPDATE tells SET owner_reason = ? WHERE id = ? AND status = 'queued' AND owner_reason != ?`)
      .run(ownerReason, id, ownerReason);
  }

  /** Forgets finished tells (delivered, dismissed or expired) older than `days`. Their messages stay. */
  pruneTells(days: number): void {
    const cutoff = new Date(this.now().getTime() - days * 86_400_000).toISOString();
    this.db.prepare(`DELETE FROM tells WHERE status != 'queued' AND updated_at < ?`).run(cutoff);
  }

  /** Expires every queued tell from or to a removed user, and drops the bodies. */
  expireTellsOf(user: string): void {
    this.db
      .prepare(`UPDATE tells SET status = 'expired', body = NULL, reason = 'not delivered', updated_at = ?
                WHERE status = 'queued' AND (from_user = ? OR to_user = ?)`)
      .run(this.timestamp(), user, user);
  }

  getRoutingDefault(user: string): string | null {
    const row = this.db.prepare('SELECT session_id FROM routing_defaults WHERE user = ?').get(user) as { session_id: string } | undefined;
    return row?.session_id ?? null;
  }

  setRoutingDefault(user: string, sessionId: string | null): void {
    if (sessionId === null) this.db.prepare('DELETE FROM routing_defaults WHERE user = ?').run(user);
    else {
      this.db
        .prepare('INSERT INTO routing_defaults (user, session_id) VALUES (?, ?) ON CONFLICT(user) DO UPDATE SET session_id = excluded.session_id')
        .run(user, sessionId);
    }
  }

  /**
   * Direct messages between one session and any of the given sessions, both
   * ways, newest first. Broadcasts are left out: they were not an exchange.
   */
  exchanges(sessionId: string, others: string[], limit: number, chars: number): ExchangeRow[] {
    if (others.length === 0) return [];
    const marks = others.map(() => '?').join(', ');
    // Each side reads at most EXCHANGE_SCAN of the session's newest messages, through an index,
    // so the cost does not grow with the hub's history or with broadcasts to the session.
    const direct = `m.to_addr != '*' AND (m.to_addr NOT LIKE '@%' OR m.routed = 1)`;
    const sent = this.db
      .prepare(
        `SELECT d.session_id AS sessionId, substr(m.body, 1, ?) AS body, m.created_at AS at, m.seq AS seq
         FROM (SELECT * FROM messages WHERE from_session = ? ORDER BY seq DESC LIMIT ${EXCHANGE_SCAN}) m
         JOIN deliveries d ON d.message_seq = m.seq AND d.session_id IN (${marks})
         WHERE ${direct}`,
      )
      .all(chars, sessionId, ...others) as unknown as (ExchangeRow & { seq: number })[];
    const received = this.db
      .prepare(
        `SELECT m.from_session AS sessionId, substr(m.body, 1, ?) AS body, m.created_at AS at, m.seq AS seq
         FROM (SELECT message_seq FROM deliveries WHERE session_id = ? ORDER BY message_seq DESC LIMIT ${EXCHANGE_SCAN}) d
         JOIN messages m ON m.seq = d.message_seq
         WHERE m.from_session IN (${marks}) AND ${direct}`,
      )
      .all(chars, sessionId, ...others) as unknown as (ExchangeRow & { seq: number })[];
    return [...sent, ...received]
      .sort((a, b) => b.seq - a.seq)
      .slice(0, limit)
      .map((r) => ({ sessionId: r.sessionId, body: r.body, at: r.at }));
  }
}
