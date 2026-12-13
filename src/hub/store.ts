/**
 * The hub's storage: users, sessions, messages and who has read what, in one
 * SQLite file. Everything here is synchronous and does no authorization; the
 * HTTP layer in app.ts decides who may call what.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { InboxMessage, Message, MessageKind, RegisterSessionRequest, UpdateSessionRequest, User } from '../protocol.ts';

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

const SESSION_COLUMNS = `id, name, user, key, agent, repo, branch, dir, host, summary,
  created_at AS createdAt, last_seen_at AS lastSeenAt, closed_at AS closedAt`;

const MESSAGE_COLUMNS = `m.seq, m.id, m.thread, m.reply_to, m.from_session, m.from_name, m.from_user,
  m.from_agent, m.to_addr, m.kind, m.body, m.created_at`;

/** SQL condition, taking the user's name twice: the user sent message `m`, or one of their sessions received it. */
const VISIBLE_TO_USER = `(m.from_user = ? OR EXISTS (
  SELECT 1 FROM deliveries d JOIN sessions s ON s.id = d.session_id
  WHERE d.message_seq = m.seq AND s.user = ?))`;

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
  created_at: string;
  read_at?: string | null;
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
    createdAt: r.created_at,
  };
}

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
  }

  close(): void {
    this.db.close();
  }

  private timestamp(): string {
    return this.now().toISOString();
  }

  private transaction<T>(fn: () => T): T {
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
  createUser(name: string, displayName: string | null): { user: User; token: string } | null {
    const token = newToken('u');
    return this.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM users WHERE name = ?').get(name)) return null;
      this.db
        .prepare('INSERT INTO users (name, display_name, token_hash, created_at) VALUES (?, ?, ?, ?)')
        .run(name, displayName, hashToken(token), this.timestamp());
      return { user: this.getUser(name)!, token };
    });
  }

  getUser(name: string): User | null {
    const row = this.db
      .prepare('SELECT name, display_name AS displayName, created_at AS createdAt FROM users WHERE name = ? AND revoked_at IS NULL')
      .get(name) as User | undefined;
    return row ?? null;
  }

  listUsers(): User[] {
    return this.db
      .prepare('SELECT name, display_name AS displayName, created_at AS createdAt FROM users WHERE revoked_at IS NULL ORDER BY name')
      .all() as unknown as User[];
  }

  userByToken(token: string): User | null {
    const row = this.db
      .prepare(
        'SELECT name, display_name AS displayName, created_at AS createdAt FROM users WHERE token_hash = ? AND revoked_at IS NULL',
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
      return true;
    });
  }

  // -- sessions ------------------------------------------------------------

  /** Creates the session, or returns the one this user already registered under the same key. */
  registerSession(user: string, req: RegisterSessionRequest): SessionRow {
    return this.transaction(() => {
      const at = this.timestamp();
      const existing = this.db
        .prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE user = ? AND key = ?`)
        .get(user, req.key) as SessionRow | undefined;
      if (existing) {
        const name = req.label && `${user}/${req.label}` !== existing.name ? this.freeName(user, req.label, existing.id) : existing.name;
        this.db
          .prepare(
            `UPDATE sessions SET name = ?, agent = ?, repo = ?, branch = ?, dir = ?, host = ?,
               summary = ?, last_seen_at = ?, closed_at = NULL WHERE id = ?`,
          )
          .run(
            name,
            req.agent,
            req.repo === undefined ? existing.repo : req.repo,
            req.branch === undefined ? existing.branch : req.branch,
            req.dir === undefined ? existing.dir : req.dir,
            req.host === undefined ? existing.host : req.host,
            req.summary === undefined ? existing.summary : req.summary,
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
    const row = this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = ?`).get(id) as SessionRow | undefined;
    return row ?? null;
  }

  getSessionByName(name: string): SessionRow | null {
    const row = this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE name = ?`).get(name) as
      | SessionRow
      | undefined;
    return row ?? null;
  }

  listSessions(filter: { user?: string } = {}): SessionRow[] {
    if (filter.user) {
      return this.db
        .prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE user = ? ORDER BY last_seen_at DESC`)
        .all(filter.user) as unknown as SessionRow[];
    }
    return this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions ORDER BY last_seen_at DESC`).all() as unknown as SessionRow[];
  }

  updateSession(id: string, patch: UpdateSessionRequest): SessionRow | null {
    return this.transaction(() => {
      const existing = this.getSession(id);
      if (!existing) return null;
      const name = patch.label ? this.freeName(existing.user, patch.label, id) : existing.name;
      this.db
        .prepare('UPDATE sessions SET name = ?, repo = ?, branch = ?, dir = ?, summary = ?, last_seen_at = ? WHERE id = ?')
        .run(
          name,
          patch.repo === undefined ? existing.repo : patch.repo,
          patch.branch === undefined ? existing.branch : patch.branch,
          patch.dir === undefined ? existing.dir : patch.dir,
          patch.summary === undefined ? existing.summary : patch.summary,
          this.timestamp(),
          id,
        );
      return this.getSession(id);
    });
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
          `INSERT INTO messages (id, thread, reply_to, from_session, from_name, from_user, from_agent, to_addr, kind, body, created_at, idem_key)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          createdAt,
          input.idempotencyKey ?? null,
        );
      const seq = Number(result.lastInsertRowid);
      const deliver = this.db.prepare('INSERT OR IGNORE INTO deliveries (session_id, message_seq) VALUES (?, ?)');
      for (const recipient of input.recipients) deliver.run(recipient.id, seq);
      return {
        id,
        seq,
        thread,
        replyTo: input.replyTo?.id ?? null,
        from: { id: input.from.id, name: input.from.name, user: input.from.user, agent: input.from.agent },
        to: input.to,
        kind: input.kind,
        body: input.body,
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
        `SELECT ${MESSAGE_COLUMNS}, d.read_at FROM deliveries d JOIN messages m ON m.seq = d.message_seq
         WHERE d.session_id = ? AND d.message_seq > ? ${query.unread ? 'AND d.read_at IS NULL' : ''}
         ORDER BY d.message_seq LIMIT ?`,
      )
      .all(sessionId, query.after, query.limit) as unknown as MessageRecord[];
    return rows.map((r) => ({ ...toMessage(r), readAt: r.read_at ?? null }));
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
}
