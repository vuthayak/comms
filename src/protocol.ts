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

export const UserSchema = z.object({
  name: HandleSchema,
  displayName: z.string().max(80).nullable(),
  createdAt: z.string(),
});
export type User = z.infer<typeof UserSchema>;

export const CreateUserRequestSchema = z.object({
  name: HandleSchema,
  displayName: z.string().min(1).max(80).optional(),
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
});
export type UpdateSessionRequest = z.infer<typeof UpdateSessionRequestSchema>;

export const SessionResponseSchema = z.object({ session: SessionSchema });
export type SessionResponse = z.infer<typeof SessionResponseSchema>;

export const HeartbeatResponseSchema = z.object({ session: SessionSchema, unread: z.number() });
export type HeartbeatResponse = z.infer<typeof HeartbeatResponseSchema>;

export const ListSessionsResponseSchema = z.object({ sessions: z.array(SessionSchema) });
export type ListSessionsResponse = z.infer<typeof ListSessionsResponseSchema>;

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
export const MessageKindSchema = z.enum(['note', 'question', 'request', 'reply']);
export type MessageKind = z.infer<typeof MessageKindSchema>;

export const SessionRefSchema = z.object({
  id: z.string(),
  name: z.string(),
  user: HandleSchema,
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
export const InboxMessageSchema = MessageSchema.extend({ readAt: z.string().nullable() });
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
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const MeResponseSchema = z.object({ user: UserSchema });
export type MeResponse = z.infer<typeof MeResponseSchema>;

export const ERROR_CODES = [
  'unauthorized',
  'forbidden',
  'not_found',
  'invalid_request',
  'no_recipients',
  'conflict',
  'rate_limited',
  'internal',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const ErrorResponseSchema = z.object({
  error: z.object({ code: z.enum(ERROR_CODES), message: z.string() }),
});
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;

/** Names of the server-sent events on GET /v1/sessions/:id/events. */
export { EVENT_MESSAGE, EVENT_PING } from './events.ts';
