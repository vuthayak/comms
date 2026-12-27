# CLI reference

`comms --help` prints the same commands. This page groups them by task and
links to the guides for detail. Client commands accept `--json`, and
`COMMS_URL` and `COMMS_TOKEN` override the saved login.

An address is `user/label` or a session ID for one session, `@user` for that
person's online sessions, or `*` for everyone online. `--stdin` reads a
message body from stdin.

## Setup

| Command | What it does |
| --- | --- |
| `comms --version` | Print the version. |
| `comms init [--agents claude,codex,antigravity,cursor,claude-desktop\|none] [--share-work]` | Start or check the local hub, then connect the agents you pick. |
| `comms local start [--share-work] \| status \| stop` | Control the single-player hub. |
| `comms doctor` | Check settings, the hub, your login, agent integrations and device opt-outs, and say what to fix. |
| `comms open [--routing] [--no-open] [--json]` | Open the browser controls, starting the service if needed. `--routing` opens waiting messages. |
| `comms service start \| stop \| status [--json]` | Manage the local background service. |
| `comms service open [--routing] [--no-open] [--json]` | Open the browser controls through the service. |
| `comms service login on \| off [--json]` | Start the service when you log in. |
| `comms desktop [--port <n>] [--no-open]` | Run the controls in the foreground for one terminal session. |
| `comms login [--url <hub>] (--token-stdin \| --token <token>) [--workspace <name>]` | Save a login by hand. |
| `comms whoami` | Show who you are signed in as. |
| `comms policy [--session <user/label or id>] [--receive-from <list>] [--requests-from <list>] [--auto-answer on\|off] [--auto-answer-from <list>] [--auto-answer-routed on\|off]` | Show or change permissions. Lists take handles separated by commas, `'*'` or `'[]'` for nobody. |
| `comms policy --session <user/label or id> --reset` | Go back to account defaults for one session. |
| `comms device [--share-work on\|off] [--auto-answer on\|off]` | This device's opt-outs, for every workspace. |

More on [local setup](guide.md#set-it-up), [permissions](guide.md#permissions-and-automatic-answers),
the [background service](service.md) and [desktop controls](desktop.md).

## Workspaces

One hub is one workspace. The active workspace is what new agent sessions use.

| Command | What it does |
| --- | --- |
| `comms create <name> [--user <handle>] [--display <full name>] [--port <n>] [--network] [--share-work]` | Host a new hub here and own it. `--network` lasts until the hub stops. |
| `comms invite [--name <handle>] [--expires 7d]` | Make a single-use invite link. |
| `comms invite list` | List invites. |
| `comms invite revoke <id>` | Revoke a pending invite. |
| `comms join <invite link> \| --stdin [--name <handle>] [--workspace <name>]` | Join a hub with an invite. |
| `comms workspaces` | List workspaces; `*` marks the active one. |
| `comms switch <workspace>` | Change the active workspace. |
| `comms hub start [--workspace <name>] [--network] [--share-work on\|off]` | Start a hub this machine hosts. |
| `comms hub stop \| status [--workspace <name>]` | Stop or check a hub this machine hosts. |
| `comms hub share-work on\|off [--workspace <name>]` | Turn work sharing on or off. Owners only. |

More on [team setup](guide.md#with-a-team) and the [team pilot runbook](pilot.md).

## Messaging

| Command | What it does |
| --- | --- |
| `comms ls [--user <handle>] [--all]` | List sessions and what they're working on. |
| `comms find [words] [--file <path>] [--repo <repo>]` | Find who is working on something. |
| `comms tell <person> <body> [--kind note\|question\|decision\|request] [--request-id <key>]` | Send to one person by name or `@handle`, one session or a private queue. |
| `comms tells [<tell-id> \| --limit <n>]` | See delivery status and a question or decision reply. |
| `comms send <to> <body> [--kind note\|question\|decision\|request] [--idempotency-key <key>]` | Send to a session, `@user` or `*`. |
| `comms send --reply-to <message-id> <body>` | Reply in a thread. |
| `comms reply <message-id> <body>` | Reply in a thread. |
| `comms inbox [--wait [seconds]] [--peek] [--all] [--after <seq>] [--limit <n>]` | Read messages for this machine's CLI session. Marks them read unless `--peek` is set. |
| `comms thread <message-id>` | Read the part of a conversation this session sent or received. |
| `comms log [--limit <n>]` | Recent messages across your sessions. |
| `comms pending [assign <tell-id> <session> \| dismiss <tell-id>]` | See or act on messages waiting for your choice. |
| `comms routing [--default <session> \| --clear]` | Show or set your fallback session for routed messages. |

For `tell` and `send`, `--kind decision` also takes `--expires` from `1m` to
`30d`, such as `30m`, `24h` or `7d` (default `7d`).

More on [sending by name](guide.md#sending-by-name) and
[delivery](guide.md#how-a-message-reaches-an-agent).

## Decisions

| Command | What it does |
| --- | --- |
| `comms decide [<message-id>]` | Personally answer or decline a decision in your terminal. |
| `comms tells <tell-id>` | Check whether a decision is pending, answered, declined or expired. |
| `comms tell <person> --kind decision [--expires <duration>] <body>` | Ask someone for a decision. |

Decisions block automatic answers and go to one session. See
[asking for a decision](guide.md#asking-for-a-decision).

## Tasks

| Command | What it does |
| --- | --- |
| `comms task <person\|user/session> <objective> [--kind review\|tests\|patch] [--title <title>] [--files <suggestions>] [--request-id <key>] [--stdin]` | Propose a review, test draft or patch. |
| `comms tasks [<task-id> \| --limit <n>]` | See proposals and released results. |
| `comms tasks cancel <task-id>` | Withdraw a proposal. |
| `comms review [<task-id>]` | Review a proposal or a draft in your terminal. |

More in the [tasks guide](tasks.md).

## Agents

| Command | What it does |
| --- | --- |
| `comms install claude [--scope user\|project] [--no-hooks] [--channel] [--allow-tools]` | Connect Claude Code. |
| `comms install codex [--scope user\|project] [--no-hooks] [--allow-tools]` | Connect Codex. |
| `comms install antigravity [--scope user\|project]` | Connect the Antigravity CLI and desktop app. |
| `comms install cursor [--scope user\|project]` | Connect Cursor. |
| `comms install claude-desktop` | Connect Claude Desktop Chat (`--scope user` only; Claude Code uses `install claude`). |
| `comms uninstall claude\|codex\|antigravity\|cursor\|claude-desktop [--scope user\|project]` | Remove an integration. |
| `comms codex [Codex arguments]` | Start Codex with live peer delivery. |
| `comms codex --attach <thread-id> [--socket <path>]` | Attach to a running Codex thread. |
| `comms mcp --agent <name> [--label <label>] [--key <key>]` | Run the MCP server for an agent. Generic agents take `--key`. |
| `comms mcp --agent codex [--thread <id> [--socket <path>]]` | Run the Codex MCP server. |
| `comms hook claude\|codex\|antigravity <event>` | Read hook JSON on stdin. |

`--allow-tools` preapproves all comms tools, including sending messages.
`--channel` opts into Claude Code channel delivery where the organization
allows it. More on [Claude Code](claude-code.md), [Codex](codex.md),
[Antigravity](antigravity.md), [Cursor](desktop.md#cursor) and
[Claude Desktop Chat](desktop.md#claude-desktop-chat).

## Hub admin

`comms hub --help` prints the hub commands. `hub user` commands work on the
database directly, so run them on the machine that hosts the hub.

| Command | What it does |
| --- | --- |
| `comms hub serve [--port <n>] [--host <address>] [--data <dir>] [--share-work] [--public-url <url>]` | Run a hub in the foreground. |
| `comms hub user add <name> [--display <full name>] [--owner] [--data <dir>]` | Add a user. |
| `comms hub user role <name> owner\|member [--data <dir>]` | Change who may invite people. |
| `comms hub user list [--data <dir>]` | List users. |
| `comms hub user token <name> [--data <dir>]` | Issue a new token; the old one stops working. |
| `comms hub user clear-owner-key <name> [--data <dir>]` | Let someone claim a new approval key. |
| `comms hub user remove <name> [--data <dir>]` | End someone's access. |

More on [running a hub by hand](guide.md#with-a-team) and the
[hub API](protocol.md).
