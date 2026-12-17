/**
 * The hub's storage: users, sessions, messages and who has read what, in one
 * SQLite file. Everything here is synchronous and does no authorization; the
 * HTTP layer in app.ts decides who may call what.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DECISION_TTL, DEFAULT_POLICY, DisplayNameSchema, HUB_SENDER, PolicySchema, SessionPolicyOverridesSchema, TASK_LIMITS } from '../protocol.ts';
import type {
  InboxMessage, Invite, Message, MessageKind, Policy, RegisterSessionRequest, Role, SessionPolicyOverrides, TaskKind, TaskStatus,
  TellKind, TellStatus,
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
  /**
   * Of those, the ones marked for a background answer to a quiet (routed or
   * passive) question. Only these may answer a quiet question automatically.
   */
  background?: Set<string>;
  /** Delivered by `tell` to a session the hub chose. */
  routed?: boolean;
  /**
   * False when a reply in a quiet conversation reaches someone who was not part
   * of it: it is then an ordinary message. It can only take quiet away.
   */
  quiet?: false;
  /** The person's answer to a decision. Set only by the hub's owner route; it is always quiet. */
  decisionAnswer?: true;
  /** The hub's fixed reply when the person declines a decision. Set only by the owner route; always quiet. */
  decisionDeclined?: true;
  /** A decision's deadline (ISO), and the time it was given, in seconds, for comparing retries. */
  decisionExpiresAt?: string;
  decisionTtl?: number;
  /** A hub notice about this task. */
  task?: string;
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
  /** A decision's deadline, carried exactly onto its message when it is delivered. */
  decisionExpiresAt: string | null;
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
  /** For a decision, no later than its deadline: waiting never outlives it. */
  expiresAt: string;
  decisionExpiresAt?: string | null;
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

/** SQL condition on reply `x`: it settles the decision it answers, as the person's answer or decline. */
const OUTCOME = `(x.decision_answer = 1 OR x.decision_declined = 1)`;

const MESSAGE_COLUMNS = `m.seq, m.id, m.thread, m.reply_to, m.from_session, m.from_name, m.from_user,
  m.from_agent, m.to_addr, m.kind, m.body, m.auto, m.routed, m.passive, m.decision_answer, m.decision_declined,
  m.decision_expires_at, m.decision_ttl, m.task, m.created_at,
  CASE WHEN m.kind = 'decision' THEN (SELECT CASE WHEN x.decision_answer = 1 THEN 'answered' ELSE 'declined' END
    FROM messages x WHERE x.reply_to = m.id AND ${OUTCOME}) END AS decision_outcome`;

/** SQL condition on message `m`: quiet mail, which never wakes anyone. Decisions are quiet too. */
const QUIET = `(m.routed = 1 OR m.passive = 1 OR m.kind = 'decision')`;

/** SQL condition on message `m` (a decision): the person has answered or declined it. */
const DECISION_SETTLED = `EXISTS (SELECT 1 FROM messages x WHERE x.reply_to = m.id AND ${OUTCOME})`;

/**
 * SQL condition on message `m`, taking the time now (ISO): a decision whose
 * deadline passed with no answer. It leaves inboxes, counts and the person's
 * list, and stays in history.
 */
/** One outcome per decision, answer or decline, and a quick "is it settled". */
const DECISION_OUTCOME_INDEX =
  'CREATE UNIQUE INDEX IF NOT EXISTS messages_decision_outcome ON messages(reply_to) WHERE decision_answer = 1 OR decision_declined = 1';

const EXPIRED_DECISION = `(m.kind = 'decision' AND m.decision_expires_at IS NOT NULL AND m.decision_expires_at <= ? AND NOT ${DECISION_SETTLED})`;

/**
 * SQL condition on a delivery `d` of message `m`: not a request from someone
 * else. Those are tasks now; older ones stay in history but are never handed
 * to an agent as something to act on.
 */
const NOT_FOREIGN_REQUEST = `NOT (m.kind = 'request' AND m.from_user <> (SELECT s.user FROM sessions s WHERE s.id = d.session_id))`;

/** SQL condition, taking the user's name twice: the user sent message `m`, or one of their sessions received it. */
const VISIBLE_TO_USER = `(m.from_user = ? OR EXISTS (
  SELECT 1 FROM deliveries d JOIN sessions s ON s.id = d.session_id
  WHERE d.message_seq = m.seq AND s.user = ?))`;

/**
 * SQL condition, taking the session id twice: the session sent message `m`, or
 * received it. A request another person sent before tasks is not shown to an
 * agent session, as in its inbox; the account's own view keeps it.
 */
const VISIBLE_TO_SESSION = `(m.from_session = ? OR EXISTS (
  SELECT 1 FROM deliveries d WHERE d.message_seq = m.seq AND d.session_id = ? AND ${NOT_FOREIGN_REQUEST}))`;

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
  passive?: number | null;
  decision_answer?: number | null;
  decision_declined?: number | null;
  decision_expires_at?: string | null;
  decision_ttl?: number | null;
  decision_outcome?: 'answered' | 'declined' | null;
  task?: string | null;
  created_at: string;
  read_at?: string | null;
  auto_answer?: number | null;
  background?: number | null;
}

/** Whether a delivery may be answered automatically: marked, and for quiet mail marked for the background. */
function marked(r: { auto_answer?: number | null; background?: number | null; quiet: number } | undefined): boolean {
  return r?.auto_answer === 1 && (r.quiet !== 1 || r.background === 1);
}

/** A stored message as clients see it. `now` (ISO) decides whether a pending decision has expired. */
function toMessage(r: MessageRecord, now: string): Message {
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
    ...(r.passive === 1 ? { passive: true } : {}),
    ...(r.decision_answer === 1 ? { decisionAnswer: true } : {}),
    ...(r.decision_declined === 1 ? { decisionDeclined: true } : {}),
    ...(r.kind === 'decision' ? {
      ...(r.decision_expires_at ? { decisionExpiresAt: r.decision_expires_at } : {}),
      decisionStatus: r.decision_outcome ?? (r.decision_expires_at && r.decision_expires_at <= now ? 'expired' as const : 'pending' as const),
    } : {}),
    ...(r.task ? { task: r.task } : {}),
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
  session_name AS sessionName, message_id AS messageId, created_at AS createdAt, updated_at AS updatedAt, expires_at AS expiresAt,
  decision_expires_at AS decisionExpiresAt`;

const ID_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

const TASK_SCHEMA = `
CREATE TABLE IF NOT EXISTS owner_keys (
  user        TEXT PRIMARY KEY REFERENCES users(name),
  key_hash    TEXT NOT NULL UNIQUE,
  created_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id               TEXT PRIMARY KEY,
  from_session     TEXT NOT NULL,
  from_name        TEXT NOT NULL,
  from_user        TEXT NOT NULL,
  to_user          TEXT NOT NULL,
  to_session       TEXT,
  to_name          TEXT,
  kind             TEXT NOT NULL,
  title            TEXT NOT NULL,
  body             TEXT,
  instructions     TEXT,
  suggested_files  TEXT NOT NULL,
  request_id       TEXT NOT NULL,
  payload_hash     TEXT NOT NULL,
  status           TEXT NOT NULL,
  reason           TEXT NOT NULL,
  edited           INTEGER NOT NULL DEFAULT 0,
  revision         INTEGER NOT NULL DEFAULT 1,
  approved_by      TEXT,
  route_reason     TEXT NOT NULL,
  route_candidates TEXT NOT NULL,
  run_id           TEXT,
  runner           TEXT,
  claimed_at       TEXT,
  lease_until      TEXT,
  retries          INTEGER NOT NULL DEFAULT 0,
  result           TEXT,
  result_hash      TEXT,
  later_until      TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  expires_at       TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS tasks_request ON tasks(from_session, request_id);
CREATE INDEX IF NOT EXISTS tasks_owner ON tasks(to_user, status, updated_at);
CREATE INDEX IF NOT EXISTS tasks_from ON tasks(from_user, created_at);
CREATE INDEX IF NOT EXISTS tasks_open ON tasks(expires_at) WHERE status IN ('proposed', 'approved', 'running', 'ready');
`;

const TASK_COLUMNS = `id, from_session AS fromSession, from_name AS fromName, from_user AS fromUser, to_user AS toUser,
  to_session AS toSession, to_name AS toName, kind, title, body, instructions, suggested_files AS suggestedFiles,
  request_id AS requestId, payload_hash AS payloadHash, status, reason, edited, revision, approved_by AS approvedBy,
  route_reason AS routeReason, route_candidates AS routeCandidates, run_id AS runId, runner, claimed_at AS claimedAt,
  lease_until AS leaseUntil, retries, result, result_hash AS resultHash, later_until AS laterUntil,
  created_at AS createdAt, updated_at AS updatedAt, expires_at AS expiresAt`;

/** Statuses a task can still change from. */
export const OPEN_TASK = ['proposed', 'approved', 'running', 'ready'] as const;

/** Sort key for task lists: open, then failed (which may run again), then ended. */
const TASK_GROUP = `CASE WHEN status IN ('proposed', 'approved', 'running', 'ready') THEN 0 WHEN status = 'failed' THEN 1 ELSE 2 END`;

/** A task as stored. Text is kept only while it can still matter. */
export interface TaskRow {
  id: string;
  fromSession: string;
  fromName: string;
  fromUser: string;
  toUser: string;
  toSession: string | null;
  toName: string | null;
  kind: TaskKind;
  title: string;
  body: string | null;
  instructions: string | null;
  /** JSON array of strings. */
  suggestedFiles: string;
  requestId: string;
  payloadHash: string;
  status: TaskStatus;
  reason: string;
  edited: number;
  revision: number;
  approvedBy: 'owner' | 'standing' | null;
  routeReason: string;
  /** JSON array of { id, name }. */
  routeCandidates: string;
  runId: string | null;
  runner: string | null;
  claimedAt: string | null;
  leaseUntil: string | null;
  retries: number;
  /** JSON TaskResult. */
  result: string | null;
  resultHash: string | null;
  laterUntil: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface NewTask {
  from: SessionRow;
  toUser: string;
  to: SessionRow | null;
  kind: TaskKind;
  title: string;
  body: string;
  suggestedFiles: string[];
  requestId: string;
  payloadHash: string;
  routeReason: string;
  routeCandidates: { id: string; name: string }[];
}

/** Columns a transition may set. */
type TaskChange = Partial<Pick<TaskRow, 'toSession' | 'toName' | 'body' | 'suggestedFiles' | 'instructions' | 'status' | 'reason' | 'edited' |
  'approvedBy' | 'runId' | 'runner' | 'claimedAt' | 'leaseUntil' | 'retries' | 'result' | 'resultHash' | 'laterUntil' | 'expiresAt'>>;

const TASK_CHANGE_COLUMNS: Record<keyof TaskChange, string> = {
  toSession: 'to_session', toName: 'to_name', body: 'body', suggestedFiles: 'suggested_files', instructions: 'instructions', status: 'status', reason: 'reason',
  edited: 'edited', approvedBy: 'approved_by', runId: 'run_id', runner: 'runner', claimedAt: 'claimed_at',
  leaseUntil: 'lease_until', retries: 'retries', result: 'result', resultHash: 'result_hash', laterUntil: 'later_until',
  expiresAt: 'expires_at',
};

/** What a transition requires of the row as it is now. */
export interface TaskGuard {
  status: readonly TaskStatus[];
  revision?: number;
  runId?: string;
  /** The run's lease has not run out. */
  leased?: boolean;
}

export function randomId(prefix: string, length = 12): string {
  const bytes = randomBytes(length);
  let out = '';
  for (const b of bytes) out += ID_ALPHABET[b % ID_ALPHABET.length];
  return `${prefix}_${out}`;
}

export function newToken(kind: 'u' | 'a' | 'o'): string {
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
    // Hubs created before delegation.
    if (!has('messages', 'task')) this.db.exec('ALTER TABLE messages ADD COLUMN task TEXT');
    this.db.exec(TASK_SCHEMA);
    // Hubs created before quiet replies and background answers.
    // In one transaction, so a crash or a busy database leaves all of it or none, and the next start retries:
    // what was already said in conversations that started routed is quiet too, so nothing from before
    // wakes anyone after the upgrade. No delivery is marked for the background.
    if (!has('messages', 'passive') || !has('deliveries', 'background')) {
      this.transaction(() => {
        if (!has('messages', 'passive')) {
          this.db.exec('ALTER TABLE messages ADD COLUMN passive INTEGER NOT NULL DEFAULT 0');
          this.db.exec(`WITH RECURSIVE quiet(id) AS (
                          SELECT id FROM messages WHERE routed = 1
                          UNION SELECT m.id FROM messages m JOIN quiet q ON m.reply_to = q.id)
                        UPDATE messages SET passive = 1 WHERE routed = 0 AND id IN (SELECT id FROM quiet)`);
        }
        if (!has('deliveries', 'background')) this.db.exec('ALTER TABLE deliveries ADD COLUMN background INTEGER NOT NULL DEFAULT 0');
      });
    }
    // Hubs created before decisions.
    if (!has('messages', 'decision_answer')) this.db.exec('ALTER TABLE messages ADD COLUMN decision_answer INTEGER NOT NULL DEFAULT 0');
    // Decisions delivered before the upgrade keep their original open-ended lifetime.
    // In one transaction, so the outcome index never goes missing halfway.
    if (!has('messages', 'decision_declined') || !has('messages', 'decision_expires_at') || !has('messages', 'decision_ttl')
      || !has('tells', 'decision_expires_at')) {
      this.transaction(() => {
        if (!has('messages', 'decision_declined')) this.db.exec('ALTER TABLE messages ADD COLUMN decision_declined INTEGER NOT NULL DEFAULT 0');
        if (!has('messages', 'decision_expires_at')) this.db.exec('ALTER TABLE messages ADD COLUMN decision_expires_at TEXT');
        if (!has('messages', 'decision_ttl')) this.db.exec('ALTER TABLE messages ADD COLUMN decision_ttl INTEGER');
        if (!has('tells', 'decision_expires_at')) {
          this.db.exec('ALTER TABLE tells ADD COLUMN decision_expires_at TEXT');
          // A decision still waiting for a session gets the default time, counted from when it was sent,
          // so it expires once delivered. Delivered ones are left without a deadline.
          this.db.exec(`UPDATE tells SET decision_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+${DECISION_TTL.default} seconds')
                        WHERE kind = 'decision' AND status = 'queued'`);
        }
        this.db.exec('DROP INDEX IF EXISTS messages_decision_answer');
        this.db.exec(DECISION_OUTCOME_INDEX);
      });
    }
    // One outcome per decision, answer or decline, and a quick "is it settled". Made above with the columns; this only repairs.
    this.db.exec(DECISION_OUTCOME_INDEX);
    // One background attempt per session and question, kept across restarts.
    this.db.exec(`CREATE TABLE IF NOT EXISTS auto_attempts (
      session_id   TEXT NOT NULL,
      message_seq  INTEGER NOT NULL,
      claimed_at   TEXT NOT NULL,
      finished_at  TEXT,
      PRIMARY KEY (session_id, message_seq))`);
    this.expireTells();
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

  /**
   * setSessionOverrides, only if the session's settings are still `expected`
   * and its account policy still `expectedDefaults`, when given. Null when
   * either changed meanwhile.
   */
  setSessionOverridesIf(
    session: { id: string; user: string }, overrides: SessionPolicyOverrides,
    expected?: SessionPolicyOverrides, expectedDefaults?: Policy,
  ): SessionPolicyOverrides | null {
    return this.transaction(() => {
      if (expected !== undefined && !sameValue(this.getSessionOverrides(session.id), expected)) return null;
      if (expectedDefaults !== undefined && !sameValue(this.getPolicy(session.user), expectedDefaults)) return null;
      return this.setSessionOverrides(session.id, overrides);
    });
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
      .prepare(`SELECT d.auto_answer, d.background, ${QUIET} AS quiet FROM deliveries d JOIN messages m ON m.seq = d.message_seq
                WHERE d.session_id = ? AND d.message_seq = ?`)
      .get(sessionId, messageSeq) as { auto_answer: number; background: number; quiet: number } | undefined;
    // Quiet mail is answered automatically only if marked for the background
    // when delivered; an older routed row marked otherwise never is.
    return marked(row);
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

  /** The time now, as the hub stores it (ISO). */
  timestamp(): string {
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
  /**
   * Replaces the user's account token. Their owner key goes with it, in the
   * same transaction: whoever held the old login may hold the key too, and a
   * replaced login must not leave a way to approve tasks. They claim a new key.
   */
  rotateToken(name: string): string | null {
    return this.transaction(() => {
      const token = newToken('u');
      const result = this.db
        .prepare('UPDATE users SET token_hash = ? WHERE name = ? AND revoked_at IS NULL')
        .run(hashToken(token), name);
      if (result.changes === 0) return null;
      this.clearOwnerKey(name);
      return token;
    });
  }

  hasOwnerKey(user: string): boolean {
    return this.db.prepare('SELECT 1 FROM owner_keys WHERE user = ?').get(user) !== undefined;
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
      this.endTasksOf(name);
      this.db.prepare('DELETE FROM owner_keys WHERE user = ?').run(name);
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

  /** A stored message as clients see it, with a decision's status as of now. */
  private view(r: MessageRecord, asOf = this.timestamp()): Message {
    return toMessage(r, asOf);
  }

  addMessage(input: NewMessage): Message {
    return this.transaction(() => {
      const id = randomId('m');
      const thread = input.replyTo ? input.replyTo.thread : id;
      // Quiet all the way back: an answer to a routed or quiet message is quiet too. Set here only, never by a sender.
      const passive = input.decisionAnswer === true || input.decisionDeclined === true
        || (input.quiet !== false && input.replyTo !== null && (input.replyTo.routed === true || input.replyTo.passive === true));
      const createdAt = this.timestamp();
      const result = this.db
        .prepare(
          `INSERT INTO messages (id, thread, reply_to, from_session, from_name, from_user, from_agent, to_addr, kind, body, auto, routed, passive,
             decision_answer, decision_declined, decision_expires_at, decision_ttl, task, created_at, idem_key)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          passive ? 1 : 0,
          input.decisionAnswer ? 1 : 0,
          input.decisionDeclined ? 1 : 0,
          input.kind === 'decision' ? input.decisionExpiresAt ?? null : null,
          input.kind === 'decision' ? input.decisionTtl ?? null : null,
          input.task ?? null,
          createdAt,
          input.idempotencyKey ?? null,
        );
      const seq = Number(result.lastInsertRowid);
      const deliver = this.db.prepare('INSERT OR IGNORE INTO deliveries (session_id, message_seq, auto_answer, background) VALUES (?, ?, ?, ?)');
      for (const recipient of input.recipients) {
        const auto = input.autoAnswer?.has(recipient.id) === true;
        deliver.run(recipient.id, seq, auto ? 1 : 0, auto && input.background?.has(recipient.id) ? 1 : 0);
      }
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
        ...(passive ? { passive: true } : {}),
        ...(input.decisionAnswer ? { decisionAnswer: true as const } : {}),
        ...(input.decisionDeclined ? { decisionDeclined: true as const } : {}),
        ...(input.kind === 'decision' ? {
          ...(input.decisionExpiresAt ? { decisionExpiresAt: input.decisionExpiresAt } : {}),
          decisionStatus: 'pending' as const,
        } : {}),
        ...(input.task ? { task: input.task } : {}),
        createdAt,
      };
    });
  }

  getMessage(id: string): Message | null {
    const row = this.db.prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.id = ?`).get(id) as
      | MessageRecord
      | undefined;
    return row ? this.view(row) : null;
  }

  /** The message this session already sent under the key, if any. */
  messageByIdempotencyKey(sessionId: string, key: string): Message | null {
    const row = this.db
      .prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.from_session = ? AND m.idem_key = ?`)
      .get(sessionId, key) as MessageRecord | undefined;
    return row ? this.view(row) : null;
  }

  /** Messages addressed to the session, oldest first. */
  inbox(sessionId: string, query: { unread: boolean; after: number; limit: number }): InboxMessage[] {
    // One time for the whole read, so what is left out and the status shown agree.
    const asOf = this.timestamp();
    const rows = this.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS}, d.read_at, d.auto_answer, d.background FROM deliveries d JOIN messages m ON m.seq = d.message_seq
         WHERE d.session_id = ? AND d.message_seq > ? ${query.unread ? 'AND d.read_at IS NULL' : ''} AND ${NOT_FOREIGN_REQUEST}
           AND NOT ${EXPIRED_DECISION}
         ORDER BY d.message_seq LIMIT ?`,
      )
      .all(sessionId, query.after, asOf, query.limit) as unknown as MessageRecord[];
    return rows.map((r) => {
      // The same as QUIET.
      const quiet = r.routed === 1 || r.passive === 1 || r.kind === 'decision' ? 1 : 0;
      const background = quiet === 1 && marked({ ...r, quiet });
      return { ...this.view(r, asOf), readAt: r.read_at ?? null, autoAnswer: marked({ ...r, quiet }), ...(background ? { background: true } : {}) };
    });
  }

  unreadCount(sessionId: string, asOf = this.timestamp()): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM deliveries d JOIN messages m ON m.seq = d.message_seq
                WHERE d.session_id = ? AND d.read_at IS NULL AND ${NOT_FOREIGN_REQUEST} AND NOT ${EXPIRED_DECISION}`)
      .get(sessionId, asOf) as { n: number };
    return Number(row.n);
  }

  // -- decisions -------------------------------------------------------------

  /** How the person settled this decision, if they have. */
  decisionOutcome(messageId: string): 'answered' | 'declined' | null {
    const row = this.db.prepare('SELECT decision_answer AS answer FROM messages x WHERE x.reply_to = ? AND ' + OUTCOME)
      .get(messageId) as { answer: number } | undefined;
    return row ? (row.answer === 1 ? 'answered' : 'declined') : null;
  }

  /** The time a decision was given, in seconds, as sent; null for one from before deadlines. */
  decisionTtl(messageId: string): number | null {
    const row = this.db.prepare('SELECT decision_ttl AS ttl FROM messages WHERE id = ?').get(messageId) as { ttl: number | null } | undefined;
    return row?.ttl ?? null;
  }

  /**
   * Decisions waiting for a person's answer, oldest first, each with the one
   * session it reached: any of their sessions, closed ones included, read or not.
   * Only those `keep` accepts count toward `limit`, so decisions the person can
   * no longer answer never crowd out ones they can.
   */
  pendingDecisionsFor(user: string, limit: number, keep: (message: Message, sessionId: string) => boolean): Message[] {
    const page = this.db.prepare(`SELECT ${MESSAGE_COLUMNS}, d.session_id AS target FROM messages m
                JOIN deliveries d ON d.message_seq = m.seq JOIN sessions s ON s.id = d.session_id
                WHERE m.kind = 'decision' AND s.user = ? AND m.seq > ? AND NOT ${DECISION_SETTLED} AND NOT ${EXPIRED_DECISION}
                ORDER BY m.seq LIMIT 200`);
    const out: Message[] = [];
    // One time across every page, so a decision is not left out on one page and shown expired on the next.
    const asOf = this.timestamp();
    let after = 0;
    for (;;) {
      const rows = page.all(user, after, asOf) as unknown as (MessageRecord & { target: string })[];
      for (const r of rows) {
        const message = this.view(r, asOf);
        if (keep(message, r.target)) out.push(message);
        if (out.length >= limit) return out;
      }
      if (rows.length < 200) return out;
      after = Number(rows[rows.length - 1]!.seq);
    }
  }

  /** Decisions this session has read and its person has not answered: who sent each, for a policy check. */
  readPendingDecisions(sessionId: string, asOf = this.timestamp()): Iterable<{ id: string; fromSession: string }> {
    return this.db
      .prepare(`SELECT m.id, m.from_session AS fromSession FROM messages m JOIN deliveries d ON d.message_seq = m.seq
                WHERE d.session_id = ? AND m.kind = 'decision' AND d.read_at IS NOT NULL AND NOT ${DECISION_SETTLED}
                  AND NOT ${EXPIRED_DECISION}
                ORDER BY m.seq`)
      .iterate(sessionId, asOf) as unknown as Iterable<{ id: string; fromSession: string }>;
  }

  /**
   * What is unread for a session, without any text: how many, how many of
   * those are quiet, and the newest one's seq. The same messages its inbox
   * shows.
   *  - mail: the newest, leaving out questions a background copy is working
   *    on (claimed within `inFlightMs`, not finished) or has answered.
   *  - returned: when, in ms, the latest still-unread, unanswered question was
   *    given back: at its finish, or for a copy that never finished,
   *    `inFlightMs` after its claim. It only rises as time passes, so a client
   *    can mention each one once. 0 when there is none.
   */
  unreadSummary(sessionId: string, inFlightMs: number, asOf = this.timestamp()): { unread: number; quiet: number; last: number; mail: number; returned: number } {
    const now = this.now().getTime();
    const since = new Date(now - inFlightMs).toISOString();
    // As hasReplied: a reply from this session that reached the one who asked, not one sent elsewhere.
    const answered = `EXISTS (SELECT 1 FROM messages r JOIN deliveries rd ON rd.message_seq = r.seq
      WHERE r.from_session = d.session_id AND r.reply_to = m.id AND r.kind = 'reply' AND rd.session_id = m.from_session)`;
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN ${QUIET} THEN 1 ELSE 0 END), 0) AS quiet, COALESCE(MAX(d.message_seq), 0) AS last,
                  COALESCE(MAX(CASE WHEN EXISTS (SELECT 1 FROM auto_attempts a WHERE a.session_id = d.session_id AND a.message_seq = d.message_seq
                    AND ((a.finished_at IS NULL AND a.claimed_at > ?) OR ${answered})) THEN NULL ELSE d.message_seq END), 0) AS mail
                FROM deliveries d JOIN messages m ON m.seq = d.message_seq
                WHERE d.session_id = ? AND d.read_at IS NULL AND ${NOT_FOREIGN_REQUEST} AND NOT ${EXPIRED_DECISION}`)
      .get(since, sessionId, asOf) as { n: number; quiet: number; last: number; mail: number };
    const attempts = this.db
      .prepare(`SELECT a.claimed_at AS claimedAt, a.finished_at AS finishedAt FROM auto_attempts a
                JOIN deliveries d ON d.session_id = a.session_id AND d.message_seq = a.message_seq
                JOIN messages m ON m.seq = d.message_seq
                WHERE a.session_id = ? AND d.read_at IS NULL AND ${NOT_FOREIGN_REQUEST} AND NOT ${answered}
                  AND (a.finished_at IS NOT NULL OR a.claimed_at <= ?)`)
      .all(sessionId, since) as { claimedAt: string; finishedAt: string | null }[];
    let returned = 0;
    for (const a of attempts) {
      const at = a.finishedAt ? Date.parse(a.finishedAt) : Date.parse(a.claimedAt) + inFlightMs;
      if (at > returned) returned = at;
    }
    return { unread: Number(row.n), quiet: Number(row.quiet), last: Number(row.last), mail: Number(row.mail), returned };
  }

  /** Records this session's one background attempt at a question. False if it already had one. */
  claimAttempt(sessionId: string, messageSeq: number): boolean {
    return this.db.prepare('INSERT OR IGNORE INTO auto_attempts (session_id, message_seq, claimed_at) VALUES (?, ?, ?)')
      .run(sessionId, messageSeq, this.timestamp()).changes === 1;
  }

  /**
   * Ends a claimed attempt. It stays recorded, so the question is never
   * attempted again. Each of a session's finishes gets its own millisecond,
   * so every one moves `returned`.
   */
  finishAttempt(sessionId: string, messageSeq: number): boolean {
    return this.transaction(() => {
      const latest = this.db.prepare('SELECT MAX(finished_at) AS at FROM auto_attempts WHERE session_id = ?').get(sessionId) as { at: string | null };
      const at = Math.max(this.now().getTime(), latest.at ? Date.parse(latest.at) + 1 : 0);
      return this.db.prepare(`UPDATE auto_attempts SET finished_at = ? WHERE session_id = ? AND message_seq = ? AND finished_at IS NULL`)
        .run(new Date(at).toISOString(), sessionId, messageSeq).changes === 1;
    });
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
    return rows.map((r) => this.view(r));
  }

  /** Full audit view, available only to the admin. */
  auditThread(threadId: string): Message[] {
    const rows = this.db
      .prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.thread = ? ORDER BY m.seq`)
      .all(threadId) as unknown as MessageRecord[];
    return rows.map((r) => this.view(r));
  }

  /** A thread as one session saw it: only the messages it sent or received. */
  sessionThread(sessionId: string, threadId: string): Message[] {
    const rows = this.db
      .prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.thread = ? AND ${VISIBLE_TO_SESSION} ORDER BY m.seq`)
      .all(threadId, sessionId, sessionId) as unknown as MessageRecord[];
    return rows.map((r) => this.view(r));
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
    return rows.map((r) => this.view(r));
  }

  /** The newest messages, oldest first. */
  recentMessages(limit: number): Message[] {
    const rows = this.db
      .prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages m ORDER BY m.seq DESC LIMIT ?`)
      .all(limit) as unknown as MessageRecord[];
    return rows.map((r) => this.view(r)).reverse();
  }

  /** The newest messages that one of the user's sessions sent or received, oldest first. */
  userMessages(user: string, limit: number): Message[] {
    const rows = this.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE ${VISIBLE_TO_USER} ORDER BY m.seq DESC LIMIT ?`,
      )
      .all(user, user, limit) as unknown as MessageRecord[];
    return rows.map((r) => this.view(r)).reverse();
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
           reason, owner_reason, created_at, updated_at, expires_at, decision_expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, input.from.id, input.from.name, input.from.user, input.toUser, input.kind, input.body, input.requestId,
        input.payloadHash, input.reason, input.ownerReason, at, at, input.expiresAt,
        input.kind === 'decision' ? input.decisionExpiresAt ?? null : null,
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
    // Requests to someone else wait as tasks now, never as tells.
    this.db
      .prepare(`UPDATE tells SET status = 'expired', body = NULL, reason = 'requests to other people are tasks now', updated_at = ?
                WHERE status = 'queued' AND kind = 'request' AND from_user <> to_user`)
      .run(this.timestamp());
  }

  /** Queued tells for a person, oldest first. */
  queuedFor(user: string, limit: number): TellRow[] {
    return this.db
      .prepare(`SELECT ${TELL_COLUMNS} FROM tells WHERE to_user = ? AND status = 'queued' AND expires_at > ? ORDER BY created_at, rowid LIMIT ?`)
      .all(user, this.timestamp(), limit) as unknown as TellRow[];
  }

  /** The person's waiting tells, without their text: who sent them and what kind. */
  queuedRefsFor(user: string, limit: number): { id: string; fromSession: string; fromUser: string; kind: TellRow['kind'] }[] {
    return this.db
      .prepare(`SELECT id, from_session AS fromSession, from_user AS fromUser, kind FROM tells
                WHERE to_user = ? AND status = 'queued' AND expires_at > ? ORDER BY created_at, rowid LIMIT ?`)
      .all(user, this.timestamp(), limit) as unknown as { id: string; fromSession: string; fromUser: string; kind: TellRow['kind'] }[];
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
      // A decision keeps the deadline it was sent with, however long it waited and however it was delivered.
      const deadline = (this.db.prepare('SELECT decision_expires_at AS at FROM tells WHERE id = ?').get(id) as { at: string | null }).at;
      const sent = this.addMessage({ ...message(id), ...(deadline ? { decisionExpiresAt: deadline } : {}) });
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
  // -- owner keys --------------------------------------------------------------

  /** The account's first owner key, or null when it has one already. */
  claimOwnerKey(user: string): string | null {
    const key = newToken('o');
    const result = this.db
      .prepare('INSERT OR IGNORE INTO owner_keys (user, key_hash, created_at) VALUES (?, ?, ?)')
      .run(user, hashToken(key), this.timestamp());
    return result.changes === 1 ? key : null;
  }

  /** Replaces the account's owner key. The old one stops working at once. */
  rotateOwnerKey(user: string): string {
    const key = newToken('o');
    this.db
      .prepare(`INSERT INTO owner_keys (user, key_hash, created_at) VALUES (?, ?, ?)
                ON CONFLICT(user) DO UPDATE SET key_hash = excluded.key_hash, created_at = excluded.created_at`)
      .run(user, hashToken(key), this.timestamp());
    return key;
  }

  clearOwnerKey(user: string): boolean {
    return this.db.prepare('DELETE FROM owner_keys WHERE user = ?').run(user).changes === 1;
  }

  /** The user an owner key belongs to. Never an account token. */
  userByOwnerKey(key: string): User | null {
    const row = this.db
      .prepare(`SELECT u.name, u.display_name AS displayName, u.created_at AS createdAt, u.role FROM owner_keys k
                JOIN users u ON u.name = k.user WHERE k.key_hash = ? AND u.revoked_at IS NULL`)
      .get(hashToken(key)) as User | undefined;
    return row ?? null;
  }

  // -- tasks -------------------------------------------------------------------

  createTask(input: NewTask): TaskRow {
    const id = randomId('k');
    const at = this.timestamp();
    const expires = new Date(this.now().getTime() + TASK_LIMITS.proposedDays * 86_400_000).toISOString();
    this.db
      .prepare(
        `INSERT INTO tasks (id, from_session, from_name, from_user, to_user, to_session, to_name, kind, title, body,
           suggested_files, request_id, payload_hash, status, reason, route_reason, route_candidates, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, input.from.id, input.from.name, input.from.user, input.toUser, input.to?.id ?? null, input.to?.name ?? null,
        input.kind, input.title, input.body, JSON.stringify(input.suggestedFiles), input.requestId, input.payloadHash,
        'waiting for ' + input.toUser, input.routeReason, JSON.stringify(input.routeCandidates), at, at, expires,
      );
    return this.getTask(id)!;
  }

  getTask(id: string): TaskRow | null {
    return (this.db.prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`).get(id) as TaskRow | undefined) ?? null;
  }

  taskByRequest(fromSession: string, requestId: string): TaskRow | null {
    return (this.db.prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE from_session = ? AND request_id = ?`)
      .get(fromSession, requestId) as TaskRow | undefined) ?? null;
  }

  /** A requester's tasks, newest first; only one session's when given. */
  /** Open tasks first, then failed ones, then history, newest first within each, so a long history never hides a waiting task. */
  tasksFrom(user: string, session: string | null, limit: number): TaskRow[] {
    return (session
      ? this.db.prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE from_user = ? AND from_session = ? ORDER BY ${TASK_GROUP}, created_at DESC, rowid DESC LIMIT ?`)
        .all(user, session, limit)
      : this.db.prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE from_user = ? ORDER BY ${TASK_GROUP}, created_at DESC, rowid DESC LIMIT ?`)
        .all(user, limit)) as unknown as TaskRow[];
  }

  /**
   * Tasks for a person: open ones first, then failed ones, then history, most
   * recently changed first within each. Put off for later ones are left out
   * unless asked for.
   */
  tasksFor(user: string, query: { status?: TaskStatus; session?: string; includeLater: boolean; limit: number }): TaskRow[] {
    const where = ['to_user = ?'];
    const args: (string | number)[] = [user];
    if (query.status) { where.push('status = ?'); args.push(query.status); }
    if (query.session) { where.push('to_session = ?'); args.push(query.session); }
    if (!query.includeLater) { where.push('(later_until IS NULL OR later_until <= ?)'); args.push(this.timestamp()); }
    args.push(query.limit);
    return this.db.prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE ${where.join(' AND ')} ORDER BY ${TASK_GROUP}, updated_at DESC, rowid DESC LIMIT ?`)
      .all(...args) as unknown as TaskRow[];
  }

  /** Tasks asking something of the person now: proposed or ready, not expired, not put off. */
  actionableTasksFor(user: string): Pick<TaskRow, 'id' | 'status' | 'revision' | 'toSession' | 'fromSession' | 'fromUser'>[] {
    const at = this.timestamp();
    return this.db
      .prepare(`SELECT id, status, revision, to_session AS toSession, from_session AS fromSession, from_user AS fromUser FROM tasks
                WHERE to_user = ? AND status IN ('proposed', 'ready') AND expires_at > ? AND (later_until IS NULL OR later_until <= ?)
                ORDER BY id`)
      .all(user, at, at) as unknown as Pick<TaskRow, 'id' | 'status' | 'revision' | 'toSession' | 'fromSession' | 'fromUser'>[];
  }

  /** Open tasks from one person, to one person, or between two. */
  countOpenTasks(query: { from?: string; to?: string }): number {
    const where = [`status IN ('proposed', 'approved', 'running', 'ready')`];
    const args: string[] = [];
    if (query.from) { where.push('from_user = ?'); args.push(query.from); }
    if (query.to) { where.push('to_user = ?'); args.push(query.to); }
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE ${where.join(' AND ')}`).get(...args) as { n: number };
    return Number(row.n);
  }

  /** Tasks waiting on the person: to approve, or to release. */
  countTasksAwaiting(user: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM tasks WHERE to_user = ? AND status IN ('proposed', 'ready') AND expires_at > ?
                AND (later_until IS NULL OR later_until <= ?)`)
      .get(user, this.timestamp(), this.timestamp()) as { n: number };
    return Number(row.n);
  }

  /**
   * One guarded transition: applied only if the row still matches the guard,
   * and then its revision goes up by one. Null when something changed first.
   */
  updateTask(id: string, guard: TaskGuard, change: TaskChange, options: { quiet?: boolean } = {}): TaskRow | null {
    // A quiet change (a lease renewal) is bookkeeping: it must not make what someone is reviewing stale.
    const sets = options.quiet ? [] : ['revision = revision + 1', 'updated_at = ?'];
    const args: (string | number | null)[] = options.quiet ? [] : [this.timestamp()];
    for (const [key, value] of Object.entries(change) as [keyof TaskChange, string | number | null][]) {
      sets.push(`${TASK_CHANGE_COLUMNS[key]} = ?`);
      args.push(value);
    }
    const where = [`id = ?`, `status IN (${guard.status.map(() => '?').join(', ')})`];
    args.push(id, ...guard.status);
    if (guard.revision !== undefined) { where.push('revision = ?'); args.push(guard.revision); }
    if (guard.runId !== undefined) { where.push('run_id = ?'); args.push(guard.runId); }
    if (guard.leased) { where.push('lease_until > ?'); args.push(this.timestamp()); }
    const result = this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE ${where.join(' AND ')}`).run(...args);
    return result.changes === 1 ? this.getTask(id) : null;
  }

  /** Ends tasks nobody acted on in time, and fails runs whose runner went quiet. */
  expireTasks(): void {
    const at = this.timestamp();
    this.db
      .prepare(`UPDATE tasks SET status = 'expired', reason = 'not handled in time', body = NULL, suggested_files = '[]', instructions = NULL,
                  result = NULL, result_hash = NULL, revision = revision + 1, updated_at = ?
                WHERE status IN ('proposed', 'approved', 'ready', 'failed') AND expires_at <= ?`)
      .run(at, at);
    this.db
      .prepare(`UPDATE tasks SET status = 'failed', reason = 'runner stopped', run_id = NULL, lease_until = NULL,
                  revision = revision + 1, updated_at = ?
                WHERE status = 'running' AND lease_until <= ?`)
      .run(at, at);
  }

  /** Forgets ended tasks after `days`. */
  pruneTasks(days: number): void {
    const before = new Date(this.now().getTime() - days * 86_400_000).toISOString();
    this.db
      .prepare(`DELETE FROM tasks WHERE status NOT IN ('proposed', 'approved', 'running', 'ready') AND updated_at < ?`)
      .run(before);
  }

  /** Nothing is asked of, or done for, someone who is gone. */
  endTasksOf(user: string): void {
    this.db
      .prepare(`UPDATE tasks SET status = 'expired', reason = 'account removed', body = NULL, suggested_files = '[]', instructions = NULL,
                  result = NULL, result_hash = NULL, run_id = NULL, revision = revision + 1, updated_at = ?
                WHERE status IN ('proposed', 'approved', 'running', 'ready', 'failed') AND (from_user = ? OR to_user = ?)`)
      .run(this.timestamp(), user, user);
  }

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
