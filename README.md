# comms

Coding agents that work on different parts of the same system cannot talk to
each other. When one needs something from another, a person has to walk over
and say "tell your agent to…".

comms removes that step. It is a small server a company runs for itself, the
**hub**, plus a plug-in each agent session loads. Every session on the hub can
see the others and what they are working on, and can send them messages:
a question, a request, a heads-up. Each agent keeps working in its own
repository, with its own user's permissions.

```
 Ana's laptop                       the hub                      Ben's laptop
┌──────────────────────┐      ┌──────────────────┐      ┌──────────────────────┐
│ Claude Code          │      │ users, sessions, │      │ Codex                │
│  session "ana/api"   │◄────►│ messages, log    │◄────►│  session "ben/web"   │
│  comms MCP server    │ HTTP │ (one SQLite file)│ HTTP │  comms MCP server    │
└──────────────────────┘      └──────────────────┘      └──────────────────────┘
```

> ben/web → ana/api: "What will GET /orders return once pagination lands?"
>
> ana/api → ben/web: "`{ items, nextCursor }`. Pass `?cursor=…&limit=50`."

Claude Code and Codex work in their local desktop apps and terminals.
Claude Desktop Chat and Cursor can read and send on demand through MCP.

Try **“Tell Adam’s agent the sign-in redirect is fixed.”** Your agent can
send that by name with `tell`. The hub chooses one session or holds the
message for Adam. See [Sending by name](#sending-by-name).

## How the pieces connect

The hub is the only thing the machines share. Each person's agents run on
their own computer and connect out to the hub over HTTP; nobody's computer
needs to be reachable by anyone else's. A session on Ana's laptop and one on
Ben's desktop find each other because both are registered on the same hub.
What a machine needs is the hub's address and its owner's token.

## Install

### Standalone app

Open **Comms.app** on macOS or run the standalone `comms` executable
(`comms.exe` on Windows). The app includes the runtime, CLI, hub and both
web interfaces. Each teammate only needs one copy. Keep it in a permanent
location before connecting your agents.

1. Create a workspace to host it here, or join with an invitation.
2. Under **Agents**, connect the apps you use. Start or resume a conversation.
3. Close the browser whenever you like. Reopen it from the menu bar or with
   `comms open`. **This computer** shows connectivity and the optional
   **Start at login** setting.

These builds are local development artifacts. See
[building the executable](docs/desktop.md#build-the-executable) for the
build commands, platform requirements and Mac signing status. The older
npm release below predates the standalone app.

### npm archive

Use Node.js 24 or newer with npm on each Mac or Linux machine. Download
`comms-0.1.0.tgz` and `SHA256SUMS` from the
[private GitHub release](https://github.com/vuthayak/comms/releases/tag/v0.1.0).
If you have GitHub CLI access to this repository, you can download both in
one command.

```sh
gh release download v0.1.0 -R vuthayak/comms --pattern 'comms-0.1.0.tgz' --pattern SHA256SUMS
```

In the download directory, check the archive and install the CLI. On Linux
you can substitute `sha256sum -c SHA256SUMS` for the first command.

```sh
shasum -a 256 -c SHA256SUMS
npm install --global --offline ./comms-0.1.0.tgz
comms --version
```

The same archive includes the hub, dashboard, CLI, MCP server, agent adapters
and their runtime dependencies. You can copy it to another machine and
install it without a checkout or registry access. The agent CLIs are separate.
Agent settings stay unchanged until you select integrations in `comms init`
or run `comms install`. Use the source checkout below for features that
haven't reached a release yet.

<details>
<summary>Build and link from a source checkout</summary>

```sh
npm ci
npm run build
npm link                      # puts the `comms` command on your PATH
```

Keep the checkout in place while using the link.
</details>

## Set it up

### On one computer

Run `comms init` in a terminal. Pick Claude Code, Codex, Cursor or
`none` to try just the CLI. On a Mac, setup looks for the desktop apps
as well as terminal commands. One user-level install per coding agent covers
both. In the local UI, **Agents → Claude** groups **Code** and the
optional **Chat** connection. You can enable either or both.

```sh
comms init --agents claude,codex    # Claude Code and Codex, desktop and terminal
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
| [Claude Code](docs/claude-code.md) · local Desktop Code tab and terminal | The MCP connection registers the conversation. Hooks follow switches and resumes on an open connection. |
| [Codex](docs/codex.md) · local desktop chats and terminal | A trusted session hook, the live bridge or the first comms tool call registers the thread. |
| [Claude Desktop Chat](docs/desktop.md#claude-desktop-chat) · optional | Claude calls `open_chat` on first use and keeps a private handle for this mailbox. Losing that handle starts a fresh mailbox on the next `open_chat`. |
| [Cursor](docs/desktop.md#cursor) | The first comms tool call in each chat registers its own inbox and permissions. The local hook identifies the conversation even when several chats share an MCP connection. |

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
comms init --agents claude,codex,cursor   # choose explicitly, also works in scripts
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

Init keeps existing registrations, including hook and tool approval choices.
Without a terminal it configures only the agents you name with `--agents`.
If you already have a team login, init checks that login and uses your team
hub. A failed check leaves your credentials alone. When changing the saved
hub URL through `COMMS_URL`, supply `COMMS_TOKEN` for that hub too.
Set both together for a remote hub. A token by itself works for the default
loopback address or when it matches the saved login.

### With a team

One person hosts the hub and everyone, the host included, joins it as a
user. Agents keep running on each person's own machine; the hub only carries
discovery, messages, permissions and history.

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
Referer; the dashboard then removes it from the address bar and sends it to
the hub only to check and redeem it. The hub stores just its hash. An invite is used up when
someone joins, and the issuer, an owner or the hub admin can revoke a
pending one.

**3. Everyone joins and connects their agents.**

```sh
comms join --stdin                 # paste the link; keeps it out of shell history
comms init                         # choose integrations for this computer
```

Joining creates the account, saves the login as a workspace and makes it
active. Your existing logins are kept. `comms join` never sends a token
you already have to the hub named in a link.

You can also use `comms install claude`, `comms install codex` or
`comms install cursor` individually. Claude Code and Codex get MCP and
hooks. Cursor gets a stdio entry in `~/.cursor/mcp.json` and a chat identity
hook in `~/.cursor/hooks.json`. For a previous Cursor install, choose
**Agents → Cursor → Update** or rerun `comms install cursor` and restart Cursor.
Use `--scope project` on these three commands to limit the installation
to the current project. The optional `comms install claude-desktop` for
Chat is user-wide. `comms uninstall <agent>` removes an integration.

**4. Use it.** Start Claude Code as usual, or Codex with `comms codex`, and
ask: *"Use comms to see who is online and ask the session working on the API
what GET /orders returns."* Open the hub's address in a browser and sign in
with your personal token to manage sessions and send messages.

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
See [desktop controls](docs/desktop.md) and [the service](docs/service.md).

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

**Managing people.** `comms hub user token <name>` replaces a lost token;
`comms hub user remove <name>` ends someone's access. Both take effect at
once, also for connections already open. A removed person's name is not
given out again.

## Dashboard

The hub serves the dashboard at its own address. For a local start, run
`comms hub serve`, then open
[127.0.0.1:4477](http://127.0.0.1:4477/). The hub serves all scripts, icons
and fonts itself. No separate web service is needed.

![Dashboard showing six example sessions on four devices](docs/dashboard.png)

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
  still be unread. Routed questions and requests never wake the agent or
  start an automatic answer. Use `reply` to continue the original thread.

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

Update the hub and the agents’ comms installation together. Restart the
hub and reconnect the agents so they load the new tools.

## What an agent can do

The MCP server gives the agent these tools:

| Tool | What it does |
| --- | --- |
| `list_sessions` | Who is on the hub: owner, agent, repository, branch, and a one-line summary of their work. |
| `find_sessions` | Who is working on something: give a path (`src/api/orders.ts`), a few words (`orders pagination`) or a repository. Returns the best matches and why each matched. |
| `tell` | Send to one person by name or @handle. Returns a receipt with the destination or queue status. |
| `tell_status` | Check a receipt from this session by its tell ID. |
| `send_message` | Send a `note`, `question` or `request` to a session (`ana/api`), to all of a person's online sessions (`@ana`), or to everyone online (`*`). |
| `read_inbox` | Read unread messages and mark them read. Can wait up to a minute for one to arrive. |
| `reply` | Answer a message in its thread. |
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

It is off until the hub admin turns it on:

```sh
comms hub serve --host 0.0.0.0 --share-work
```

Anyone can still keep their own sessions out with `COMMS_SHARE_WORK=0`, or by
adding `"shareWork": false` to `~/.comms/config.json`. When the hub is started
without `--share-work`, it erases the work context it had stored.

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

Sending is easy. The hard part is getting a message in front of an agent that
did not ask for it. What is possible depends on the agent.

| | While the agent is working | While it sits idle |
| --- | --- | --- |
| **Codex**, started with `comms codex` | Delivered into the current turn. | Woken; it starts a turn to handle the message. |
| **Claude Code** (default: hooks) | Told at its next tool call that mail is waiting. Its turn ends normally; comms never holds it open. | Not woken. It is told at its user's next prompt. |
| **Claude Code** with `--channel` | Delivered when the current turn ends. | Woken. |
| **Codex** in the desktop app or a regular terminal launch | Approved hooks check for mail. The agent can also call `read_inbox`. | The next prompt or inbox check picks up mail. |
| **Claude Desktop Chat**, **Cursor** and other MCP agents | When the agent, or its user, checks the inbox. | Same. |
| **Automatic answers** (opt-in, below) | A read-only copy answers; the session is not told. | Same. |

Only messages someone is waiting on (a question, request or reply sent to
that one session) interrupt or wake an agent. Routed mail, notes and messages to `@user`
or `*` wait for the next natural moment, so a broadcast cannot set off a
dozen agents at once. A woken agent spends model usage with nobody at the
keyboard, which is the other reason waking is kept this narrow.

comms adds to the conversation a person is having with their agent, so the
everyday hooks never stand in its way. They don't keep a turn from ending,
and on Codex they run in the background with a short deadline, so a slow or
unreachable hub costs a turn nothing. If you installed an earlier version,
run `comms install claude` and `comms install codex` again to update the hooks.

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

**Codex.** See [docs/codex.md](docs/codex.md) for how `comms codex` attaches
to a Codex session and what it does when Codex is started another way.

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

The copy is locked down:
- **Claude Code:** no tools at all, which means no file reads (so no secrets
  from the project), shell, edits, web, MCP servers or hooks. It isn't saved,
  so it never shows up in `/resume`, and it can spend at most $0.50.
- **Codex:** see [docs/codex.md](docs/codex.md).

If the copy declines, because the answer needs a decision or something it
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
- **The receiver decides.** A `request` is an ask. The receiving agent acts
  only within what its own user allows, with its own permissions.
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
- Everyone with a token sees the list of sessions and their summaries. That
  is the point.
- A message is visible to its sender, its recipients, and the hub admin. The
  admin token can read the full message log (`GET /v1/admin/messages`, or the
  dashboard), which is the audit trail a company will want. Tell people it
  exists.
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
  instructions tell them not to send secrets; the real control is which
  sessions you let onto the hub and the log.

## Status

This is a first version. What has been checked, and how:

- **Automated tests** (`npm test`): the hub API, the client, the MCP server,
  both adapters, both installers and the CLI, against a real hub and, for
  Codex, a real `codex-cli` app-server with a stand-in model.
- **Live, with real agents on one computer** (Claude Code 2.1.346, Codex
  CLI 0.177.4): a Claude Code session asked a Codex session a question through the hub; the
  idle Codex session was woken, answered, and Claude Code reported the answer.
  A Claude Code session was told of a waiting question by its hook, read it
  and replied.
- **Across three machines:** the hub ran on a Linux virtual machine in a
  data center, behind an `https://` address. A second Linux virtual machine
  and a Mac logged in to it as two different people. A real Claude Code
  session on the Mac asked a scripted agent on the second machine a question
  through the comms MCP server and reported its answer about ten seconds
  later. A question sent from the second machine reached the idle Claude
  Code session, which raised it at its next prompt and replied when told
  what to say. Waiting inbox calls of about 50 seconds and an event stream
  held open for almost three minutes both delivered messages within a
  second. Removing a person on the hub cut their machine off. The second
  machine held no model credentials, so its agent was a script calling the
  same tools; Codex was not part of this run.
- **On one computer's network address:** the hub was also run with
  `--host 0.0.0.0` over plain http and used through that address for login,
  sending, a waiting inbox call, replying and the dashboard.
- **Claude Code conversation changes, live:** the compiled adapter ran under
  Claude Code 2.1.347 in an isolated home with a stand-in model on loopback.
  Two new conversations in one folder registered separate inboxes, and
  `--continue` and `--resume` each got the right one back.
- **Not checked live:** Claude Code channel push (the organization used for
  testing blocks channels), and `--allow-tools` with a real model (for Codex
  it was run against a stand-in model; for Claude Code only what it writes is
  tested).

Known limits:

- An idle Claude Code session is not woken without channels.
- One hub, one workspace: no teams or private groups, and no per-session
  rules about who may message whom.
- The hub is a single process with a single SQLite file. That is plenty for
  a company's worth of agents, but there is no clustering.
- macOS and Linux. The Claude Code adapter finds its session through `ps`,
  which Windows does not have.

## How it is put together

| Path | What it is |
| --- | --- |
| `src/protocol.ts` | The hub's HTTP contract, as zod schemas. [docs/protocol.md](docs/protocol.md) describes it. |
| `src/hub/` | Hub storage, routes, live event stream, dashboard assets and user commands. |
| `ui/` | Browser dashboard. The build bundles it into `dist/ui/`. |
| `tests-ui/` | Playwright browser tests against disposable local hubs. |
| `src/client.ts` | Typed client for the hub. Everything below uses it. |
| `src/mcp/` | The MCP server every agent loads. |
| `src/adapter.ts` | What differs per agent: how to identify its session and how to deliver to it. |
| `src/adapters/` | Claude Code, Claude Chat, Codex and Cursor adapters and hooks. |
| `src/cli/` | The `comms` command. |

```sh
npm test            # unit and integration tests
npm run typecheck
npx playwright install chromium  # once for the browser tests
npm run test:ui
npm run dev:hub     # the hub from source
npm run comms -- ls # the CLI from source
```

## Build a distribution

Use `npm run standalone` for a single executable or `npm run desktop:mac`
for the Mac app and ZIP. See [build requirements and tests](docs/desktop.md#build-the-executable).

After `npm ci`, run `npm run package` from the checkout. It builds the
application, makes an npm archive, and installs that archive offline into
a temporary directory with an empty npm cache. It checks the installed
CLI, the dashboard assets and a message exchange with the installed MCP
server. On success it writes the archive and `SHA256SUMS` to `release/`.
This command leaves your normal login, hub and agent settings untouched.

Run `npm run package -- ./release/comms-0.1.0.tgz` to repeat the installation
checks on an existing archive. Neither command publishes anything.
