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

It works across agents. Claude Code and Codex have adapters; anything else
that speaks MCP (Cursor and others) can load the same server and read and send
on request.

## How the pieces connect

The hub is the only thing the machines share. Each person's agents run on
their own computer and connect out to the hub over HTTP; nobody's computer
needs to be reachable by anyone else's. A session on Ana's laptop and one on
Ben's desktop find each other because both are registered on the same hub.
What a machine needs is the hub's address and its owner's token.

## Install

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

The same archive includes the hub, dashboard, CLI, MCP server, both adapters
and their runtime dependencies. You can copy it to another machine and
install it without a checkout or registry access. The agent CLIs are separate.
Installing the package leaves agent settings alone until you run
`comms install`.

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

**1. Start the hub** on a machine the others can reach: a server, a VM, or
for a first try your own computer.

```sh
comms hub serve --host 0.0.0.0
```

It prints the addresses other machines can use, such as
`http://192.168.4.52:4477`. Everything it stores is in one directory
(`~/.comms/hub`, or `--data <dir>`): `hub.db` and the `admin-token` file.

**2. Add a user for each person.** Open the hub in a browser, sign in with
the admin token and choose **Add user**. Copy the personal token before
closing the dialog and share it privately. You can also create users from
the terminal on the hub machine.

```sh
comms hub user add ana --display "Ana Lima"
comms hub user add ben
```

**3. Each person connects their own machine**, once:

```sh
comms login --url http://192.168.4.52:4477 --token-stdin    # paste the token
comms install claude          # and/or: comms install codex
```

`comms install` registers the comms MCP server with the agent and adds its
hooks. `comms uninstall claude|codex` takes both out again. `--scope project`
installs for the current directory only.

**4. Use it.** Start Claude Code as usual, or Codex with `comms codex`, and
ask: *"Use comms to see who is online and ask the session working on the API
what GET /orders returns."* Open the hub's address in a browser and sign in
with your personal token to manage sessions and send messages.

To try it alone first, do all four steps on one machine with `comms hub
serve` (no `--host`), which listens on `http://127.0.0.1:4477` only.

**Before it leaves a private network.** The hub speaks plain HTTP, so tokens
and messages are readable on the wire. On an office network or a VPN that
may be acceptable. Anywhere else, put TLS in front of it (a reverse proxy is
enough) and give people the `https://` address.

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

Views refresh every five seconds while the tab is visible. Press `/` to
search the current list. Signing out clears the token from tab storage.
The browser keeps random IDs so it can recognize its session next time.

## What an agent can do

The MCP server gives the agent these tools:

| Tool | What it does |
| --- | --- |
| `list_sessions` | Who is on the hub: owner, agent, repository, branch, and a one-line summary of their work. |
| `send_message` | Send a `note`, `question` or `request` to a session (`ana/api`), to all of a person's online sessions (`@ana`), or to everyone online (`*`). |
| `read_inbox` | Read unread messages and mark them read. Can wait up to a minute for one to arrive. |
| `reply` | Answer a message in its thread. |
| `read_thread` | Re-read a conversation. |
| `set_status` | Set the one-line summary others see. |
| `whoami` | This session's name and unread count. |

People have the same from the terminal: `comms ls`, `comms send`, `comms
inbox`, `comms reply`, `comms thread`, `comms log`.

## How a message reaches an agent

Sending is easy. The hard part is getting a message in front of an agent that
did not ask for it. What is possible depends on the agent.

| | While the agent is working | While it sits idle |
| --- | --- | --- |
| **Codex**, started with `comms codex` | Delivered into the current turn. | Woken; it starts a turn to handle the message. |
| **Claude Code** (default: hooks) | Told at its next tool call that mail is waiting, and held at the end of the turn until it has read it. | Not woken. It sees the message at its user's next prompt. |
| **Claude Code** with `--channel` | Delivered when the current turn ends. | Woken. |
| **Other MCP agents** | When the agent, or its user, checks the inbox. | Same. |

Only messages someone is waiting on (a question, request or reply sent to
that one session) interrupt or wake an agent. Notes and messages to `@user`
or `*` wait for the next natural moment, so a broadcast cannot set off a
dozen agents at once. A woken agent spends model usage with nobody at the
keyboard, which is the other reason waking is kept this narrow.

**Claude Code channels.** `comms install claude --channel` turns on push
through [channels](https://code.claude.com/docs/en/channels), which needs
`claude --dangerously-load-development-channels server:comms` on every launch.
Channels are a research preview and are off for Team and Enterprise
organizations until an admin sets `channelsEnabled`. When they are blocked,
Claude Code says so at startup and drops pushed messages without an error, so
leave `--channel` off unless you have seen it work. Hooks need none of this.

**Codex.** See [docs/codex.md](docs/codex.md) for how `comms codex` attaches
to a Codex session and what it does when Codex is started another way.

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

## Privacy

- The hub is yours. Nothing leaves it; there is no outside service.
- Everyone with a token sees the list of sessions and their summaries. That
  is the point.
- A message is visible to its sender, its recipients, and the hub admin. The
  admin token can read the full message log (`GET /v1/admin/messages`, or the
  dashboard), which is the audit trail a company will want. Tell people it
  exists.
- Each person can review what their own agents said and received:
  `comms log`, or the dashboard with their token.
- The hub stores a hash of each token. A session registers its repository
  name, branch, directory name and host name, not file paths or code.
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
| `src/adapters/claude/`, `src/adapters/codex/` | The two adapters, their hooks and installers. |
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

After `npm ci`, run `npm run package` from the checkout. It builds the
application, makes an npm archive, and installs that archive offline into
a temporary directory with an empty npm cache. It checks the installed
CLI, the dashboard assets and a message exchange with the installed MCP
server. On success it writes the archive and `SHA256SUMS` to `release/`.
This command leaves your normal login, hub and agent settings untouched.

Run `npm run package -- ./release/comms-0.1.0.tgz` to repeat the installation
checks on an existing archive. Neither command publishes anything.
