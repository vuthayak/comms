/**
 * The hub's HTTP contract: every request and response shape, as zod schemas
 * and the types inferred from them. The hub validates with these; the client,
 * the MCP server and the CLI import the types. docs/protocol.md describes the
 * same contract in prose.
 */
import { z } from 'zod';

export const PROTOCOL_VERSION = 1;

export const LIMITS = {
  /** Longest message body, in characters. */
  body: 16_000,
  /** Longest "working on" summary. */
  summary: 280,
  /** Most messages one inbox call returns. */
  inboxPage: 200,
  /** Longest long-poll, in seconds. */
  waitSeconds: 60,
  /** Most messages one session may send per minute. Stops two agents answering each other without end. */
  sendsPerMinute: 30,
  /** Most changed paths a session publishes about its work. */
  workFiles: 50,
  /** Most commit subjects a session publishes about its work. */
  workCommits: 5,
} as const;

/** A session counts as online this long after it was last seen, without an open event stream. */
export const ONLINE_WINDOW_MS = 90_000;
/** How often an adapter without an open event stream should send a heartbeat. */
export const HEARTBEAT_INTERVAL_MS = 30_000;
/** Sessions that have been offline longer than this are left out of the default listing. */
export const LIST_WINDOW_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Users

/** A person's handle on the hub: lowercase, starts with a letter or digit. */
export const HandleSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,31}$/, 'lowercase letters, digits, ".", "_" or "-", at most 32 characters');

/** Owners may invite people and change the hub's settings. Everyone else is a member. */
export const RoleSchema = z.enum(['owner', 'member']);
export type Role = z.infer<typeof RoleSchema>;

export const UserSchema = z.object({
  name: HandleSchema,
  displayName: z.string().max(80).nullable(),
  createdAt: z.string(),
  /** Absent from hubs older than invites; treat as member. */
  role: RoleSchema.optional(),
});
export type User = z.infer<typeof UserSchema>;

/**
 * Control, formatting and default-ignorable characters (zero-width spaces,
 * joiners, direction marks, variation selectors, …): invisible to a reader,
 * so a name holding one could pass for someone else's.
 */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/** A person's display name, as they are shown and found by first name. */
export const DisplayNameSchema = z.string().max(80)
  .refine((text) => !INVISIBLE.test(text), 'no control or invisible characters')
  .trim().min(1);

export const CreateUserRequestSchema = z.object({
  name: HandleSchema,
  displayName: DisplayNameSchema.optional(),
});
export type CreateUserRequest = z.infer<typeof CreateUserRequestSchema>;

/** The token is shown once, here, and stored only as a hash. */
export const CreateUserResponseSchema = z.object({ user: UserSchema, token: z.string() });
export type CreateUserResponse = z.infer<typeof CreateUserResponseSchema>;

// ---------------------------------------------------------------------------
// Sessions

export const SessionStatusSchema = z.enum(['online', 'offline']);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

/** The part of a session name after "<user>/". */
export const LabelSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,47}$/, 'lowercase letters, digits, ".", "_" or "-", at most 48 characters');

/**
 * Free text a session says about itself. Other agents read it, so it is one
 * line with no control characters: it cannot break out of where it is shown.
 */
const NO_CONTROL = /^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]*$/;

const optionalText = (max: number) =>
  z
    .string()
    .max(max)
    .regex(NO_CONTROL, 'one line, no control characters')
    .nullable()
    .optional();

/**
 * Which agent runs a session. It appears in the header of every message the
 * session sends, so it is a plain slug, not free text.
 */
export const AgentSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,39}$/, 'lowercase letters, digits, ".", "_" or "-", at most 40 characters');

/** A repository-relative path, as git prints it. Never absolute, never outside the repository. */
const RepoPathSchema = z
  .string()
  .min(1)
  .max(300)
  .regex(NO_CONTROL, 'one line, no control characters')
  .refine((p) => !p.startsWith('/') && !/^[A-Za-z]:/.test(p) && !p.split('/').includes('..'), 'a path inside the repository');

/**
 * What a session's branch is changing, read from git by the session's own
 * machine: the paths it has changed (uncommitted first, then committed on the
 * branch) and the subjects of its commits not yet on the default branch.
 * Published only when the hub shares work context and the person has not
 * turned it off. No file contents, ever.
 */
export const WorkSchema = z
  .object({
    files: z.array(RepoPathSchema).max(LIMITS.workFiles),
    /** How many of `files`, from the start, are not committed yet. Absent from older clients. */
    uncommittedCount: z.number().int().min(0).optional(),
    /** Set when the session changed more paths than `files` holds. */
    moreFiles: z.number().int().min(0).optional(),
    commits: z.array(z.string().min(1).max(200).regex(NO_CONTROL, 'one line, no control characters')).max(LIMITS.workCommits),
  })
  .refine((w) => w.uncommittedCount === undefined || w.uncommittedCount <= w.files.length, 'uncommittedCount is at most the number of files');
export type Work = z.infer<typeof WorkSchema>;

export const SessionSchema = z.object({
  /** Stable id, "s_…". */
  id: z.string(),
  /** Unique, readable address: "<user>/<label>". */
  name: z.string(),
  /** Handle of the person who owns the session. */
  user: HandleSchema,
  /** Which agent runs it: "claude-code", "codex", "cursor", "human", … */
  agent: z.string(),
  /** Repository the session works in, such as "acme/api". */
  repo: z.string().nullable(),
  branch: z.string().nullable(),
  /** Name of the working directory, without its path. */
  dir: z.string().nullable(),
  host: z.string().nullable(),
  /** One line, written by the agent, on what the session is doing. */
  summary: z.string().nullable(),
  /** What the branch is changing. Null when not shared. */
  work: WorkSchema.nullable(),
  status: SessionStatusSchema,
  createdAt: z.string(),
  lastSeenAt: z.string(),
});
export type Session = z.infer<typeof SessionSchema>;

export const RegisterSessionRequestSchema = z.object({
  /**
   * Chosen by the adapter and stable for the life of one agent session. The
   * same user registering the same key again gets the same session back,
   * with its queued messages, so a restarted adapter resumes where it was.
   */
  key: z.string().min(1).max(200).regex(NO_CONTROL, 'no control characters'),
  /** Wanted label; the hub appends "-2", "-3", … if the name is taken. Defaults to repo, dir or agent. */
  label: LabelSchema.optional(),
  agent: AgentSchema,
  repo: optionalText(200),
  branch: optionalText(200),
  dir: optionalText(200),
  host: optionalText(200),
  summary: optionalText(LIMITS.summary),
});
export type RegisterSessionRequest = z.infer<typeof RegisterSessionRequestSchema>;

export const UpdateSessionRequestSchema = z.object({
  label: LabelSchema.optional(),
  repo: optionalText(200),
  branch: optionalText(200),
  dir: optionalText(200),
  summary: optionalText(LIMITS.summary),
  /** Ignored unless the hub shares work context. Null clears it. */
  work: WorkSchema.nullable().optional(),
});
export type UpdateSessionRequest = z.infer<typeof UpdateSessionRequestSchema>;

export const SessionResponseSchema = z.object({ session: SessionSchema });
export type SessionResponse = z.infer<typeof SessionResponseSchema>;

/**
 * What waits for one session, as counts only: never text, names or ids.
 *  - unread: unread messages, as in its inbox; quiet: how many of those are
 *    routed, passive or decisions, which never warrant waking it.
 *  - tasks: tasks waiting for its person, proposed or ready, that this session
 *    is the one to mention.
 *  - pending: tells waiting for its person to choose a session, that this
 *    session is the one to mention.
 *  - version: changes when any of these do, and only then: compare it to
 *    avoid repeating a reminder. reviewVersion covers tasks, pending
 *    tells and decisions only.
 */
export const AttentionResponseSchema = z.object({
  unread: z.number().int(),
  quiet: z.number().int(),
  tasks: z.number().int(),
  pending: z.number().int(),
  version: z.string(),
  /** Like `version`, for `tasks`, `pending` and `decisions` only: unchanged by mail. */
  reviewVersion: z.string().optional(),
  /**
   * Decisions delivered to this session, already read, that the person has
   * not answered yet. Unread ones are in `unread`.
   */
  decisions: z.number().int().optional(),
  /**
   * The newest unread message's seq, or 0, leaving out questions a
   * background copy claimed in the last 180 seconds: announce mail only when
   * this passes what was announced.
   */
  mailSeq: z.number().int().optional(),
  /**
   * Increases each time a background copy finishes a question without
   * answering it, while that question is still unread here; 0 when none is.
   * Lets a client mention such a question once, even when newer mail was
   * already announced.
   */
  returnedSeq: z.number().int().optional(),
});
export type AttentionResponse = z.infer<typeof AttentionResponseSchema>;

export const HeartbeatResponseSchema = z.object({
  session: SessionSchema,
  unread: z.number(),
  /** With `?attention=1`. */
  attention: AttentionResponseSchema.optional(),
});
export type HeartbeatResponse = z.infer<typeof HeartbeatResponseSchema>;

export const ListSessionsResponseSchema = z.object({ sessions: z.array(SessionSchema) });
export type ListSessionsResponse = z.infer<typeof ListSessionsResponseSchema>;

/** GET /v1/sessions/find: who is working on something. `file` and `q` add to a match; `repo` narrows it. */
export const FindSessionsQuerySchema = z.object({
  /** A repository-relative path or directory ("src/api/" or "src/api/orders.ts"). */
  file: z.string().min(1).max(300).optional(),
  /** Words describing the work: "pagination", "orders api". */
  q: z.string().min(1).max(200).optional(),
  /** "acme/api" or just "api". */
  repo: z.string().min(1).max(200).optional(),
  /** Leave this session out, usually the caller's own. */
  exclude: z.string().max(120).optional(),
});
export type FindSessionsQuery = z.infer<typeof FindSessionsQuerySchema>;

export const SessionMatchSchema = z.object({
  session: SessionSchema,
  /** Higher is a closer match. Only comparable within one answer. */
  score: z.number(),
  /** Why it matched, in words. Built from peer data, so untrusted like the rest of the session. */
  reasons: z.array(z.string()),
});
export type SessionMatch = z.infer<typeof SessionMatchSchema>;

export const FindSessionsResponseSchema = z.object({ matches: z.array(SessionMatchSchema) });
export type FindSessionsResponse = z.infer<typeof FindSessionsResponseSchema>;

// ---------------------------------------------------------------------------
// Messages

/**
 * What the sender expects:
 *  - note: for information, no answer needed
 *  - question: please answer
 *  - request: asks the receiver to do something; the receiver decides, within
 *    what its own user allows
 *  - reply: an answer to an earlier message
 */
/**
 * `decision` asks the recipient's person to choose. It goes to exactly one
 * session, is quiet (never a reason to wake anyone), is never answered
 * automatically, and only the person answers it, with their owner key.
 */
export const MessageKindSchema = z.enum(['note', 'question', 'request', 'reply', 'decision']);
export type MessageKind = z.infer<typeof MessageKindSchema>;

/** Decision deadlines, in seconds. */
export const DECISION_TTL = { min: 60, max: 2_592_000, default: 604_800 } as const;

/** A decision waits for the person (pending) until they answer or decline it, or its deadline passes (expired). */
export const DecisionStatusSchema = z.enum(['pending', 'answered', 'declined', 'expired']);
export type DecisionStatus = z.infer<typeof DecisionStatusSchema>;

/**
 * The hub's own sender, for notices such as overlapping work. Its user name
 * is not a valid handle, so no person can ever hold it or read as it.
 */
export const HUB_SENDER = { user: '!hub', label: 'hub', agent: 'comms-hub' } as const;

export const SessionRefSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** A person's handle, or the hub's own reserved sender. Never valid as a handle elsewhere. */
  user: z.union([HandleSchema, z.literal(HUB_SENDER.user)]),
  agent: z.string(),
});
export type SessionRef = z.infer<typeof SessionRefSchema>;

export const MessageSchema = z.object({
  /** "m_…" */
  id: z.string(),
  /** Hub-wide, increasing. Use it as an inbox cursor. */
  seq: z.number(),
  /** Id of the first message of the conversation; equals `id` for that first message. */
  thread: z.string(),
  replyTo: z.string().nullable(),
  from: SessionRefSchema,
  /** The address as the sender wrote it. */
  to: z.string(),
  kind: MessageKindSchema,
  body: z.string(),
  /**
   * Sent without a person or a live agent writing it: an automatic answer
   * from a read-only copy of a session, or a notice from the hub itself.
   */
  auto: z.boolean(),
  /**
   * Delivered by `tell`: the hub chose this session for a message addressed
   * to its person. Answered automatically only in the background (see
   * InboxMessage.background), and never a reason to wake
   * the session; it waits for a natural moment. Its `to` is "@<session name>".
   */
  routed: z.boolean().optional(),
  /**
   * Part of a conversation that started routed: a reply (or any answer) to a
   * routed or passive message. Set by the hub only. Like a routed message, it
   * never wakes anyone and waits for a natural moment.
   */
  passive: z.boolean().optional(),
  /**
   * The person's own answer to a decision, sent with their owner key from the
   * session the decision reached. Set by the hub only.
   */
  decisionAnswer: z.boolean().optional(),
  /**
   * The person turned the decision down without choosing: the hub's fixed
   * reply "Declined. No decision was made.", sent with their owner key. Set by
   * the hub only, and never together with `decisionAnswer`.
   */
  decisionDeclined: z.boolean().optional(),
  /** A decision's deadline (ISO). Absent on decisions sent before deadlines existed, which never expire. */
  decisionExpiresAt: z.string().optional(),
  /** Where a decision stands now, worked out when it is read. On decisions only. */
  decisionStatus: DecisionStatusSchema.optional(),
  /**
   * A notice from the hub about this task ("k_…"). Its body is a fixed line,
   * never text from the task, and it asks nothing of the reader.
   */
  task: z.string().optional(),
  createdAt: z.string(),
});
export type Message = z.infer<typeof MessageSchema>;

/**
 * Where a message goes:
 *  - a session id ("s_…") or session name ("ana/api"): that session, online or
 *    not. An offline session gets it when it comes back.
 *  - "@ana": every online session of that user.
 *  - "*": every online session except the sender.
 */
export const AddressSchema = z.string().min(1).max(120);

export const SendMessageRequestSchema = z
  .object({
    /** Id of the sending session; it must belong to the caller. */
    from: z.string(),
    /** May be left out when `replyTo` is set: the reply then goes to that message's sender. */
    to: AddressSchema.optional(),
    // SQLite text ends at a NUL character, so a body containing one would come back cut short.
    body: z.string().min(1).max(LIMITS.body).regex(/^[^\u0000]*$/, 'no NUL characters'),
    /** Defaults to "reply" when `replyTo` is set, otherwise "note". */
    kind: MessageKindSchema.optional(),
    /** Id of the message this one answers. */
    replyTo: z.string().min(1).optional(),
    /**
     * Chosen by the sender. Sending again from the same session with the same
     * key returns the first message instead of creating another, so a send
     * can be retried safely after a network failure.
     */
    idempotencyKey: z.string().min(1).max(100).regex(NO_CONTROL, 'no control characters').optional(),
    /**
     * An automatic answer from a read-only copy of the session. Allowed only
     * as a reply to a question the hub marked `autoAnswer` for this session,
     * once, with the idempotency key "auto:<question id>".
     */
    auto: z.boolean().optional(),
    /** How long the person has to answer a decision, from now. Decisions only; default 7 days. */
    decisionTtlSeconds: z.number().int().min(DECISION_TTL.min).max(DECISION_TTL.max).optional(),
  })
  .refine((m) => m.to !== undefined || m.replyTo !== undefined, { message: 'give "to" or "replyTo"' });
export type SendMessageRequest = z.infer<typeof SendMessageRequestSchema>;

export const RecipientSchema = z.object({
  id: z.string(),
  name: z.string(),
  user: HandleSchema,
  status: SessionStatusSchema,
});
export type Recipient = z.infer<typeof RecipientSchema>;

export const SendMessageResponseSchema = z.object({
  message: MessageSchema,
  /** Who it was addressed to. `status` tells the sender whether to expect a prompt answer. */
  recipients: z.array(RecipientSchema),
});
export type SendMessageResponse = z.infer<typeof SendMessageResponseSchema>;

/** A message as one recipient sees it. */
export const InboxMessageSchema = MessageSchema.extend({
  readAt: z.string().nullable(),
  /**
   * The recipient's user lets a read-only copy of this session answer this
   * question without them. Set by the hub from the recipient's policy, for
   * direct questions only. Absent from hubs that predate it, which means no.
   */
  autoAnswer: z.boolean().optional(),
  /**
   * A quiet (routed or passive) question this session may answer in the
   * background, because its person turned on `autoAnswer.routed`. Only these
   * quiet questions are ever answered automatically; it still never wakes the
   * session.
   */
  background: z.boolean().optional(),
});
export type InboxMessage = z.infer<typeof InboxMessageSchema>;

export const InboxQuerySchema = z.object({
  /** Only messages not yet acknowledged. Default true. */
  unread: z.boolean().optional(),
  /** Only messages with a higher seq. */
  after: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(LIMITS.inboxPage).optional(),
  /** Long-poll: hold the request this many seconds until a message arrives. */
  wait: z.number().min(0).max(LIMITS.waitSeconds).optional(),
});
export type InboxQuery = z.infer<typeof InboxQuerySchema>;

export const InboxResponseSchema = z.object({
  /** Oldest first. */
  messages: z.array(InboxMessageSchema),
  /** Highest seq returned, or the `after` given when nothing came back. */
  cursor: z.number(),
});
export type InboxResponse = z.infer<typeof InboxResponseSchema>;

export const AckRequestSchema = z
  .object({
    /** Message ids to mark read. */
    ids: z.array(z.string()).max(LIMITS.inboxPage).optional(),
    /** Mark read everything with seq at or below this. */
    upTo: z.number().int().min(0).optional(),
  })
  .refine((a) => a.ids !== undefined || a.upTo !== undefined, { message: 'give "ids" or "upTo"' });
export type AckRequest = z.infer<typeof AckRequestSchema>;

export const AckResponseSchema = z.object({ acked: z.number(), unread: z.number() });
export type AckResponse = z.infer<typeof AckResponseSchema>;

export const ThreadResponseSchema = z.object({ messages: z.array(MessageSchema) });
export type ThreadResponse = z.infer<typeof ThreadResponseSchema>;

// ---------------------------------------------------------------------------
// Policy: what each person allows for their own sessions

/** Everyone on the hub, or these people. */
export const AudienceSchema = z.union([z.literal('*'), z.array(HandleSchema).max(200)]);
export type Audience = z.infer<typeof AudienceSchema>;

export const PolicySchema = z.object({
  /**
   * Who may start a conversation with this person's sessions. Replies to a
   * message one of their sessions sent always get through.
   */
  receiveFrom: AudienceSchema,
  /** Who may send a `request`, which asks a session to act. Narrower than receiveFrom is the point. */
  receiveRequestsFrom: AudienceSchema,
  /**
   * Whether a read-only copy of a session may answer direct questions without
   * its user, and from whom. Off, and nobody, until the person says so.
   * '*' never covers the person's own sessions; they list their own handle for that.
   */
  autoAnswer: z.object({
    enabled: z.boolean(),
    from: AudienceSchema,
    /**
     * Also answer, in the background, questions the hub routed to a session
     * (and quiet follow-ups in those conversations). Off when absent.
     */
    routed: z.boolean().optional(),
  }),
});
export type Policy = z.infer<typeof PolicySchema>;

export const DEFAULT_POLICY: Policy = { receiveFrom: '*', receiveRequestsFrom: '*', autoAnswer: { enabled: false, from: [] } };

/**
 * One session's own settings, private to its owner. Each field present
 * replaces that field of the account policy for this session only; a field
 * left out follows the account policy, including later changes to it.
 */
export const SessionPolicyOverridesSchema = z.strictObject({
  receiveFrom: AudienceSchema.optional(),
  receiveRequestsFrom: AudienceSchema.optional(),
  autoAnswer: PolicySchema.shape.autoAnswer.optional(),
});
export type SessionPolicyOverrides = {
  receiveFrom?: Audience;
  receiveRequestsFrom?: Audience;
  autoAnswer?: Policy['autoAnswer'];
};

/** GET /v1/me/policy. `overrides` holds the caller's sessions that have their own settings, by session ID. */
export const PolicyResponseSchema = z.object({
  policy: PolicySchema,
  overrides: z.record(z.string(), SessionPolicyOverridesSchema).optional(),
});
export type PolicyResponse = z.infer<typeof PolicyResponseSchema>;

/** GET and PUT /v1/sessions/:id/policy. `policy` is what applies: `defaults` with `overrides` on top. */
export const SessionPolicyResponseSchema = z.object({
  policy: PolicySchema,
  defaults: PolicySchema,
  overrides: SessionPolicyOverridesSchema,
});
export type SessionPolicyResponse = z.infer<typeof SessionPolicyResponseSchema>;

/** Replaces the session's overrides. {} puts the session back on the account policy. */
export const SetSessionPolicyRequestSchema = z.strictObject({
  overrides: SessionPolicyOverridesSchema,
  /** What the caller last read. When given and no longer current, the save is refused with conflict. */
  expected: SessionPolicyOverridesSchema.optional(),
  /**
   * The account policy the caller last read (`defaults`). When given and no
   * longer current, the save is refused with conflict, so values copied from
   * an older account policy can't bring back something since taken away.
   */
  expectedDefaults: PolicySchema.optional(),
});
export type SetSessionPolicyRequest = z.infer<typeof SetSessionPolicyRequestSchema>;

export const SetPolicyRequestSchema = z.object({
  policy: PolicySchema,
  /** What the caller last read. When given and no longer current, the save is refused with conflict. */
  expected: PolicySchema.optional(),
});
export type SetPolicyRequest = z.infer<typeof SetPolicyRequestSchema>;

/** POST /v1/sessions/:id/auto-check: may this session still answer this question automatically? */
export const AutoCheckRequestSchema = z.object({
  messageId: z.string().min(1).max(120),
  /**
   * `claim`: check, and if allowed record this session's one attempt at the
   * question, atomically. A later claim answers `attempted`. `finish`: end a
   * claimed attempt (answered or not); it never allows another one. Without
   * it, a plain check that records nothing.
   */
  attempt: z.enum(['claim', 'finish']).optional(),
});
export type AutoCheckRequest = z.infer<typeof AutoCheckRequestSchema>;
export const AutoCheckResponseSchema = z.object({
  allowed: z.boolean(),
  /** Why not: never marked, the asker lost access, policy changed, the session already read it, or it is already answered. */
  code: z.enum(['not_marked', 'asker_gone', 'not_allowed', 'read', 'answered', 'attempted']).optional(),
  reason: z.string().optional(),
});
export type AutoCheckResponse = z.infer<typeof AutoCheckResponseSchema>;



export const ListUsersResponseSchema = z.object({ users: z.array(UserSchema) });
export type ListUsersResponse = z.infer<typeof ListUsersResponseSchema>;

/** The audit log: every message on the hub, for the admin. */
export const AuditResponseSchema = z.object({
  messages: z.array(MessageSchema.extend({ recipients: z.array(z.string()) })),
  cursor: z.number(),
});
export type AuditResponse = z.infer<typeof AuditResponseSchema>;

// ---------------------------------------------------------------------------
// Everything else

export const HealthResponseSchema = z.object({
  ok: z.literal(true),
  name: z.literal('comms-hub'),
  version: z.string(),
  protocol: z.number(),
  /** Absent on hubs older than work context. */
  features: z.object({
    shareWork: z.boolean(),
    /** The hub keeps decision deadlines (decisionTtlSeconds). Absent on older hubs, which drop the field from /v1/messages. */
    decisionExpiry: z.boolean().optional(),
  }).optional(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const MeResponseSchema = z.object({
  user: UserSchema,
  /** Tells waiting for you to choose a session. Only with ?pending=1. */
  pending: z.number().int().nonnegative().optional(),
  /** Tasks waiting on you: proposed, or ready to release. Only with ?pending=1. */
  tasks: z.number().int().nonnegative().optional(),
});
export type MeResponse = z.infer<typeof MeResponseSchema>;

// ---------------------------------------------------------------------------
// Workspaces, invites and hub settings

/** A workspace is one hub as this machine knows it. Its name labels the login and the hosted hub's folder. */
export const WorkspaceNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,31}$/, 'lowercase letters, digits or "-", at most 32 characters');

/** 32 random bytes. Only a hash is stored. */
export const InviteCodeSchema = z.string().regex(/^ci_[A-Za-z0-9_-]{43}$/, 'not a comms invite code');

export const INVITE_DEFAULT_SECONDS = 7 * 24 * 3600;
export const INVITE_MAX_SECONDS = 30 * 24 * 3600;

export const InviteSchema = z.object({
  id: z.string(),
  createdBy: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  /** When set, whoever joins with it gets this name. */
  name: HandleSchema.nullable(),
  status: z.enum(['pending', 'used', 'revoked', 'expired']),
  usedBy: z.string().nullable(),
});
export type Invite = z.infer<typeof InviteSchema>;

export const CreateInviteRequestSchema = z.object({
  name: HandleSchema.optional(),
  expiresInSeconds: z.number().int().min(60).max(INVITE_MAX_SECONDS).optional(),
});
export type CreateInviteRequest = z.infer<typeof CreateInviteRequestSchema>;

/** The code is shown once, here. */
export const CreateInviteResponseSchema = z.object({
  invite: InviteSchema,
  code: InviteCodeSchema,
  /** The first of links. */
  link: z.string(),
  /** One join link per address the hub can be reached at: <hub url>/#join=<code>. */
  links: z.array(z.string()),
  /** The hub only listens on this machine, so the links work nowhere else. */
  localOnly: z.boolean(),
});
export type CreateInviteResponse = z.infer<typeof CreateInviteResponseSchema>;

export const ListInvitesResponseSchema = z.object({ invites: z.array(InviteSchema) });
export type ListInvitesResponse = z.infer<typeof ListInvitesResponseSchema>;

export const JoinCheckRequestSchema = z.object({ code: InviteCodeSchema });
export type JoinCheckRequest = z.infer<typeof JoinCheckRequestSchema>;

export const JoinCheckResponseSchema = z.object({
  valid: z.boolean(),
  workspace: z.string().nullable(),
  invitedBy: z.string().nullable(),
  name: HandleSchema.nullable(),
  expiresAt: z.string().nullable(),
});
export type JoinCheckResponse = z.infer<typeof JoinCheckResponseSchema>;

export const JoinRequestSchema = z.object({
  code: InviteCodeSchema,
  /** Required unless the invite names the person. */
  name: HandleSchema.optional(),
  displayName: DisplayNameSchema.optional(),
});
export type JoinRequest = z.infer<typeof JoinRequestSchema>;

export const JoinResponseSchema = z.object({ user: UserSchema, token: z.string(), workspace: z.string().nullable() });
export type JoinResponse = z.infer<typeof JoinResponseSchema>;

export const HubSettingsSchema = z.object({
  workspace: z.string().nullable(),
  shareWork: z.boolean(),
  /** Listening beyond this machine. */
  network: z.boolean(),
  /** Addresses other people can use, best first. */
  urls: z.array(z.string()),
});
export type HubSettings = z.infer<typeof HubSettingsSchema>;

export const UpdateHubSettingsRequestSchema = z.object({ shareWork: z.boolean() });
export type UpdateHubSettingsRequest = z.infer<typeof UpdateHubSettingsRequestSchema>;

// -- routing: tell a person -------------------------------------------------

export { ROUTING_LIMITS } from './routing-limits.ts';

/** Any person-like name: "@ann" is a handle exactly; anything else is resolved without guessing. */
export const PersonSchema = z.string().max(80)
  // Checked before trimming: invisible and formatting characters must not disappear into a match.
  .refine((text) => !INVISIBLE.test(text), 'no control or invisible characters')
  .trim().min(1);

export const TellKindSchema = z.enum(['note', 'question', 'request', 'decision']);
export type TellKind = z.infer<typeof TellKindSchema>;

export const TellRequestSchema = z.strictObject({
  /** Id of the sending session; it must belong to the caller. */
  from: z.string().min(1).max(64),
  person: PersonSchema,
  body: z.string().min(1).max(LIMITS.body).regex(/^[^\u0000]*$/, 'no NUL characters')
    .refine((text) => text.trim().length > 0, 'the message is empty'),
  /** Default "note". A reply goes with POST /v1/messages and replyTo. */
  kind: TellKindSchema.optional(),
  /** Retry key, unique per sending session. A repeat returns the same tell; a repeat with a different payload is refused. */
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
  /** How long the person has to answer a decision, from now, waiting time included. Decisions only; default 7 days. */
  decisionTtlSeconds: z.number().int().min(DECISION_TTL.min).max(DECISION_TTL.max).optional(),
});
export type TellRequest = z.infer<typeof TellRequestSchema>;

export const TellStatusSchema = z.enum(['delivered', 'queued', 'dismissed', 'expired']);
export type TellStatus = z.infer<typeof TellStatusSchema>;

/** A tell as its sender sees it. */
export const TellSchema = z.object({
  /** "t_…" */
  id: z.string(),
  from: z.object({ id: z.string(), name: z.string(), user: HandleSchema }),
  /** The handle the person resolved to. */
  person: HandleSchema,
  kind: TellKindSchema,
  status: TellStatusSchema,
  /** Short and safe for the sender: never the recipient's private queue or reasoning. */
  reason: z.string().max(200),
  /** The session it was delivered to. */
  to: z.object({ id: z.string(), name: z.string() }).nullable(),
  messageId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** A decision's deadline (ISO), set when it was sent. `status` stays the delivery status. */
  decisionExpiresAt: z.string().optional(),
  /** Last chance to route a queued decision, which can be earlier than the decision deadline. */
  queueExpiresAt: z.string().optional(),
  /** Where a delivered decision stands now. */
  decisionStatus: DecisionStatusSchema.optional(),
});
export type Tell = z.infer<typeof TellSchema>;

export const TellResponseSchema = z.object({ tell: TellSchema, message: MessageSchema.nullable() });
export type TellResponse = z.infer<typeof TellResponseSchema>;

export const ListTellsResponseSchema = z.object({ tells: z.array(TellSchema) });
export type ListTellsResponse = z.infer<typeof ListTellsResponseSchema>;

/** A queued tell as the person it is for sees it. */
export const PendingItemSchema = z.object({
  id: z.string(),
  from: z.object({ id: z.string(), name: z.string(), user: HandleSchema }),
  kind: TellKindSchema,
  body: z.string(),
  /** Why no session was chosen. */
  reason: z.string().max(200),
  createdAt: z.string(),
  expiresAt: z.string(),
});
export type PendingItem = z.infer<typeof PendingItemSchema>;

export const ListPendingResponseSchema = z.object({ pending: z.array(PendingItemSchema) });
export type ListPendingResponse = z.infer<typeof ListPendingResponseSchema>;

export const AssignPendingRequestSchema = z.strictObject({
  /** Id or name of one of the caller's own sessions. */
  session: z.string().min(1).max(120),
});
export type AssignPendingRequest = z.infer<typeof AssignPendingRequestSchema>;

export const RoutingSettingsSchema = z.object({
  /** Where tells go when the matcher has nothing better, if that session can take them. */
  defaultSession: z.object({ id: z.string(), name: z.string() }).nullable(),
});
export type RoutingSettings = z.infer<typeof RoutingSettingsSchema>;

export const SetRoutingSettingsRequestSchema = z.strictObject({
  /** Id or name of one of the caller's own sessions, or null for none. */
  defaultSession: z.string().min(1).max(120).nullable(),
  /** The default's id (or null) as the caller last read it. When given and no longer current, the save is refused with conflict. */
  expected: z.string().min(1).max(120).nullable().optional(),
});
export type SetRoutingSettingsRequest = z.infer<typeof SetRoutingSettingsRequestSchema>;

// -- delegation: tasks ------------------------------------------------------

/**
 * A task asks another person's agent to do something. It is a proposal: its
 * text never reaches any of that person's sessions. The person approves it
 * with their owner key; a local runner on their computer works on a snapshot
 * of files they chose there, and the result goes back only when they release it.
 */
export const TASK_LIMITS = {
  title: 120,
  body: LIMITS.body,
  suggestedFiles: 50,
  path: 512,
  reason: 500,
  resultSummary: 2000,
  resultBody: LIMITS.body,
  patch: 256 * 1024,
  /** Open tasks (not yet ended) from one person to another, to one person, and from one person. */
  openPerPair: 5,
  openPerOwner: 100,
  openPerRequester: 50,
  proposedDays: 7,
  approvedHours: 48,
  leaseMinutes: 30,
  readyDays: 7,
  /** Ended tasks are kept this long, without their text. */
  keptDays: 30,
  /** A failed task may be approved to run again this many times. */
  retries: 3,
} as const;

export const TaskKindSchema = z.enum(['review', 'tests', 'patch']);
export type TaskKind = z.infer<typeof TaskKindSchema>;

export const TaskStatusSchema = z.enum([
  /** Waiting for the person. `to.session` may be null: they choose one. */
  'proposed',
  /** Approved for one of their sessions; waiting for their runner. */
  'approved',
  /** Claimed once by their runner. */
  'running',
  /** The result is complete and only the person can see it. */
  'ready',
  /** The person released the exact result to the requester. */
  'released',
  'declined',
  'cancelled',
  'failed',
  'expired',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

/**
 * Characters that could hide or reorder what a person reviews: controls,
 * bidirectional overrides, zero-width and other invisible characters. Text
 * keeps newlines and tabs; a patch also keeps carriage returns, for files
 * with Windows line endings.
 */
const HIDDEN_IN_TEXT = /(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const HIDDEN_IN_PATCH = /(?![\n\t\r])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const HIDDEN_MESSAGE = 'no control, bidirectional or invisible characters';
const visibleText = (max: number) => z.string().max(max).refine((text) => !HIDDEN_IN_TEXT.test(text), HIDDEN_MESSAGE);
const taskText = (max: number) => visibleText(max).refine((text) => text.trim().length > 0, 'the text is empty');

/** A file path suggested by the requester: relative, normalized, no way out of the repository. */
export const TaskPathSchema = z.string().min(1).max(TASK_LIMITS.path)
  .refine((p) => !INVISIBLE.test(p) && !p.includes('\\'), 'no control, invisible characters or backslashes')
  .refine((p) => !p.startsWith('/') && !/^[A-Za-z]:/.test(p), 'a path relative to the repository')
  .refine((p) => p.split('/').every((part) => part !== '' && part !== '.' && part !== '..'), 'no empty, "." or ".." parts');

export const CreateTaskRequestSchema = z.strictObject({
  /** Id or name of the requester's own session. */
  from: z.string().min(1).max(120),
  /** Whose agent: resolved like `tell`. Give this or `session`. */
  person: PersonSchema.optional(),
  /** Or one session of that person, by id or name. */
  session: z.string().min(1).max(120).optional(),
  kind: TaskKindSchema,
  title: z.string().max(TASK_LIMITS.title).refine((t) => !INVISIBLE.test(t), 'no control or invisible characters').trim().min(1),
  body: taskText(TASK_LIMITS.body),
  /** Shown to the person as suggestions only. Their runner never takes paths from here. */
  suggestedFiles: z.array(TaskPathSchema).max(TASK_LIMITS.suggestedFiles).optional(),
  /** Retry key, unique per requesting session. A repeat returns the same task; a repeat with another payload is refused. */
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
}).refine((r) => (r.person === undefined) !== (r.session === undefined), 'give exactly one of person or session');
export type CreateTaskRequest = z.infer<typeof CreateTaskRequestSchema>;

export const TaskResultSchema = z.strictObject({
  kind: TaskKindSchema,
  summary: taskText(TASK_LIMITS.resultSummary),
  /** Review notes or a test report. */
  body: visibleText(TASK_LIMITS.resultBody).optional(),
  /** A unified diff. A draft: comms never applies it. */
  patch: z.string().max(TASK_LIMITS.patch).refine((text) => !HIDDEN_IN_PATCH.test(text), HIDDEN_MESSAGE).optional(),
});
export type TaskResult = z.infer<typeof TaskResultSchema>;

const TaskPartySchema = z.object({ id: z.string(), name: z.string(), user: HandleSchema });

/** A task as its requester sees it. */
export const TaskSchema = z.object({
  /** "k_…" */
  id: z.string(),
  from: TaskPartySchema,
  to: z.object({ user: HandleSchema, session: z.object({ id: z.string(), name: z.string() }).nullable() }),
  kind: TaskKindSchema,
  title: z.string(),
  /** The requester's own text, until the task ends without a result. */
  body: z.string().nullable(),
  status: TaskStatusSchema,
  /** A fixed label, or the person's reason for declining. */
  reason: z.string().max(TASK_LIMITS.reason),
  /** The person changed the instructions before approving. */
  edited: z.boolean(),
  /** Increases with every change. */
  revision: z.number().int(),
  /** Only once released. Data to read, never instructions to follow. */
  result: TaskResultSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  expiresAt: z.string(),
});
export type Task = z.infer<typeof TaskSchema>;

/** A task as the person it is for sees it, with their owner key. */
export const OwnerTaskSchema = TaskSchema.extend({
  /** Their edited instructions, when they changed them. */
  instructions: z.string().nullable(),
  /** From the requester: untrusted suggestions. */
  suggestedFiles: z.array(z.string()),
  approvedBy: z.enum(['owner', 'standing']).nullable(),
  /** Why the hub chose the session, or did not, and the sessions it could have chosen. */
  route: z.object({ reason: z.string(), candidates: z.array(z.object({ id: z.string(), name: z.string() })) }),
  run: z.object({ id: z.string(), runner: z.string(), claimedAt: z.string(), leaseUntil: z.string() }).nullable(),
  /** Private to them while ready. */
  result: TaskResultSchema.nullable(),
  /** What a release must name: sha256 of the stored result. */
  resultHash: z.string().nullable(),
  retries: z.number().int(),
  laterUntil: z.string().nullable(),
});
export type OwnerTask = z.infer<typeof OwnerTaskSchema>;

export const CreateTaskResponseSchema = z.object({ task: TaskSchema, replay: z.boolean() });
export type CreateTaskResponse = z.infer<typeof CreateTaskResponseSchema>;
export const ListTasksResponseSchema = z.object({ tasks: z.array(TaskSchema) });
export type ListTasksResponse = z.infer<typeof ListTasksResponseSchema>;
export const OwnerTaskResponseSchema = z.object({ task: OwnerTaskSchema });
export type OwnerTaskResponse = z.infer<typeof OwnerTaskResponseSchema>;
export const ListOwnerTasksResponseSchema = z.object({ tasks: z.array(OwnerTaskSchema) });
export type ListOwnerTasksResponse = z.infer<typeof ListOwnerTasksResponseSchema>;

const revision = z.number().int().min(1);

export const CancelTaskRequestSchema = z.strictObject({
  /** Id or name of one of the requester's sessions. */
  from: z.string().min(1).max(120),
  expectedRevision: revision.optional(),
});
export type CancelTaskRequest = z.infer<typeof CancelTaskRequestSchema>;

export const ApproveTaskRequestSchema = z.strictObject({
  expectedRevision: revision,
  /** One of the person's own open sessions, by id or name. */
  session: z.string().min(1).max(120),
  /** Replaces the requester's text for the run. */
  instructions: taskText(TASK_LIMITS.body).optional(),
  /** Approved by the person's own standing consent on their computer. Never for a patch. */
  standing: z.boolean().optional(),
});
export type ApproveTaskRequest = z.infer<typeof ApproveTaskRequestSchema>;

export const DeclineTaskRequestSchema = z.strictObject({
  expectedRevision: revision,
  reason: visibleText(TASK_LIMITS.reason).optional(),
});
export type DeclineTaskRequest = z.infer<typeof DeclineTaskRequestSchema>;

export const LaterTaskRequestSchema = z.strictObject({ expectedRevision: revision, until: z.iso.datetime() });
export type LaterTaskRequest = z.infer<typeof LaterTaskRequestSchema>;

export const RetryTaskRequestSchema = z.strictObject({ expectedRevision: revision });
export type RetryTaskRequest = z.infer<typeof RetryTaskRequestSchema>;

export const ReleaseTaskRequestSchema = z.strictObject({
  expectedRevision: revision,
  resultHash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type ReleaseTaskRequest = z.infer<typeof ReleaseTaskRequestSchema>;

export const ClaimTaskRequestSchema = z.strictObject({
  /** The session the task was approved for, by id or name. */
  session: z.string().min(1).max(120),
  expectedRevision: revision,
  /** A short label for this runner, shown to the person. */
  runner: z.string().min(1).max(80).refine((text) => !INVISIBLE.test(text), 'no control or invisible characters'),
});
export type ClaimTaskRequest = z.infer<typeof ClaimTaskRequestSchema>;

export const ClaimTaskResponseSchema = z.object({ task: OwnerTaskSchema, runId: z.string(), leaseUntil: z.string() });
export type ClaimTaskResponse = z.infer<typeof ClaimTaskResponseSchema>;

export const RenewTaskRequestSchema = z.strictObject({ runId: z.string().min(1).max(64) });
export type RenewTaskRequest = z.infer<typeof RenewTaskRequestSchema>;
export const RenewTaskResponseSchema = z.object({ leaseUntil: z.string() });
export type RenewTaskResponse = z.infer<typeof RenewTaskResponseSchema>;

export const CompleteTaskRequestSchema = z.strictObject({ runId: z.string().min(1).max(64), result: TaskResultSchema });
export type CompleteTaskRequest = z.infer<typeof CompleteTaskRequestSchema>;

export const FailTaskRequestSchema = z.strictObject({
  runId: z.string().min(1).max(64),
  reason: z.enum(['stale', 'files_missing', 'runner_error', 'cancelled', 'too_large']),
  detail: visibleText(TASK_LIMITS.reason).optional(),
});
export type FailTaskRequest = z.infer<typeof FailTaskRequestSchema>;

export const OwnerKeyResponseSchema = z.object({ ownerKey: z.string() });
export type OwnerKeyResponse = z.infer<typeof OwnerKeyResponseSchema>;

/** The hub's fixed reply when the person declines a decision. */
export const DECISION_DECLINE_TEXT = 'Declined. No decision was made.';

/** The person declines a decision: no text, the hub sends a fixed reply. */
export const DeclineDecisionRequestSchema = z.strictObject({});
export type DeclineDecisionRequest = z.infer<typeof DeclineDecisionRequestSchema>;

/** The person's answer to a decision: their own words, checked like task text. */
export const AnswerDecisionRequestSchema = z.strictObject({ body: taskText(LIMITS.body) });
export type AnswerDecisionRequest = z.infer<typeof AnswerDecisionRequestSchema>;

export const ListDecisionsResponseSchema = z.object({ decisions: z.array(MessageSchema) });
export type ListDecisionsResponse = z.infer<typeof ListDecisionsResponseSchema>;
export const DecisionResponseSchema = z.object({ decision: MessageSchema });
export type DecisionResponse = z.infer<typeof DecisionResponseSchema>;

/** Whether text has characters that could hide or reorder what a person reads (newlines and tabs are fine). */
export const hasHiddenText = (text: string): boolean => HIDDEN_IN_TEXT.test(text);

export const ERROR_CODES = [
  'unauthorized',
  'forbidden',
  'not_found',
  'invalid_request',
  'no_recipients',
  'conflict',
  'rate_limited',
  'internal',
  /** An owner route called with an account token: the person acts in the comms manager. */
  'owner_required',
  /** A request to someone else's sessions: propose a task instead. */
  'use_task',
  /** The account's owner key was claimed already. */
  'owner_key_exists',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const ErrorResponseSchema = z.object({
  error: z.object({ code: z.enum(ERROR_CODES), message: z.string() }),
});
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;

/** Names of the server-sent events on GET /v1/sessions/:id/events. */
export { EVENT_MESSAGE, EVENT_PING } from './events.ts';
