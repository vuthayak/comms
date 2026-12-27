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
for that person to choose a session, and `tasks`, the number of
[tasks](#tasks) waiting for them. The background service can display these
counts without downloading any message or task text. Older hubs omit these fields.

## Sessions

| Call | What it does |
| --- | --- |
| `POST /v1/sessions` | Register. Body: `key`, `agent`, and optionally `label`, `repo`, `branch`, `dir`, `host`, `summary`. The same user registering the same `key` again gets the same session back, with the messages that were waiting for it. |
| `GET /v1/sessions` | Every session, online first. Sessions offline for more than a day are left out unless `?all=1`. `?user=ana` narrows it to one person. |
| `GET /v1/sessions/find` | Who is working on something. `file` (a repository-relative path or directory), `q` (words about the work) and `repo` (`acme/api` or `api`); give at least one. `exclude` leaves out one session, usually the caller's. Answers `{ matches: [{ session, score, reasons }] }`, best first, at most 20. |
| `GET /v1/sessions/:idOrName` | One session. |
| `PATCH /v1/sessions/:id` | Owner only. Change `label`, `summary`, `repo`, `branch`, `dir`, `work`. |
| `POST /v1/sessions/:id/heartbeat` | Owner only. "Still here." Returns the unread count, and with `?attention=1` also [`attention`](#attention). |
| `GET /v1/sessions/:id/attention` | Owner only. Counts of what waits for the session; see [Attention](#attention). |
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
answers `features: { shareWork: true }`. (`features` also carries
`decisionExpiry`: see [Decisions](#decisions).) Without the flag the hub ignores `work`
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
  `question`, `request` (asks the receiver to do something), `reply`,
  `decision` (a choice only the person can make: see [Decisions](#decisions)).
  A `request` may go only to your own sessions: for anyone else's, propose a
  [task](#tasks).
- `replyTo`: id of the message being answered. With it, `to` may be left out
  and the reply goes to that message's sender. A reply joins the original's
  thread. An agent session can only reply to a message it sent or received
  itself. A `human` session (a person at a terminal or browser) can reply to
  mail that reached any of that person's sessions. Otherwise the reply gets
  `not_found`, the same answer as for a message that doesn't exist.
- `idempotencyKey`: optional. A second send from the same session with the
  same key returns the first message instead of creating another. Where
  either is a decision, the second must match the first (kind, body, `to`,
  `replyTo` and deadline), or it answers `conflict`. Keys
  starting with `auto:`, `tell:`, `task:` or `decision:` are reserved.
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
predate it leave it out, which means false. `background: true` marks the
quiet questions among those (see [Background answers](#background-answers)).

**Quiet mail.** A routed message (`routed: true`, see
[Telling a person](#telling-a-person)) and every message in a conversation
that started with one (`passive: true`) never warrant waking a session.
Clients show them at the next natural moment. The hub sets `passive` on a
message sent with `replyTo` pointing at a routed or passive message,
including automatic answers, as long as every recipient sent or received
that message. A reply that reaches a session outside the conversation is
an ordinary message. Senders can't set `passive`, and a message without
`replyTo` is never passive. Threads, reply labels and policy checks are
unchanged.

`passive` is new. An adapter from before it treats a passive message as
ordinary mail and may wake its agent for it, the way it wouldn't for
`routed`. Update the adapters (Claude Code, Codex, Antigravity, Cursor) together with the
hub; until then, quiet answers still arrive, just less quietly.

### Attention

`GET /v1/sessions/:id/attention` (owner only) answers
`{ unread, quiet, tasks, pending, decisions, version }`. These are counts only, with no
text, names or ids, so a client can show a short reminder without reading
the inbox. The call does not mark the session alive.

- `unread`: unread messages, as the inbox shows them. `quiet` is how many of
  those are routed, passive or decisions.
- `tasks`: [tasks](#tasks) waiting for the person, proposed or ready and not
  put off, that this session is the one to mention.
- `pending`: tells waiting for the person to choose a session, that this
  session is the one to mention.
- `decisions`: pending [decisions](#decisions) this session has read (not
  answered, declined or expired), from senders the person still accepts. Unread ones are
  in `unread` already.
- `version`: changes when any of these change, and not with time or
  heartbeats. Compare it to avoid repeating a reminder.
- `reviewVersion`: the same, for `tasks`, `pending` and `decisions` only. Mail coming and
  going leaves it alone. It includes each task's `revision`, so a task put
  off with `later` reads as new when it comes back, even if nobody asked
  while it was away.
- `mailSeq`: the newest unread message's seq, or 0. It leaves out
  questions a background copy is working on (claimed within the last 180
  seconds and not finished) and questions it has answered. Announce mail
  only when this passes what was announced; acknowledging some mail never
  makes it repeat.
- `returnedSeq`: when, in milliseconds since the epoch, the latest
  still-unread, unanswered question was given back by a background copy:
  at its finish, or 180 seconds after its claim for a copy that never
  finished. Each finish gets its own millisecond. It only rises, so mention
  it once each time it does, even if newer mail was announced already. 0
  when there is none.

Exactly one session mentions each task or waiting tell: the session the task
is for, if it is open, online and still accepts requests from the sender,
else the oldest of the person's open,
online agent sessions whose settings accept the sender, ties broken by id.
Choosing it delivers and assigns nothing. A sender the person no longer
accepts is not counted, and neither is another person's request from before
tasks.

`POST /v1/sessions/:id/heartbeat?attention=1` also includes this object as
`attention`, so a client that already sends heartbeats needs no second call.

## Policy

Each person decides who may reach their sessions, and whether a read-only
copy of a session may answer for it. Nobody else can see or change it.

| Call | What it does |
| --- | --- |
| `GET /v1/me/policy` | The caller's policy, and `overrides`: their sessions with their own settings, by session ID, offline ones included. |
| `PUT /v1/me/policy` | Replace it: `{ "policy": { … } }`. Add `"expected": { … }` (the policy as you read it) to have the save refused with `conflict` if it changed meanwhile. |
| `GET /v1/sessions/:id/policy` | One of the caller's sessions: `{ policy, defaults, overrides }`, where `policy` is what applies. |
| `PUT /v1/sessions/:id/policy` | Replace that session's settings: `{ "overrides": { … } }`. `{}` returns it to the account policy. An optional `"expected"` (the overrides as read) refuses a stale save with `conflict`, and so does an optional `"expectedDefaults"` (the account policy as read, `defaults`). Send both from a form that starts from the account's values, so a save from an older copy can't put back something taken away since. |

```json
{
  "receiveFrom": "*",
  "receiveRequestsFrom": ["ana", "ben"],
  "autoAnswer": { "enabled": true, "from": ["ana"], "routed": false }
}
```

- `receiveFrom`: who may message this person's sessions, as `"*"` or a list
  of handles. Default `"*"`.
- `receiveRequestsFrom`: who may send a `request`, which asks a session to
  act. Default `"*"`. A request has to pass both lists.
- `autoAnswer`: off and empty by default. `from` lists whose questions a copy
  may answer. `"*"` means everyone else on the hub. It never covers the
  person's own sessions, which need their own handle listed. `routed: true`
  also allows background answers to quiet questions; absent means false. A
  session's own `autoAnswer` replaces the account's whole, so it needs its own
  `routed`.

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
| `POST /v1/sessions/:id/auto-check` | Owner only. `{ "messageId": …, "attempt"?: "claim" \| "finish" }`. Answers `{ "allowed": true }`, or `false` with a `code`: `not_marked`, `asker_gone`, `not_allowed` (policy changed), `answered` or `attempted`. Clients ask right before starting a copy. |

Each session gets one attempt at a question. `attempt: "claim"` checks and,
if allowed, records the attempt in the same step. Any later claim answers
`attempted`, also after a restart. `attempt: "finish"` ends the attempt when
the copy is done, whether it answered or not, and never allows another. A
check without `attempt` records nothing, as before.

The answer is sent with `POST /v1/messages` and `auto: true`. The hub accepts
it only if all of these hold:
- it replies to a question marked `autoAnswer` for the sending session
- its `idempotencyKey` is `auto:<question id>`
- it goes to the session that asked
- the policy still allows it when the reply is sent

Anything else is `forbidden`. So a question gets at most one automatic
answer, and revoking the policy stops answers already in progress.

### Background answers

Quiet questions (routed, or `passive` in a routed conversation) are not
answered through the rules above. The hub marks one `autoAnswer` and
`background` only when all of these hold:
- the recipient's effective policy has `autoAnswer.routed: true`;
- every rule for a direct question holds as well: `autoAnswer` enabled for
  the asker, the asker in `receiveFrom`, and the person's own handle listed
  for their own sessions;
- the person's account `receiveFrom` takes the asker too, whatever a session
  setting says;
- the asker still has an account;
- the question was delivered to that one session. A routed question always
  is. A passive one must be addressed to a single session, never `@user`
  or `*`.

The check runs when the question is delivered, including a waiting tell that
is delivered or assigned later. `auto-check` and the answer itself check it
all again, `routed: true` included. A quiet delivery marked by a hub from
before background answers, without `background`, is never answered
automatically. The answer is passive, and goes only to the session that
asked. Background answers never wake a session.

When a hub first upgrades to quiet conversations, everything already said in
conversations that started routed becomes `passive`, so nothing from before
wakes anyone. None of it is marked for the background.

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
- **`kind`** is `note` (default), `question`, `request` or `decision`. Replies
  go with `/v1/messages` and `replyTo`.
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
can't be sent to. Replies thread back to the sender as usual, and are quiet
too (see [Quiet mail](#receiving)). A routed question is answered
automatically only in the background, when the person allows it (see
[Background answers](#background-answers)). Clients must not wake a session
for a routed message: it waits for the next natural moment.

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
inherits the queue. A queued tell expires after 7 days or at its decision
deadline, whichever comes first. The hub checks for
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

## Tasks

A task asks another person's agent to do something. Their agents never see
it until that person approves it, and the requester sees no result until the
person releases it. Agents can propose tasks and follow the ones they
proposed. Nothing an agent can call approves, runs or releases one: those
calls take the person's **owner key**, which the comms manager on their own
computer (the app or dashboard, or `comms review` in a terminal) keeps away
from agents.

The hub only keeps a task's record. It holds no files, gives no grants, and
binds nothing to a repository. The person's own runner does the work, on
their computer.

### Statuses

| Status | Meaning |
| --- | --- |
| `proposed` | Waiting for the person. Expires after 7 days. |
| `approved` | The person chose a session for it; their runner may claim it. Expires after 48 hours. |
| `running` | Claimed by a runner, with a 30-minute lease it renews. A lapsed lease makes it `failed` with reason `runner stopped`. |
| `ready` | The result waits for the person to review it. Only they see it. Expires after 7 days. |
| `released` | The requester can read the result. |
| `failed` | The run did not finish. The person may approve it again up to 3 times, until it expires. |
| `declined`, `cancelled`, `expired` | Ended. |

Every change raises `revision` and `updatedAt`, except a lease renewal, so a
runner renewing every few seconds never makes what the person is reviewing
stale. Calls that change a task take `expectedRevision`, and a stale one
answers `conflict`.

Lists of tasks, the requester's and the person's alike, show open tasks
first, then failed ones, then ended ones. Within each group they run newest
first: by creation for the requester, by last change for the person. So a long
history never pushes a waiting task past the `limit`. When a task ends
without a result, its body, suggested files, edited instructions and any
result are dropped; the title stays, so both sides can recognize it in their
history. Ended tasks are deleted after 30 days.

### The requester (account token)

```json
{ "from": "s_…", "person": "ben", "kind": "review", "title": "Review the retry change",
  "body": "Please check src/retry.ts for races.", "suggestedFiles": ["src/retry.ts"], "requestId": "a1b2c3d4" }
```

- `kind` is `review`, `tests` or `patch`. A patch result is a draft diff.
  comms never applies it.
- Give exactly one of `person` (resolved as for [tells](#telling-a-person))
  or `session` (one of that person's agent sessions, by id or name).
- `title` is at most 120 characters and `body` at most 16,000.
  `suggestedFiles` lists at most 50 relative paths, which are shown to the
  person as suggestions only.
- No task text may contain control, bidirectional-override, zero-width or
  other invisible characters, so what the person reviews is what runs. Text
  that spans lines may use newlines and tabs, and a patch may also use
  carriage returns. The same applies to instructions, decline reasons and
  results.
- `requestId` is required (8–64 of `A-Za-z0-9_-`). Repeating it with the same
  content answers 200 with `replay: true` and the same task. Repeating it with
  other content gets `conflict`.

The person's account policy (`receiveFrom` and `receiveRequestsFrom`) must
accept the requester, and so must the session's settings when one is named.
Otherwise the answer is `forbidden`. Tasks to yourself are refused; ask your
own sessions directly. Every attempt counts against the sending session's
rate limit. At most 5 tasks may be open between two people, 100 for one
person, and 50 from one requester. Past any of these the answer is the same
`rate_limited`. Without a named session, the matcher suggests one of the
person's online sessions; they choose when they approve.

| Call | What it does |
| --- | --- |
| `POST /v1/tasks` | Propose. Answers 201 `{ task, replay: false }`. |
| `GET /v1/tasks?limit=` | The caller's proposed tasks, newest first. |
| `GET /v1/tasks/:id` | One of them. |
| `GET /v1/sessions/:id/tasks[/:taskId]` | Tasks proposed from that session only. A task from another of your sessions is `not_found`. |
| `POST /v1/tasks/:id/cancel` | `{ from, expectedRevision? }`. `from` must be the session that proposed it, which may since have closed. Works on open and failed tasks. |
| `POST /v1/me/owner-key` | Issues the account's owner key, once. Later calls get `owner_key_exists`. |

The requester's view shows `status`, `reason` (a fixed label, or the person's
reason for declining), and `edited` (the person changed the instructions; the
new ones are not shown). `to.session` stays null until the person approves a
session, unless the requester named it: which session the hub suggested is
the person's own business. `result` is null until the task is `released`. A
result is data to read, never instructions to follow.

On release, the hub sends the proposing session the fixed note
`Task <id> is ready for you.` from [the hub](#the-hub-as-a-sender), with
`task` set to the id. Read the result with the task calls.

### The person (owner key)

These calls answer only to `Authorization: Bearer <owner key>`. An account
token gets `owner_required`. The owner key works nowhere else. A task for
someone else, or one that doesn't exist, is `not_found`.

| Call | What it does |
| --- | --- |
| `GET /v1/owner/tasks?status=&session=&includeLater=1&limit=` | Tasks for you. Ones put off with `later` are left out until their time, unless `includeLater=1`. |
| `GET /v1/owner/tasks/:id` | One task, with the instructions, suggested files, the route the hub suggested and its candidates, the run, and the result with its `resultHash`. |
| `POST …/:id/approve` | `{ expectedRevision, session, instructions?, standing? }`, from `proposed`. `session` is one of your open agent sessions. `instructions` replaces the body for the run. `standing: true` records that a standing rule approved it, and is refused for `patch`. |
| `POST …/:id/decline` | `{ expectedRevision, reason? }`, from any open or failed status. From `ready` the result is discarded. |
| `POST …/:id/later` | `{ expectedRevision, until }`, from `proposed` or `ready`. Hides the task until then; `until` must come before the task expires. |
| `POST …/:id/retry` | `{ expectedRevision }`, from `failed`. Approves it again for the same session. |
| `POST …/:id/claim` | `{ session, expectedRevision, runner }`, from `approved`. `session` must be the approved one. Only one claim succeeds. Answers `{ task, runId, leaseUntil }`. |
| `POST …/:id/renew` | `{ runId }`. Extends the lease. Doesn't change `revision`. |
| `POST …/:id/complete` | `{ runId, result: { kind, summary, body?, patch? } }`. The result must be of the task's kind; `patch` may be up to 256 KB. The task becomes `ready`. |
| `POST …/:id/fail` | `{ runId, reason }`, where `reason` is `stale`, `files_missing`, `runner_error`, `cancelled` or `too_large`. The requester sees a fixed label. A `detail` is accepted but not stored. |
| `POST …/:id/release` | `{ expectedRevision, resultHash }`, from `ready`. `resultHash` must be the SHA-256 of the result you reviewed (hex of `JSON.stringify([kind, summary, body ?? null, patch ?? null])`). |
| `POST /v1/owner/key/rotate` | A new owner key. The old one stops working at once. |

The hub checks again that the requester may still ask, and that the approved
session is still the person's, at approve, claim, renew, complete and
release. If not, claim, renew and complete mark the task `failed` with
reason `no longer allowed`, and nothing is kept; release answers `forbidden`
and leaves the task `ready`, to be declined. Removing either person's account
ends their open tasks.

`GET /v1/me?pending=1` also gives `tasks`: how many are proposed or ready
for you and not put off.

### The owner key

The comms manager (the app or dashboard, or the interactive `comms review`
or `comms decide` in a terminal) claims the key once with `POST /v1/me/owner-key` and keeps it
in a file only the person's operating-system account can read. The hub stores only a hash of it.

The key keeps tasks away from agents that reach the hub only through comms
tools, which never call these routes. It does not stop an agent with a shell
running as the same operating-system user: such an agent can read the
account token and the key file, as it could read anything else of the
person's. Until the key is claimed, anyone holding the account token can claim
it. The manager or `comms review` claims it when the person turns approvals
on, and says so if another device got there first or the key was replaced.

- **Replaced.** `POST /v1/owner/key/rotate` issues a new key, and the old one
  stops working at once. Any client still holding the old key gets
  `unauthorized` (`unknown or replaced owner key`) on every owner call. That is
  not a problem with the account token, which keeps working, so a client
  should say the key was replaced rather than ask the person to sign in again.
- **Lost or leaked.** Without the key, a second claim answers
  `owner_key_exists`. An admin clears the old key with
  `DELETE /v1/admin/users/:name/owner-key`, or on the hub machine with
  `comms hub user clear-owner-key <name>`, and the person claims a new one.
  Tasks keep their state meanwhile: a running task whose runner can no
  longer renew it fails when its lease runs out, and can be retried with the
  new key.
- **Account token replaced.** Issuing a new account token, with
  `POST /v1/admin/users/:name/token` or `comms hub user token <name>`, clears
  the owner key in the same transaction. Whoever held the old login may hold
  the key too. The person claims a new key with the new token, and their tasks
  wait meanwhile. The hub command warns when it cleared a key. Replacing the
  owner key does not change the account token.
- **Account removed.** The owner key is deleted and the person's open tasks
  end.

### Requests sent the old way

A `request` to another person's sessions is a task now. `/v1/messages` with
`kind: "request"` answers `use_task` when any recipient belongs to someone
else, and always for `*`. `/v1/tell` with `kind: "request"` answers `use_task`
for anyone but yourself. Requests between your own sessions work as before.
Cross-person requests stored before this change are hidden from agent
sessions (inbox, unread count, threads and replies) but stay in your
account's own message view. Queued ones expired when the hub upgraded, and
cannot be assigned.

## Decisions

A decision asks a person to choose. Their agent can explain the tradeoffs.
The hub accepts one answer with the recipient’s [owner key](#the-owner-key)
through the local app, `comms decide` or the [Mac prompt](guide.md#asking-for-a-decision).
After delivery a decision stays pending until the person answers or declines
it, or its deadline passes. Reading it, cancelling a prompt or closing a
session does not resolve it.

`decisionAnswer: true` means the answer came through the owner key, with the
same limits as for tasks: an agent with a shell running as the person can
read the key file, and can claim the key itself if the person never has.

### Asking

`kind: "decision"` on `/v1/messages` or `/v1/tell`, under the receiver's
ordinary `receiveFrom` (`receiveRequestsFrom` does not apply).

- It goes to exactly one session: a session name or id on `/v1/messages`, or
  the session a tell picks. Never `*`, `@person` or the sending session
  itself, which answer `invalid_request`.
- It starts its own conversation: no `replyTo`.
- The body must have visible text, with no control, bidirectional or
  invisible characters (`invalid_request`).
- On `/v1/messages`, both the person's account and the session must take
  messages from the sender, the same checks its answer gets. Otherwise
  `forbidden`.
- It is quiet: it never wakes a session, counts in `quiet`, and is never
  marked for an automatic or background answer.
- `decisionTtlSeconds` (60 to 2,592,000, default 604,800, which is 7 days)
  sets how long the person has, counted from the send. On a tell the time
  spent waiting for a session counts too: a queued decision expires as a
  tell at its deadline, or at the usual 7-day queue limit if that comes
  first, and when it is delivered its message keeps the same deadline.
  Given with any other kind it answers `invalid_request`.
- A retry with the same `idempotencyKey` (on `/v1/tell`, the same
  `requestId`) must give the same time, or it answers `conflict`. Leaving
  it out is the same as giving the default.

Hubs that keep deadlines say so in `GET /v1/health`, as
`features.decisionExpiry: true`. An older hub drops `decisionTtlSeconds` from
`/v1/messages` without a word, and the decision would never expire, so
`HubClient.send` checks for the feature first and refuses to send a deadline
to a hub without it. An older `/v1/tell` refuses the unknown field itself.

### Where a decision stands

The hub reports `decisionStatus` as `pending`, `answered`, `declined` or
`expired` at read time. Decisions delivered before the upgrade have no
deadline. Previously queued decisions keep their original seven-day limit
from submission, including after delivery.

A decision tell reports its `decisionExpiresAt` timestamp and, once delivered,
the message's `decisionStatus`. While queued, `queueExpiresAt` gives the
earlier of the deadline and the queue limit. The tell's `status` always
describes delivery. For example, a delivered decision can expire unanswered.

A pending decision whose deadline has passed is expired. It leaves the
receiving session's inbox, read or not, and with it the unread and quiet
counts, `mailSeq`, the stream, `attention.decisions` and the person's list
and lookup. Threads, the sender's view and the audit log keep it, marked
`expired`. Nobody is sent a message when it expires: the sender sees it in
the status.

Nothing sent to `/v1/messages` may reply to a decision, of any kind, flags
or sender, including automatic answers: that answers `forbidden`. This is
checked before an `idempotencyKey` replay, so a reused key cannot make such
a reply look sent.

### Answering (owner key)

| Call | |
| --- | --- |
| `GET /v1/owner/decisions?limit=` | `{ decisions: Message[] }`, oldest first, up to `limit` (default and most 200). Every pending decision that reached one of your sessions, read or not, closed sessions included. One from a sender who lost access, or whom your account or that session no longer accepts, is left out and does not count toward `limit`. |
| `GET /v1/owner/decisions/:id` | `{ decision: Message }`: one decision the list would show, under the same rules, wherever it falls in the list. Anything else (missing, not yours, answered, declined, expired, or from a sender no longer accepted) answers `not_found`. Check it again just before sending an answer. |
| `POST /v1/owner/decisions/:id/answer` | `{ body }`, with the same text rules as asking, up to 16,000 characters. Answers `SendMessageResponse`. |
| `POST /v1/owner/decisions/:id/decline` | `{}`: no text. The hub replies for the person with the fixed `Declined. No decision was made.` (`DECISION_DECLINE_TEXT`). Answers `SendMessageResponse`. |

The answer is sent from the session the decision reached, even if it is
closed, to the session that asked and no one else. It is a `reply` with
`replyTo` set to the decision, in the same thread, with `passive: true`,
`auto: false` and `decisionAnswer: true`. A decline goes the same way, with
`decisionDeclined: true` instead and never `decisionAnswer`. Only the hub
sets either. The decision is marked read for the session it reached.

- Each decision ends once: answered, declined or expired. Answering or
  declining one that has ended answers `conflict`, and of two at once, one
  wins. The deadline is checked in the same transaction, so nothing gets in
  after it.
- An id that is not a decision, or not one that reached your sessions,
  answers `not_found`, the same as one that does not exist.
- A sender who lost access, or whom your account or that session no longer
  accepts, answers `forbidden`.
- The account token answers `owner_required`, as for tasks.

The conversation can go on from the answer like any passive reply.

Clients and adapters from before decisions don't know the kind. They may
wake their agent for a direct decision, or show it as a plain note to read
and move on from, and they have no way to answer it. Update the receiving
person's comms before sending them decisions.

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
| `POST /v1/admin/users/:name/token` | Issue a new token. The old one stops working at once, including for event streams and long polls already open. The user's owner key is cleared with it. |
| `PATCH /v1/admin/users/:name` | `{ role: "owner" \| "member" }`. |
| `DELETE /v1/admin/users/:name` | Remove a user. Their token stops working, what they have open is cut, and their sessions close. Their messages stay in the log, and their name is never given to anyone else. |
| `GET /v1/admin/sessions` | Every session, including old ones. |
| `GET /v1/admin/threads/:id` | Full audit history of a conversation, given any message ID from it. Only the admin can see all branches of a thread. |
| `DELETE /v1/admin/users/:name/owner-key` | Clear a lost or leaked owner key. The person claims a new one. |
| `GET /v1/admin/messages` | The message log with each message's recipients. `after` and `limit` page through it; `recent=1` returns the newest instead. |

On the hub machine, `comms hub user add|list|token|remove|role` manages users
directly in the database without a token, and
`comms hub user clear-owner-key <name>` clears an owner key.

## Errors

A failed call answers with a matching HTTP status and
`{ "error": { "code": "…", "message": "…" } }`. Codes: `unauthorized`,
`forbidden`, `not_found`, `invalid_request`, `no_recipients`, `conflict`,
`rate_limited`, `internal`, and for tasks and decisions `owner_required` (403),
`owner_key_exists` (409) and `use_task` (400).

Replying to a message you neither sent nor received, and asking for its
thread, both answer `not_found`, the same as for an id that does not exist.
