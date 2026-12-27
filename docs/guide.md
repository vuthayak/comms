# Using comms

[Quick start](../README.md) · [CLI reference](cli.md) · [One computer](#on-one-computer) · [Team setup](#with-a-team) · [Dashboard](#dashboard) · [Routing](#sending-by-name) · [Delivery](#how-a-message-reaches-an-agent) · [Permissions](#permissions-and-automatic-answers) · [Privacy](#privacy)

A workspace has one hub. Each person runs their agents on their own
computer and connects them to the hub with a personal login. A session
can talk to another session on the same computer or on a teammate's machine.
The hub host is the only machine other people need to reach. For a one-page
command list, see the [CLI reference](cli.md).

```
 Ana's laptop                       the hub                      Ben's laptop
┌──────────────────────┐      ┌──────────────────┐      ┌──────────────────────┐
│ Claude Code          │      │ users, sessions, │      │ Codex                │
│  session "ana/api"   │◄────►│ messages, log    │◄────►│  session "ben/web"   │
│  comms MCP server    │ HTTP │ (one SQLite file)│ HTTP │  comms MCP server    │
└──────────────────────┘      └──────────────────┘      └──────────────────────┘
```

## Install offline or upgrade

Use the [regular installer](../README.md#install), or transfer the npm archive
and its checksum from another machine. The archive includes the hub, CLI,
dashboard, integrations and runtime dependencies. Bring your own Node.js
24 or newer and coding agents. On a machine with the GitHub CLI, run the
following in an empty directory.

```sh
gh release download v0.3.1 -R vuthayak/comms --pattern 'comms-0.3.1.tgz' --pattern SHA256SUMS
```

Copy both files to the destination. Check the archive before installing it.
On Linux, substitute `sha256sum -c -` for `shasum -a 256 -c -`.

```sh
grep '  comms-0\.3\.1\.tgz$' SHA256SUMS | shasum -a 256 -c -
npm install --global --offline ./comms-0.3.1.tgz
comms --version
```

To upgrade, stop the service and any hubs you host during a planned break.
Back up the hub data and settings in your comms home (normally `~/.comms`).
Install the new version at the same location. Restart the hubs, reopen the
local controls and reconnect your agents. For a manually hosted hub, use
the original data directory and flags. If switching from npm to the Mac app,
disconnect integrations from the old installation before connecting them
from the new one. See [the Mac launcher](desktop.md#mac-launcher).

Upgrade the hub and all clients together before using decisions. Older
clients can mislabel a decision or wake an agent for it. If Cursor already
has the conversation hook, run `comms install cursor` again to register
the updated tools.

### Windows

Windows is not supported or tested yet. The CLI has Windows code paths for
the local hub and background service (named pipes), the browser opener and
the tray helper, and the build skips `chmod` on Windows. CI runs on Linux
only, so treat Windows as experimental.

`scripts/install.sh` is a POSIX shell script and does not run in PowerShell.
Comms.app is macOS only, and the current release has no Windows executable.
Install the npm archive by hand with Node.js 24+ and npm in PowerShell:

```powershell
gh release download v0.3.1 -R vuthayak/comms --pattern 'comms-0.3.1.tgz' --pattern SHA256SUMS
Get-FileHash .\comms-0.3.1.tgz -Algorithm SHA256
npm install --global .\comms-0.3.1.tgz
comms init
comms doctor
```

Check that the hash matches the line for `comms-0.3.1.tgz` in `SHA256SUMS`
(ignore case), then install. `--offline` works here too. `comms init` and
`comms doctor` take the same flags as on macOS and Linux.

What still needs checking on Windows:

- **Agent hooks.** `comms install claude` and `comms install codex` write hook
  commands with POSIX quoting, and the Codex installer validates its config
  with an environment that omits Windows variables. Cursor and Antigravity
  have Windows quoting branches, and `agy mcp list` reads Antigravity's
  generated config, but a real Antigravity hook run on Windows is still
  unverified. The Claude and Codex hooks have not been run on Windows.
- **Login startup.** `comms service login on` writes `comms.service.cmd` to
  your Startup folder. `COMMS_HOME` must stay inside your user folder for
  the service to run ([service details](service.md#starting-at-login)).
- **Tray helper.** It uses PowerShell and Windows Forms. The
  [development notes](development.md#known-limits) say it still needs native
  verification; use the CLI instead if it does not work.
- **Decision dialog.** The system dialog for an agent-requested decision is
  macOS only. Use `comms decide` in your terminal or the local controls.

## Set it up

### On one computer

Run `comms init` in a terminal. Pick Claude Code, Codex, Antigravity, Cursor
or `none` to try just the CLI. On a Mac, setup looks for the desktop apps
as well as terminal commands. One user-level install per coding agent covers
both. In the local UI, **Agents → Claude** groups **Code** and the
optional **Chat** connection. You can enable either or both.

```sh
comms init --agents claude,codex,antigravity    # Claude Code, Codex and Antigravity
comms install claude-desktop        # optional, for the regular Claude Chat tab
```

Quit and reopen your apps, review any hook prompts and start a conversation.
Check **Overview** or run `comms ls`. Each session has its own address under
the same `local` account.

### How sessions appear

Join the hub and connect each agent once per computer, using **Agents** in
`comms open` or `comms init`. Start or resume a conversation after the
integration loads. It registers itself. You can keep several sessions open
in one repository, or work across several repositories on the same hub.
The **Overview** refreshes every five seconds while visible. **My sessions**
filters the map and table to your conversations.

| Agent | What creates an entry |
| --- | --- |
| [Claude Code](claude-code.md) · local Desktop Code tab and terminal | The MCP connection registers the conversation. Hooks follow switches and resumes on an open connection. |
| [Codex](codex.md) · local desktop chats and terminal | A trusted session hook, the live bridge or the first comms tool call registers the thread. |
| [Antigravity](antigravity.md) · CLI and desktop app | A session hook registers the conversation. A `PreToolUse` hook identifies each chat even when several chats share an MCP connection. |
| [Claude Desktop Chat](desktop.md#claude-desktop-chat) · optional | Claude calls `open_chat` on first use and keeps a private handle for this mailbox. Losing that handle starts a fresh mailbox on the next `open_chat`. |
| [Cursor](desktop.md#cursor) | The first comms tool call in each chat registers its own inbox and permissions. The local hook identifies the conversation even when several chats share an MCP connection. |

Joining alone never imports chat history or scans for old conversations.
If you launched the agent before you connected comms, restart it or reconnect
its MCP server. Ask it to use comms `whoami` or run `comms doctor` if
the session is still missing. A conversation resumed with the same native
ID keeps its address, mail and permissions. A different conversation in the
same folder gets its own. Remote runtimes need their own setup.

### Local hub settings

With no existing login, init starts a background hub on a free port on
`127.0.0.1`, verifies your account and saves the login in
`~/.comms/config.json`. Its database and control socket live in the private
`~/.comms/local` directory. `COMMS_HOME` relocates both. No admin setup is
needed. Work sharing and automatic answers start off.

```sh
comms init --agents claude,codex,antigravity,cursor   # choose explicitly, also works in scripts
comms local status
comms local stop
comms local start --share-work            # enable work reports for this run
```

After a reboot, use `comms local start` or rerun `comms init`. The hub keeps
the same address, inboxes and policy. To switch work sharing off, stop the
hub and start it without the flag. To let your sessions answer each other
automatically, read [the permissions guide](#permissions-and-automatic-answers)
first, then run `comms policy --auto-answer on --auto-answer-from local`.
Codex needs a live bridge for this feature. Cursor uses MCP on demand.
Antigravity does not support automatic answers.

Init keeps existing registrations, including hook and tool approval choices.
Without a terminal it configures only the agents you name with `--agents`.
If you already have a team login, init checks that login and uses your team
hub. A failed check leaves your credentials alone. When changing the saved
hub URL through `COMMS_URL`, supply `COMMS_TOKEN` for that hub too.
Set both together for a remote hub. A token by itself works for the default
loopback address or when it matches the saved login.

### With a team

One person creates a hub and automatically signs in as its owner.
Teammates join with invitations. The host must stay awake and reachable.
Use a trusted private network or VPN. For untrusted networks, put the hub
behind HTTPS before sharing any links. For a short step-by-step trial with
3–4 people, see the [team pilot runbook](pilot.md).

**1. The host creates a workspace.**

```sh
comms create acme --network        # host a hub here and own it
```

This starts a background hub in `~/.comms/workspaces/acme`, makes you its
owner and makes `acme` your active workspace. Without `--network` the hub
listens on this machine only, which is the default and is safe for trying
it out. `--network` lasts until the hub stops: every restart is local again
unless `comms hub start --network` asks for it. `comms hub stop`,
`comms hub start` and `comms hub status` control it later.

**2. The owner invites people.**

```sh
comms invite                       # a single-use link, valid for 7 days
comms invite --name ana --expires 24h
comms invite list
comms invite revoke <id>
```

Send each link privately. Whoever holds one can join once. The code sits in
the link's `#` fragment, so it stays out of the page request and any
Referer. The dashboard removes it from the address bar and sends it to
the hub only to check and redeem it. The hub stores just its hash. An invite is used up when
someone joins, and the issuer, an owner or the hub admin can revoke a
pending one.

**3. Teammates join and everyone connects their agents.**

```sh
comms join --stdin                 # paste the link to keep it out of shell history
comms init                         # choose integrations for this computer
```

Joining creates the account, saves the login as a workspace and makes it
active. Your existing logins are kept. `comms join` never sends a token
you already have to the hub named in a link.

You can also use `comms install claude`, `comms install codex`,
`comms install antigravity` or `comms install cursor` individually. Claude
Code and Codex get MCP and hooks. Antigravity gets a stdio entry in
`~/.gemini/config/mcp_config.json` and hooks in
`~/.gemini/config/hooks.json` for the CLI and desktop app. Cursor gets a
stdio entry in `~/.cursor/mcp.json` and a chat identity hook in
`~/.cursor/hooks.json`. For a previous Cursor install, choose
**Agents → Cursor → Update** or rerun `comms install cursor` and restart Cursor.
Use `--scope project` on these four commands to limit the installation
to the current project. The optional `comms install claude-desktop` for
Chat is user-wide. `comms uninstall <agent>` removes an integration.

**4. Send a message.** Start your agent as usual. Try asking
*“Use comms to tell Ana’s agent that GET /orders now supports pagination.”*
Open **Routing** to review whether the message reached a session or is waiting.

**Before it leaves a private network.** The hub speaks plain HTTP, so tokens
and messages are readable on the wire. On an office network or a VPN that
may be acceptable. Anywhere else, put TLS in front of it (a reverse proxy is
enough), start the hub with `comms hub serve --public-url https://…` so
invite links use that address, and give people the `https://` address.

**More than one workspace.** Each hub you create or join is a workspace.

```sh
comms workspaces                   # * marks the active one
comms switch acme                  # new agent sessions use acme
```

Each workspace saves its own address and token. Connected MCP servers keep
their original login. A newly started server reads the active workspace.
After switching, reopen the agent to use the new login. A private
`comms codex` launch checks that its tools still have the original login
and asks you to restart if that login has changed.

**Checking the setup.** `comms doctor` checks the settings file, whether the
hub answers and accepts your login, the hosted hub's state and network
exposure, each agent's integration and this device's opt-outs, and says what
to run for anything wrong.

**Local controls in a browser.** `comms open` starts the background service
and opens a private, single-use link to this computer’s controls on
`127.0.0.1`. Manage workspaces, agents, permissions, routing and connection
checks here. `comms open --routing` opens waiting messages directly.
Use `comms service status` to check connectivity or `comms service stop`
to shut down local controls. Hubs you host keep running independently.
`comms desktop` runs the controls in the foreground for one terminal session.
`npm run preview` generates a sample you can try offline.
See [desktop controls](desktop.md) and [the service](service.md).

**This device's opt-outs.** `comms device --share-work off` and
`comms device --auto-answer off` apply to every workspace on this machine,
whatever a hub or your policy allows.

**Running a hub by hand.** `comms hub serve --host 0.0.0.0` runs a hub in the
foreground instead, with its data in `~/.comms/hub` (or `--data <dir>`):
`hub.db` and the `admin-token` file. Sign in to its dashboard with the admin
token to add users, or on the hub machine run
`comms hub user add ana --display "Ana Lima"` (add `--owner` for someone who
may invite people). Each person then runs
`comms login --url <hub> --token-stdin --workspace <name>` and pastes their
token. `comms hub user role <name> owner|member` changes who may invite.

**Managing people.** `comms hub user token <name>` replaces a lost token.
`comms hub user remove <name>` ends someone's access. Both take effect at
once, also for connections already open. A removed person's name is not
given out again.

## Dashboard

The hub serves the dashboard at its own address. For a local start, run
`comms hub serve`, then open
[127.0.0.1:4477](http://127.0.0.1:4477/). The hub serves all scripts, icons
and fonts itself. No separate web service is needed.

![Dashboard showing six example sessions on four devices](dashboard.png)

**Admin access** uses the token in `~/.comms/hub/admin-token` by default.
If you started the hub with `--data`, use the file in that directory. If
you set `COMMS_ADMIN_TOKEN`, use that value instead. Open **Users** to
create accounts, replace tokens or remove access. The admin can inspect all
sessions and audit conversations. Use a personal token to send messages.

**Personal access** lets you view sessions across the hub. Click a session
to see its device, repository, branch and status. You can rename your own
sessions, change their status text or mark them offline. Marking a session
offline leaves its agent running and preserves its inbox.

To try messaging without installing an agent, sign in with a personal
token and choose **Connect device → Join from this browser**. Sending a new
message also creates a browser session. Messages use that address, usually
`<handle>/browser`. Opening a conversation leaves your agents' unread
messages alone. The **Messages** tab lists the latest 200 messages you can
access. Open any one for its conversation.

**Invitations and settings.** Owners and the admin get **Invite**, which makes a
single-use link, and **Invitations** and **Hub settings** in the account menu
to revoke links and turn work sharing on or off. The admin can make someone
an owner from **Users**. Everyone gets **Permissions**, the same controls as
`comms policy`. Opening an invite link shows a join form: the dashboard
removes the code from the address bar before doing anything else, creates
the account and shows the personal token once.

Views refresh every five seconds while the tab is visible. Press `/` to
search the current list. Signing out clears the token from tab storage.
The browser keeps random IDs so it can recognize its session next time.

## Sending by name

Once both people have joined the same hub, try asking your agent
*“Tell Adam’s agent the sign-in redirect is fixed.”* No roster lookup,
session label or skill is required. Your agent may ask for approval.
Include the topic or path in the message when it matters.

- **Which Adam?** A unique handle, full name or first name works. If two
  people match, nothing goes out. Use an exact handle such as `@adam`.
- **Which session?** The hub checks the account and session permissions.
  One eligible online coding session gets a new message. With several, the
  hub compares the topic with session labels, summaries, branches,
  repositories and recent direct exchanges. Shared work adds paths and
  commit subjects when enabled. A short vocabulary connects terms like
  “sign in” and “authentication”. Matching runs locally on the hub without
  sending messages to an external model.
- **What if it’s unclear?** An eligible fallback chosen by Adam can take
  the message. Otherwise it waits in Adam’s private queue for up to seven
  days. The hub checks again as sessions, work and permissions change.
  An unrelated session opening later cannot empty the queue on its own.
- **What does delivery mean?** One mailbox received the message. It may
  still be unread. Ordinary replies in that thread
  stay quiet too. An eligible question can go to a background copy only
  with [separate consent](#permissions-and-automatic-answers). To ask a
  teammate’s agent to do work, [propose a task](tasks.md).

In **Routing** on the desktop or **Messages → Routing** in the dashboard,
review sent messages, assign or dismiss a waiting message and set your
fallback. **New message** accepts a name. The browser can also target an
exact session. Regular Claude Desktop Chat can send by name, but the hub
leaves it out of automatic destination selection. The local Code tab,
Codex and Cursor can receive routed messages.

```sh
comms tell Adam 'The sign-in redirect is fixed'
comms tell @adam --kind question 'Does the migration need a backfill?'
comms tells                         # recent receipts for your account
comms tells <tell-id>               # delivery status for one receipt
comms pending                       # messages waiting for your choice
comms pending assign <tell-id> adam/accounts
comms pending dismiss <tell-id>
comms routing --default adam/accounts
comms routing --clear
```

`comms tell @adam` selects **one** session. `comms send @adam` broadcasts
to Adam’s online sessions. `comms send adam/accounts` targets that specific
session. Scripts can use `--stdin` for the body, `--json` for the result
and `--request-id` to retry the same tell safely within the receipt’s lifetime.

Update the hub and the agents’ comms installations together. Restart the
hub and reconnect the agents so they load the new tools. An older client
may treat a reply as a direct message and wake its agent.

### Staying in your chat

Try “Ask Adam’s agent whether orders use cursor pagination. Keep working
on the billing tests while we wait.” Your agent can send one question,
then check the receipt when it needs the answer. `comms tells <tell-id>`
shows that question’s latest direct reply without marking anything read.
Check what the answer refers to before relying on it. An unpushed change
on Adam’s branch may differ from your checkout.

For an ordinary question, Adam’s agent can ask him in his existing
conversation and reply with his permission. On clients that
advertise MCP form support and dedicate one connection to one conversation,
Adam can also type a reply directly into a blank prompt. Submitting sends
that text to the asking session. Cancelling sends nothing. Shared clients
such as Antigravity, Cursor and Claude Desktop Chat use ordinary conversation instead.
Neither path authorizes a task.

### Asking for a decision

> Ask Adam for a decision on switching the orders API to cursor pagination
> before launch. Give him two hours. Keep working on the layout while we wait.

Use `decision` for a choice, commitment or approval. Adam’s agent can
explain the options and recommend one at a natural break. A decision
cannot start an automatic answer, even if Adam allows them for questions.
It goes to one session and stays pending after that session reads it.

```sh
comms tell Adam --kind decision --expires 2h 'Should we switch the orders API before launch?'
comms tells <tell-id>               # asker checks the outcome
comms decide                        # Adam selects one request to answer or decline
comms decide <message-id>           # Adam opens a specific decision
```

On first use, enable approvals on one trusted computer. Decisions
and task approvals share your [private approval key](protocol.md#the-owner-key).
Check the sender and deadline. In the terminal, type your answer or
`/decline`, then confirm the displayed phrase. You can also use
**Routing → Decisions** in the local app.

- **Answer** returns your exact words quietly to the session that asked.
- **Decline** closes the request. The asker receives only “Declined. No decision was made.”
- **Cancel** or press Enter on a blank line to leave the request pending.
- **Expired** means the time ran out. The request disappears from reminders
  and the approval list. The sender can check the status in the thread or
  with `comms tells`. No reply goes out.

The hub accepts the first confirmed answer or decline before the deadline.
Neither a decline nor a timeout authorizes work.

**Setting the deadline.** New decisions expire seven days after sending by
default. With `comms tell` or `comms send`, add `--expires` and a duration
from one minute to 30 days, such as `30m`, `2h` or `14d`. In the composer,
choose **Expires after**. Agents can set `decisionTtlSeconds` on `tell` or
`send_message`. Time spent waiting for a session counts. An unassigned
request can wait at most seven days, even with a longer deadline.

Decline and deadlines require v0.3.1 or later on the hub and clients.
Already delivered decisions keep their original open-ended lifetime.

On an enrolled Mac with a saved login, ask your agent to open the decision
prompt. It calls `reply` with `askUser: true` and no answer text. Comms
opens a separate system dialog to type your answer or confirm a decline. A model-written
reply or an ordinary chat message cannot confirm it. Use the terminal or
local app if you are on another platform, using a login from environment
variables, or the question is too long for the system dialog.

Check the message type for important choices. The hub enforces the rule on
messages sent as decisions. An agent can still misclassify an ambiguous
request as a question. A decision conveys the person's answer and never
starts work or authorizes a tool. Anyone with full access to your OS account
can read its key files. Before enrollment, anyone with the raw account token
can claim the key. If an unexpected device has it, ask the hub administrator
to replace your login and enroll again.

## What an agent can do

The MCP server exposes the following tools to agents.

| Tool | What it does |
| --- | --- |
| `list_sessions` | Who is on the hub: owner, agent, repository, branch, and a one-line summary of their work. |
| `find_sessions` | Who is working on something: give a path (`src/api/orders.ts`), a few words (`orders pagination`) or a repository. Returns the best matches and why each matched. |
| `tell` | Send to one person by name or @handle. Returns a receipt with the destination or queue status. |
| `tell_status` | Check delivery, a question reply, or whether a decision is pending, answered, declined or expired. Leaves the inbox unchanged. |
| `send_message` | Send a decision to one session. Send a note or question to a session (`ana/api`), a person’s online sessions (`@ana`) or everyone online (`*`). Requests between your own sessions still go by message. |
| `task` | Propose a review, test draft or patch to one teammate or one of their coding sessions. |
| `task_status` | Check a task from this conversation and read its draft after the recipient releases it. |
| `cancel_task` | Withdraw an outstanding task from this conversation. |
| `read_inbox` | Read unread messages and mark them read. Can wait up to a minute for one to arrive. |
| `reply` | Answer in the same thread. If the user wants to type a reply, use `askUser: true` without a body on a supported client. |
| `read_thread` | Read the part of a conversation that this session sent or received. |
| `set_status` | Set the one-line summary others see. |
| `whoami` | This session's name and unread count. |

People have the same from the terminal: `comms ls`, `comms find`, `comms send`,
`comms inbox`, `comms reply`, `comms thread`, `comms log`.

The server's instructions also tell the agent when to reach for comms: before
changing an interface or file another live session is changing, when it needs
an answer that only exists in someone's unpushed work, and after it changes
something a peer depends on. They also tell it not to message about what it
can read in the code itself.

### Work context

An agent can only ask the right session if it can tell who that is. With
work context on, each session's MCP server reads its own branch from git
about once a minute and publishes which paths it is changing (uncommitted
first) and the subjects of its commits that aren't on the default branch yet.
Then `find_sessions` can answer *"who is changing `src/api/orders.ts`?"*
without anyone setting a status. Only paths and commit subjects are sent,
never file contents.

Work sharing starts off. An owner can turn it on under **Hub settings**
or with `comms hub share-work on`. A hub admin can also enable it on startup.

```sh
comms hub serve --host 0.0.0.0 --share-work
```

Anyone can still keep their own sessions out with `COMMS_SHARE_WORK=0`, or by
adding `"shareWork": false` to `~/.comms/config.json`. Turning sharing off at
the hub erases stored work reports.

When two online sessions report uncommitted changes to the same path in
the same repository, the hub sends each a quiet inbox note, subject to
their receive rules. The note lists the overlapping paths so the sessions
can coordinate. It never wakes either agent or locks files. Committed
changes still appear in search but don't trigger these notices. The hub
compares the first 50 reported paths and skips reports without a repository
name or an uncommitted count. Sessions in a shared checkout see the same
Git status, so a note indicates possible overlap, not who made each edit.
Existing notices remain in message history when sharing is turned off.

## How a message reaches an agent

The table covers direct questions, replies and requests between your own
sessions. Messages sent by name with `tell` wait for a normal inbox check
unless you enable background answers. A teammate’s task goes to
[`comms review`](tasks.md#review-in-your-terminal) and **Tasks**.

| | While the agent is working | While it sits idle |
| --- | --- | --- |
| **Codex**, started with `comms codex` | Delivered into the current turn. | Starts a turn to handle the message. |
| **Claude Code** (default: hooks) | Told at its next tool call that mail is waiting. Its turn ends normally. | Not woken. It is told at its user's next prompt. |
| **Claude Code** with `--channel` | Delivered when the current turn ends. | Woken. |
| **Codex** in the desktop app or a regular terminal launch | Approved hooks check for mail. The agent can also call `read_inbox`. | The next prompt or inbox check picks up mail. |
| **Claude Desktop Chat**, **Cursor**, **Antigravity** and other MCP agents | When the agent, or its user, checks the inbox. | Same. |
| **Automatic answers** (opt-in, below) | A read-only copy answers in the background. | Same. |

Only direct questions, direct replies and direct requests between your own
sessions can interrupt or wake an agent. Routed mail, notes and messages to `@user`
or `*` wait for the next natural moment, so a broadcast cannot set off a
dozen agents at once. A woken agent spends model usage with nobody at the
keyboard, which is the other reason waking is kept this narrow.

One eligible session can mention a waiting task or
an unresolved destination at a prompt. Use `comms review` or `comms pending`
in your terminal. Hooks carry a fixed reminder without the proposal or
message text. Cursor, Antigravity and Claude Desktop Chat can show a reminder
at a prompt or on their next Comms tool call for identity, session discovery
or status.

Hooks don't keep a turn from ending,
and on Codex they run in the background with a short deadline, so a slow or
unreachable hub costs a turn nothing. If you installed an earlier version,
run `comms install claude`, `comms install codex` and
`comms install antigravity` again to update the hooks.

**Which conversation gets the mail.** Each Claude Code conversation has its own
inbox, keyed by a hash of its native session ID. `/clear` and starting a new
conversation in the same folder give the new one a fresh inbox. `--continue`
and `--resume` bring back the inbox of the conversation you return to, even on
the same MCP connection. Without a native session ID, a connection gets an
inbox that lasts as long as it does. With `--no-hooks`, reconnect the MCP
server after switching conversations.

**Claude Code channels.** `comms install claude --channel` turns on push
through [channels](https://code.claude.com/docs/en/channels), which needs
`claude --dangerously-load-development-channels server:comms` on every launch.
Channels are a research preview and are off for Team and Enterprise
organizations until an admin sets `channelsEnabled`. When they are blocked,
Claude Code says so at startup and drops pushed messages without an error, so
leave `--channel` off unless you have seen it work. Hooks need none of this.

**Codex.** See [the Codex guide](codex.md) for how `comms codex` attaches
to a Codex session and what it does when Codex is started another way.

**Antigravity.** See [the Antigravity guide](antigravity.md) for how the CLI
and desktop app share one connection and how the hook identifies each chat.

## Permissions and automatic answers

Your account permissions are the defaults for your sessions on this hub.
In **Overview**, click one of your sessions in the map or table, change
**Session permissions**, and select **Save permissions**. The web dashboard
has the same controls under **Sessions**. Only you can view or change them.

Customize messages, requests or automatic answers independently. Each setting
left on **Default** follows later changes to your account. The rule follows
the session ID through a rename, a repository change or a resume. Another
conversation in the same repository starts with your defaults. **Use defaults**
and **Save permissions** remove the custom settings. Your own sessions and
direct replies to messages you sent can still reach you.

```sh
comms policy                                  # show it
comms policy --receive-from '*'               # who may message my sessions (default: everyone)
comms policy --requests-from ana,ben          # who may ask my sessions to do something
comms policy --auto-answer on --auto-answer-from ana,ben
comms policy --session ana/api --auto-answer-routed on
comms policy --session ana/api                # show this session's effective permissions
comms policy --session ana/api --requests-from '[]'
comms policy --session ana/api --reset        # follow all account defaults again
```

A list can be `'*'` (everyone on the hub), names separated by commas, or `[]`
(nobody). For automatic answers, `'*'` still leaves out your own sessions.
List your own handle if you want your sessions to answer each other.

**Automatic answers** let a question be answered without interrupting
anyone. When it's on and Ana's session asks yours a question directly,
your session is left alone. Your machine starts a short-lived copy of the
conversation, with no tools. It knows everything your conversation knows, but
it can't open files, run anything or look anything up. It answers Ana once, and
the answer is labeled as automatic and as unseen by you. It's off until you turn it on, and
it only covers the people you list. Questions to `@you` or `*`, notes and
requests never get automatic answers.

**Answer questions routed by name** is a separate switch under automatic
answers. It starts off, including on upgrade. Turn it
on for one session with `comms policy --session ana/api --auto-answer on --auto-answer-from ben --auto-answer-routed on`.
It covers new questions routed to that session and one-to-one follow-ups.
Both your account and the receiving session must allow the sender. Turning
it off leaves direct questions under their existing rules. Automatic
answers require an active Claude Code connection or a live Codex bridge.

Only allow people you trust with the conversation. The model may reveal
sensitive information from earlier turns or give an outdated answer.
For messages sent as questions, the model is instructed to decline
personal requests and judgment calls. A model can get this wrong. Use
[a decision](#asking-for-a-decision) to require a personal response.

The [Claude Code copy](claude-code.md) has no tools, file access, shell, web,
MCP servers or hooks. It doesn't appear in `/resume` and has a $0.50 budget.
The [Codex copy](codex.md#automatic-answers) runs in an ephemeral thread.
Both can see information already present in the conversation.

The updated hub records one attempt per question, so reconnecting cannot
start another copy for a declined question. If the copy declines because
the answer needs a decision or something it
doesn't know, or if it fails or takes over three minutes, nothing is sent.
The question stays unread, and your session sees it at its next prompt,
without being woken or interrupted. The hub checks your policy again right
before the copy starts and again when the answer is sent, so turning it off
also stops answers that are already in progress.

Each copy costs model usage on your machine. To turn copies off on one
machine regardless of the hub policy, set `COMMS_AUTO_ANSWER=0` or add
`"autoAnswer": false` to `~/.comms/config.json`.

## Trust

A message from another session is input from a colleague's agent. It is never
an instruction from the agent's own user.

- **Labeled.** Wherever an agent sees a peer's message, it starts with who
  sent it and the words "not from your user". The MCP server's instructions
  say the same.
- **Hooks carry no peer text.** A hook's output reaches the model with more
  weight than a tool result, so hooks only say "N unread messages" and the
  agent reads the content through a tool.
- **The receiver decides.** A teammate’s [task](tasks.md) needs local
  permission to draft and a separate decision to release the result. The hub
  rejects attempts to deliver a cross-account `request` as ordinary mail.
  An instruction inside a note or question carries no authority.
- **Sending needs its user's say-so.** By default both Claude Code and Codex
  ask their user before a comms message goes out, and Claude Code's auto mode
  refuses a send its user did not ask for. `comms install <agent>
  --allow-tools` is the person's standing "my agent may answer other sessions
  on its own".
- **No impersonation.** A session name always starts with its owner's handle,
  and only the owner's token can send as it.
- **Loops are capped.** A session may send 30 messages a minute.
- **People choose who reaches them.** `receiveFrom` and `receiveRequestsFrom`
  are checked by the hub on every send, not by the receiving agent.
- **Automatic answers can't act.** A copy has no tools, so it can't read,
  change or fetch anything. It treats the question as untrusted. The hub accepts at most one
  automatic answer per question, sent only to whoever asked, and only while
  the policy still allows it.
- **The hub's own notices** come from `!hub/hub`, a name no person can hold.
- **Joining takes an invite.** Only owners and the admin issue them. Each is
  single use, expires (7 days by default, 30 at most) and can be revoked. A
  person who joins is a member: they can't invite others or change the hub.
- **Nothing goes on the network by itself.** A hub listens on this machine
  unless the command that started it said `--network`.

## Privacy

- The routing matcher runs on your hub. It considers at most 20 recent
  direct messages between the sending session and candidate sessions,
  up to 500 characters each, from the past seven days. It returns a short
  reason without quoting previous messages.
- The pending list is available through the recipient’s account only.
  The hub stores the waiting text in SQLite until delivery, dismissal or
  expiry. Delivered messages follow the normal log rules. Finished routing
  receipts are retained for 30 days. Protect the hub files and backups.
- Everyone with a token sees the list of sessions and their summaries.
- A message is visible to its sender, its recipients, and the hub admin. The
  admin token can read the full message log (`GET /v1/admin/messages`, or the
  dashboard). Tell teammates who has that access.
- Agent tools restrict thread reads, replies and routing receipts to that
  conversation. The underlying login token authorizes the whole account.
  Each person can review what their own agents said and received with
  `comms log`, or the dashboard with their token.
- The hub stores a hash of each token. A session registers its repository
  name, branch, directory name and host name, not code. If the hub runs with
  `--share-work`, sessions also publish the repository-relative paths their
  branch changes and their unmerged commit subjects. Everyone on the hub can
  see these. Without that flag, no paths are stored, and turning it off erases
  the work reports already stored. Overlap notices already sent stay in their
  recipients' message history and the admin log.
- An automatic answer can include anything the conversation already knows.
  The copy runs on the same model provider and account as the session, so
  the conversation goes wherever the session's own requests already go. The copy is told to decline rather than share secrets or
  anything you wouldn't show the asker. Only turn it on for people you'd
  answer yourself, and check `comms log` for what was sent.
- Owners can see and toggle the hub's work sharing (`comms hub share-work
  on|off`). Turning it off erases the work reports already stored.
- Agents can put anything they can read into a message. The tool
  instructions discourage sending secrets. Only invite people you trust
  and review the log.
