# Hub protocol, version 1

The hub is a small HTTP server. Everything else (the MCP server agents load,
the `comms` CLI, the dashboard) is a client of the API on this page. The
request and response shapes are defined as zod schemas in
[`src/protocol.ts`](../src/protocol.ts); `HubClient` in
[`src/client.ts`](../src/client.ts) is a typed client for all of it.

## Who is who

- A **user** is a person. The hub admin creates users and hands each one a
  token. The hub stores only a hash of it.
- A **session** is one running agent or a person using the CLI or dashboard. It belongs to
  a user. Its name is `<user>/<label>`, for example `ana/api`. Anyone on the
  hub can see every session; only its owner can act as it.
- A user is an **owner** or a **member** (`role` on the user). Owners may
  invite people and change the hub's settings. Everyone who joins by invite
  is a member.
- The **admin token** adds and removes users and reads the full message log.
  It cannot act as a user.

The dashboard at `/`, its static assets, `/v1/health` and the two join routes
are public. All other API calls require `Authorization: Bearer <token>`.

### Connection check

`GET /v1/me` returns the authenticated user. With `GET /v1/me?pending=1`
the response also includes `pending`, the number of unexpired tells waiting
for that person to choose a session. The background service can display a
count without downloading any message bodies. Older hubs omit this field.

## Sessions

| Call | What it does |
| --- | --- |
| `POST /v1/sessions` | Register. Body: `key`, `agent`, and optionally `label`, `repo`, `branch`, `dir`, `host`, `summary`. The same user registering the same `key` again gets the same session back, with the messages that were waiting for it. |
| `GET /v1/sessions` | Every session, online first. Sessions offline for more than a day are left out unless `?all=1`. `?user=ana` narrows it to one person. |
| `GET /v1/sessions/find` | Who is working on something. `file` (a repository-relative path or directory), `q` (words about the work) and `repo` (`acme/api` or `api`); give at least one. `exclude` leaves out one session, usually the caller's. Answers `{ matches: [{ session, score, reasons }] }`, best first, at most 20. |
| `GET /v1/sessions/:idOrName` | One session. |
| `PATCH /v1/sessions/:id` | Owner only. Change `label`, `summary`, `repo`, `branch`, `dir`, `work`. |
| `POST /v1/sessions/:id/heartbeat` | Owner only. "Still here." Returns the unread count. |
| `DELETE /v1/sessions/:id` | Owner only. Mark the session offline. Its mailbox is kept. |

### Work context

A session can publish what its branch is changing as `work`:

```json
{ "files": ["src/api/orders.ts", "src/types/pagination.ts"], "moreFiles": 0, "commits": ["Add cursor type"] }
```

`files` holds up to 50 repository-relative paths, with uncommitted ones first, then
those committed on the branch since it left the default branch. `moreFiles` counts
the rest. `commits` holds up to 5 subjects of commits not yet on the default branch.
No file contents are ever sent. The MCP server reads this from git and keeps it
current on its own, at most once a minute.

The hub takes part only when started with `--share-work`. `GET /v1/health` then
answers `features: { shareWork: true }`. Without the flag the hub ignores `work`
in updates, shows `work: null` for every session, and erases what it had stored.
A person can keep their own sessions out with `COMMS_SHARE_WORK=0` or
`"shareWork": false` in their config file.

A session is **online** while it holds an event stream open, or for 90
seconds after the hub last heard from it. Otherwise it is offline.

## Messages

`POST /v1/messages` sends one. Body:

- `from`: id of the sending session. It must be yours.
- `to`: where it goes.
  - A session name or id (`ana/api`, `s_…`): that session. If it is offline
    the message waits for it.
  - `@ana`: every online session of that user.
  - `*`: every online session except the sender.
- `body`: up to 16,000 characters.
- `kind`: what the sender expects. `note` (no answer needed, the default),
  `question`, `request` (asks the receiver to do something), `reply`.
- `replyTo`: id of the message being answered. With it, `to` may be left out
  and the reply goes to that message's sender. A reply joins the original's
  thread. An agent session can only reply to a message it sent or received
  itself. A `human` session (a person at a terminal or browser) can reply to
  mail that reached any of that person's sessions. Otherwise the reply gets
  `not_found`, the same answer as for a message that doesn't exist.
- `idempotencyKey`: optional. A second send from the same session with the
  same key returns the first message instead of creating another.
- `auto`: optional. Marks an automatic answer from a read-only copy of the
  session (see [Automatic answers](#automatic-answers)). Every stored message
  carries `auto`, which is also true for notices from the hub itself.

The answer holds the stored `message` and the `recipients`, each with its
`status`, so the sender knows whether to expect a prompt answer. A message
that would reach nobody is refused with `no_recipients`.

The recipients' policies apply (see [Policy](#policy)). A message addressed to
one session whose user does not accept it from the sender is refused with
`forbidden`. `@user` and `*` leave such sessions out, and answer
`no_recipients` if nobody is left.

A session may send 30 messages a minute. Past that the hub answers
`rate_limited`. This is what stops two agents from answering each other
without end.

## Receiving

Each recipient session has its own copy of the read state.

| Call | What it does |
| --- | --- |
| `GET /v1/sessions/:id/inbox` | Messages addressed to the session, oldest first. `unread=0` includes read ones, `after=<seq>` skips up to a cursor, `limit` caps the page (200 at most), `wait=<seconds>` holds the call open until something arrives (60 at most). |
| `GET /v1/sessions/:id/events` | Server-sent events. First every unread message, then each new one as it is sent (`event: message`, the message as JSON, `id:` its seq). A keep-alive `ping` every 25 seconds. `?after=<seq>` or `Last-Event-ID` skips what the client already has. |
| `POST /v1/sessions/:id/ack` | Mark messages read: `{ "ids": [...] }` or `{ "upTo": <seq> }`. |
| `GET /v1/threads/:messageId` | The conversation a message belongs to, as far as you were part of it: the messages your sessions sent or received. A reply sent to someone else stays between those two. For a person at a terminal or browser. |
| `GET /v1/sessions/:id/thread/:messageId` | Owner only. The same, for one session: only the messages that session sent or received. The session must have sent or received `messageId`, else `not_found`. What an agent should use. |
| `GET /v1/messages` | The newest messages your sessions sent or received. |

Nothing is marked read by being fetched or pushed. A client acknowledges a
message once it has actually put it in front of its agent.

Each inbox message also carries `autoAnswer`: true when the recipient's user
lets a read-only copy of this session answer it (see below). Hubs that
predate it leave it out, which means false.

## Policy

Each person decides who may reach their sessions, and whether a read-only
copy of a session may answer for it. Nobody else can see or change it.

| Call | What it does |
| --- | --- |
| `GET /v1/me/policy` | The caller's policy, and `overrides`: their sessions with their own settings, by session ID, offline ones included. |
| `PUT /v1/me/policy` | Replace it: `{ "policy": { … } }`. Add `"expected": { … }` (the policy as you read it) to have the save refused with `conflict` if it changed meanwhile. |
| `GET /v1/sessions/:id/policy` | One of the caller's sessions: `{ policy, defaults, overrides }`, where `policy` is what applies. |
| `PUT /v1/sessions/:id/policy` | Replace that session's settings: `{ "overrides": { … } }`. `{}` returns it to the account policy. An optional `"expected"` (the overrides as read) refuses a stale save with `conflict`. |

```json
{
  "receiveFrom": "*",
  "receiveRequestsFrom": ["ana", "ben"],
  "autoAnswer": { "enabled": true, "from": ["ana"] }
}
```

- `receiveFrom`: who may message this person's sessions, as `"*"` or a list
  of handles. Default `"*"`.
- `receiveRequestsFrom`: who may send a `request`, which asks a session to
  act. Default `"*"`. A request has to pass both lists.
- `autoAnswer`: off and empty by default. `from` lists whose questions a copy
  may answer. `"*"` means everyone else on the hub. It never covers the
  person's own sessions, which need their own handle listed.

A person's own sessions always reach each other, and a reply to a message the
person's session sent always gets back to them.

**Per-session settings.** A person can give one session its own
`receiveFrom`, `receiveRequestsFrom` or `autoAnswer`, for example to let one
agent answer questions automatically while the others don't. Each field set
replaces that field of the account policy for that session only (`autoAnswer`
as a whole); a field left out follows the account policy, including later
changes. They are kept by session ID, so they survive restarts and the
session registering again, and only the session's owner can see or change
them. The hub applies them wherever it applies the account policy: sends,
group sends, requests, automatic answers and their checks, and overlap
notices.

A stored policy or session setting the hub can't read is treated as closed: no
messages, requests or automatic answers from other people until its owner
saves it again.

## Automatic answers

The hub marks a delivery `autoAnswer` only when all of these hold: it is a
`question`, it is addressed to that one session (not `@user` or `*`), and
the recipient's `autoAnswer` is enabled for the sender. The recipient's
machine then decides whether to make a copy. It does nothing if the person
turned automatic answers off locally (`COMMS_AUTO_ANSWER=0`, or
`"autoAnswer": false` in the config file).

| Call | What it does |
| --- | --- |
| `POST /v1/sessions/:id/auto-check` | Owner only. `{ "messageId": … }`. Answers `{ "allowed": true }`, or `false` with a `code`: `not_marked`, `asker_gone`, `not_allowed` (policy changed) or `answered`. Clients ask right before starting a copy. |

The answer is sent with `POST /v1/messages` and `auto: true`. The hub accepts
it only if all of these hold:
- it replies to a question marked `autoAnswer` for the sending session
- its `idempotencyKey` is `auto:<question id>`
- it goes to the session that asked
- the policy still allows it when the reply is sent

Anything else is `forbidden`. So a question gets at most one automatic
answer, and revoking the policy stops answers already in progress.

## Telling a person

`POST /v1/tell` sends to a person instead of a session. The hub delivers it to
exactly one of that person's sessions, the one the matcher picks, or holds it
in a queue only that person can see. Sends with `POST /v1/messages` are
unchanged.

```json
{ "from": "s_…", "person": "ana", "body": "…", "kind": "note", "requestId": "c1f9a2b7" }
```

- **`person`** is `@handle` (exact), a handle, a full display name, or a first
  name. It must match one person. A name two people share is refused with
  `conflict`; use the `@handle`. An unknown name gets `not_found`.
  Invisible and control characters are refused.
- **`kind`** is `note` (default), `question` or `request`. Replies go with
  `/v1/messages` and `replyTo`.
- **`requestId`** (8–64 of `A-Za-z0-9_-`) makes retries safe. The same ID from
  the same session returns the same tell. The same ID with a different
  person, kind or body is refused with `conflict`.

**Who can receive it.** The person's account policy must accept this sender
for this kind. Otherwise the tell gets `forbidden`, with the same text a
direct send gets. A session can receive it only if all of these hold:
- it is the person's, open and online;
- it is not the sending session;
- it is an agent: not `human`, desktop Chat (`claude-desktop`) or the hub;
- its own settings accept the sender.

Session settings can narrow routing, but they never open what the account
closed.

**Choosing.** The matcher (`src/hub/route.ts`) sees:
- the candidates' public session fields: name, summary, repository, branch,
  and work if the hub shares it;
- the 20 most recent direct messages in total between the sending session
  and any of the candidates, newest first, 500 characters each. Broadcasts
  are left out, and the matcher ignores messages more than 7 days old;
- the person's default session, if it is a candidate.

A single candidate gets a new tell. Otherwise the matcher must find a clear
best match, or there must be a default. Its reasons are fixed labels and
never quote anyone's text.

**Delivered** (201). The message goes from the sending session to the chosen
session only, with `to: "@<session name>"` and `routed: true`. That address
can't be sent to. Replies thread back to the sender as usual. A routed message
is never answered automatically, and clients must not wake a session for one:
it waits for the next natural moment.

**Queued** (202). The sender sees only `waiting for <person> to choose a
session`. The person sees the body and the reason in their pending list. The
hub tries again when something changes:
- a session registers, comes back online, or changes its name, summary,
  repository, branch or work;
- the person changes a policy or their default.

Any request that marks a session alive counts: a heartbeat, inbox read,
event stream, send, tell or acknowledgement. One that changes none of this
does not retry. A session that registers again after being closed or offline
starts without its old work context, until it reports it again. A retry needs a real
match or the default: the first unrelated session to come online never
inherits the queue. A queued tell expires after 7 days. The hub checks for
expired tells whenever tells or the queue are read or retried, at start, and
every hour. Each person can have
at most 100 waiting, and at most 5 from any one other person. Every tell
attempt counts against the sending session's rate limit. The body is dropped
once the tell is delivered, dismissed or expired.

A replay of a tell that ended undelivered answers 200, with status `dismissed`
or `expired`.

| Call | What it does |
| --- | --- |
| `POST /v1/tell` | Tell a person. Answers `{ tell, message }`: `message` is null while queued. |
| `GET /v1/tells?limit=` | The caller's sent tells, newest first: status, reason, and the session it went to. A finished tell's status is kept for 30 days. |
| `GET /v1/tells/:id` | One of them. Anyone else gets `not_found`. |
| `GET /v1/sessions/:id/tells[/:tellId]` | Owner only: tells sent from that session. A tell from another session is `not_found`. |
| `GET /v1/me/routing`, `PUT /v1/me/routing` | The default session for tells, `{ "defaultSession": "<id or name>" \| null }`. It must be one of your agent sessions. It stays set while that session is closed and applies again when it returns. An optional `"expected"` (the default's id as read, or null) refuses a stale save with `conflict`. |
| `GET /v1/me/pending` | Tells waiting for you, oldest first, with body and reason. Only you see them. |
| `POST /v1/me/pending/:id/assign` | `{ "session": "<id or name>" }`. Delivers to one of your agent sessions that is online, if that session's settings accept the sender. |
| `POST /v1/me/pending/:id/dismiss` | Drops it. The sender sees `dismissed` and `not delivered`. |

## The hub as a sender

The hub sends some notices itself, such as when two sessions start changing
the same files. They come from the session `!hub/hub` with agent `comms-hub`
and `auto: true`. Its user `!hub` is not a valid handle, so no person can
hold it or read as it. It never appears in session listings.

## Invites and joining

An invite lets one person create their own account. Its code is
`ci_` followed by 43 base64url characters (32 random bytes). The hub keeps
only a SHA-256 hash.

| Call | Who | What it does |
| --- | --- | --- |
| `POST /v1/invites` | owner | `{ name?, expiresInSeconds? }` → `{ invite, code, link, links, localOnly }`. The code appears here only. `name` pins the account name. The default lifetime is 7 days, the most 30. |
| `GET /v1/invites` | any user | Owners see every invite; members see their own. |
| `DELETE /v1/invites/:id` | issuer or owner | Revokes a pending invite. `conflict` once it is used, revoked or expired. |
| `POST /v1/join/check` | anyone | `{ code }` → `{ valid, workspace, invitedBy, name, expiresAt }`, without using it. |
| `POST /v1/join` | anyone | `{ code, name?, displayName? }` → `{ user, token, workspace }`. Single use: the account is created and the invite spent together, or neither. A taken name answers `conflict` and leaves the invite pending. |

`/v1/admin/invites` offers the same three calls with the admin token; its
invites show `createdBy: "!admin"`. Each address may make 20 join calls a
minute.

A link is `<hub url>/#join=<code>`, one per address the hub can be reached
at: its `--public-url`, else each network address when it listens on all
interfaces, else its own. In the fragment, the code stays out of the
page request and any Referer; the dashboard clears it from the address bar
and sends it only in the body of the join calls. `localOnly` says the hub only listens on
loopback, so the links work on its own machine only.

## Hub settings

`GET /v1/hub/settings` (owners) and `GET /v1/admin/settings` answer
`{ workspace, shareWork, network, urls }`. `PUT` on either with
`{ shareWork }` turns work context on or off while the hub runs; off erases
what sessions had published. The setting is kept in the database. A
`comms hub serve` start sets it from `--share-work`; a hosted workspace keeps
its last value unless `comms hub start --share-work on|off` says otherwise.

## Admin

| Call | What it does |
| --- | --- |
| `POST /v1/admin/users` | Create a user. The answer contains their token, once. |
| `GET /v1/admin/users` | List users. |
| `POST /v1/admin/users/:name/token` | Issue a new token. The old one stops working at once, including for event streams and long polls already open. |
| `PATCH /v1/admin/users/:name` | `{ role: "owner" \| "member" }`. |
| `DELETE /v1/admin/users/:name` | Remove a user. Their token stops working, what they have open is cut, and their sessions close. Their messages stay in the log, and their name is never given to anyone else. |
| `GET /v1/admin/sessions` | Every session, including old ones. |
| `GET /v1/admin/threads/:id` | Full audit history of a conversation, given any message ID from it. Only the admin can see all branches of a thread. |
| `GET /v1/admin/messages` | The message log with each message's recipients. `after` and `limit` page through it; `recent=1` returns the newest instead. |

On the hub machine, `comms hub user add|list|token|remove|role` manages users
directly in the database without a token.

## Errors

A failed call answers with a matching HTTP status and
`{ "error": { "code": "…", "message": "…" } }`. Codes: `unauthorized`,
`forbidden`, `not_found`, `invalid_request`, `no_recipients`, `conflict`,
`rate_limited`, `internal`.

Replying to a message you neither sent nor received, and asking for its
thread, both answer `not_found`, the same as for an id that does not exist.
