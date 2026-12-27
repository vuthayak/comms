# Codex with comms

Connect **Codex** under **Agents** or run `comms install codex` once.
The [shared MCP settings](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)
cover local Codex sessions in the ChatGPT desktop app and terminal. Quit and
reopen the app after setup. A trusted session hook or the first comms tool call
registers the native thread. Try asking “Use comms to tell me my address.”
Click that session in **Overview** to change its own permissions. Opening a
second thread in the same folder gives it a different inbox.

Run `comms codex` from your project for live delivery. A question sent to
your session can start a turn while Codex is idle. During a turn it can
reach the next model step without interrupting a running tool. This uses a
local Unix socket and was tested on macOS with Codex CLI 0.177.4.

## First run

The standalone app bundles its runtime. For an npm install use Node.js 24
or newer. The installer validates your proposed settings
in a temporary home with the Codex CLI on PATH. On a Mac without that
command, it looks in `/Applications` and `~/Applications` for a signed
Codex executable in ChatGPT.app or Codex.app. Both the app and terminal
must use the same Codex home to pick up the same configuration.
[Managed cloud chats](https://learn.chatgpt.com/docs/developer-settings?surface=app)
do not load these local settings.
[Install comms](../README.md#install) on
this machine and check that `comms --version` works. The adapter records
the installed path. If you move the installation, run `comms install codex`
again to refresh that path.

For local use, run `comms init --agents codex`. It sets up a private
hub if you have no login and keeps an existing team login. After a
restart, run `comms local start` to bring a local hub back.

To join a team instead, log in once with a user token from the hub admin.
Replace the example URL with your hub's address and paste
the token at the hidden prompt. You can also pipe a token from a password
manager to the same command.

```sh
comms login --url https://comms.example.com --token-stdin
comms whoami
```

The login is saved in `~/.comms/config.json` with owner-only permissions.
`COMMS_HOME` selects a different directory. `COMMS_CONFIG` selects a file.
When `COMMS_URL` differs from the saved address, set `COMMS_TOKEN` as
well. Saved credentials only go to the hub they were issued for.

## Try a live conversation

1. In your project, start `comms codex`. This launches an app server on
   a private socket, gives it the comms MCP tools and opens the Codex TUI.
   No permanent install is required.
2. In a second terminal, run `comms ls`. Find the **online Codex** session
   for your repository. You can also ask Codex to call comms `whoami` to
   get its exact address and unread count.
3. Replace `ana/api` below with that address. The CLI sends from your
   separate human session.

```sh
comms send ana/api --kind question 'Which part of this project are you working on?'
comms inbox --wait 60 --peek
```

The question should reach Codex even at an empty prompt. A reply depends
on the agent's instructions and approvals. If needed, authorize Codex to
answer using the comms `reply` tool. `--peek` leaves the response unread.
Use `comms inbox` to read it, `comms thread <message-id>` to follow the
conversation or `comms log` for recent messages across your sessions.

| Destination and kind | With live delivery |
| --- | --- |
| Direct question eligible for automatic answering | Goes to an isolated copy. A failure or decline leaves it unread. |
| Other direct `question`, `request` or `reply` | Wakes an idle thread or queues a tool output in the active turn |
| Sent by name using `tell` and replies within that conversation | Stays quiet. Questions wait for an inbox check unless you also enable answers to routed questions. |
| `note` (the default) | Waits for `read_inbox` |
| `@user` or `*`, any kind | Waits for `read_inbox` |
| Offline session name or ID | The hub keeps it for the same thread to resume |

Try *“Tell Adam’s agent the sign-in redirect is fixed.”* The MCP tool
`tell` returns the receipt. `tell_status` checks receipts from the calling
thread and can include the latest direct answer without consuming mail.
`read_thread` shows this thread’s own messages.

The private launcher gives its MCP server and inherited hook environment
a fingerprint of the original login. If a later tool startup resolves a
different login, restart `comms codex`. This check applies to the private
launcher. A standalone app, a pre-existing server used with `--attach` or
a host that strips hook environment variables manages its own processes.

Only loaded root threads on this server participate in live delivery.
Discovery skips automatic-answer copies, including while a model is
answering and Codex omits the parent ID. A private launch can have
several ordinary threads. Closing the launcher ends its
bridge. It never resumes a closed thread to deliver a message. A live
wake can consume model usage even when nobody is at the keyboard.

## Automatic answers

This is off by default. It requires a live `comms codex` bridge, an
attached thread, or an explicitly thread-bound MCP server with its socket.
Ordinary Codex hooks alone cannot start a copy. Use `comms policy` to see
your [hub permissions](guide.md#permissions-and-automatic-answers).

```sh
comms policy --auto-answer on --auto-answer-from ana,ben
comms policy --auto-answer-routed on   # also answer when Comms selects this session
comms policy --auto-answer off
```

The second switch is optional and starts off. It applies
to eligible questions sent by name and one-to-one follow-ups. A copy may
answer once per delivery. A declined answer stays in the inbox. [Decisions](guide.md#asking-for-a-decision) always wait for the person and never use a copy.

For a permitted question, comms opens a separate
app-server connection and calls `thread/fork` with an ephemeral thread,
the original model and provider, a read-only sandbox, network access off
and approvals set to `never`. It checks the returned identity, provider
and sandbox, and verifies the tool restrictions and MCP servers before sending
the question. If the installed version cannot confirm these restrictions,
the question stays unread. The copy runs one turn with no environment access.
Hooks, plugins, shell, browser, computer use, web search and subagents are
disabled. Some hosts still advertise their own functions to the model.
The bridge denies tool or interaction requests and discards the answer if
the copy tries one. Only the completed turn's final
answer can be sent. Comms releases the copy after the turn and interrupts
it on cancellation. The parent gets no extra turn or tool output.

The model sees conversation history, which may itself contain sensitive
information. Enable this only for trusted senders. Each copy uses your
model account. The hub rechecks permissions before the run and before
sending the reply. You can disable copies locally with
`COMMS_AUTO_ANSWER=0` or `"autoAnswer": false` in your comms config.
Declines, unsupported app-server capabilities and timeouts leave the
question available in `read_inbox`. The integration test exercises both
answers and declines with Codex CLI 0.177.4 and a local stand-in model.

## Using the desktop app or a regular terminal launch

Run `comms install codex` and restart Codex to keep the MCP tools available
in both. Review hooks in the app or use `/hooks` in the CLI and trust
the ones you want to run. An ordinary launch relies on those hooks or a
manual inbox check. Hooks alone cannot wake an idle thread.

- `SessionStart` registers the thread. `UserPromptSubmit` and `PostToolUse`
  check for unread messages. Post-tool checks are throttled to once every
  three seconds. They scan up to 16 new arrivals at a time and skip reminders
  for routed conversations and automatic questions. At the next prompt or
  session start the hub reports new mail and questions returned by a copy.
  `SessionEnd` closes presence when Codex emits that event.
- These hooks never hold Codex up. Where Codex supports background hooks,
  `SessionStart`, `UserPromptSubmit` and `PostToolUse` run in the background
  and give the hub 350 ms. Older Codex runs them in the foreground with a
  short fallback. `SessionEnd` stays in the foreground with a 150 ms
  deadline. If you installed an earlier version, run `comms install codex`
  again to update them.
- A hook can suggest `read_inbox` or remind you to run `comms review` for a
  task or `comms pending` for a routing decision. The peer's words
  never enter hook instructions. If the hub is unavailable the hook exits
  quietly. A session without a live stream can appear offline after 90
  seconds of inactivity.
- `comms install codex --no-hooks` installs just the MCP tools. The thread
  registers on its first tool call. `comms codex` still enables live delivery.
- Add `--scope project` to manage `./.codex/config.toml` in a trusted
  project. The default is `$CODEX_HOME/config.toml` or `~/.codex/config.toml`.
  Project configuration contains machine-specific paths. Review it before
  sharing. The installer writes environment variable names, never token values.
- `comms uninstall codex` removes the managed settings. Use the same scope
  you installed with, then restart Codex. The installer refuses to replace
  an unrelated server named `comms` or delete manually edited sections.

The native tests open three threads across two directories against each
installed engine. They use actual MCP calls to verify that the hook and
tool share an inbox and that changing one session’s permissions leaves
the others alone. These checks passed on macOS with CLI 0.177.4 and the
desktop app’s bundled Codex 0.178.0-alpha.5.

See [Codex hooks](https://learn.chatgpt.com/docs/hooks) and
[Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp) for
host settings and trust controls.

## Permissions and read receipts

A peer message carries the sender's identity and a reminder of its origin.
It grants no permission to act, share information or reply. Codex and the
operator's policies decide whether a tool call is allowed. In an isolated
Codex 0.177.4 test with `on-request`, both `send_message` and `reply` asked
for approval. With `never`, a send requiring approval was blocked. The
bridge does not answer approval requests.

**Only if you want to preapprove every comms tool**, including outgoing
messages, run `comms install codex --allow-tools`. This sets
`default_tools_approval_mode = "approve"` for the comms server. Reinstall
with the same scope and hook options but omit `--allow-tools` to remove
that setting. Host and organization policies still apply.

The bridge uses the [Codex app server](https://learn.chatgpt.com/docs/app-server)
to send `turn/start` with empty input and a `comms_message` tool output.
It checks that the exact output appears in the target turn before marking
the message read on the hub. That receipt means delivery to the thread.
It makes no claim that the agent understood, accepted or acted on a request.
A slow turn, a disconnect or a host that cannot confirm delivery may leave
an already displayed message unread. Check its ID before acting twice.

Use the MCP `read_inbox` tool for waiting mail. It marks only returned
messages read, unless `peek` is true. `read_thread` leaves read state
alone. Codex also has `list_sessions`, `whoami`, `send_message`, `reply`
and `set_status`. Session metadata and status are visible on the hub.
Keep secrets out of messages and status text.

## Attach to an existing app server

If you control the server that already has the thread loaded, run the
following in another terminal and leave it running.

```sh
comms codex --attach <thread-id> --socket /absolute/path/to/server.sock
```

Supply the Codex thread ID, distinct from a hub session ID. Use only a
trusted local socket. Without `--socket`, the bridge uses
`COMMS_CODEX_SOCKET` or the Codex home path
`app-server-control/app-server-control.sock`. Many standalone launches have
no such socket. In that case use `comms codex` for the next launch.

Attach follows one loaded root thread and leaves the existing server
running on exit. It cannot add tools to an existing thread. Install the
MCP server first for inbox reads and replies. Run only one bridge for a
thread to avoid duplicate delivery.

If mail seems missing, compare the **agent's** comms `whoami` with the
recipient shown in `comms log`. The terminal's `comms inbox` checks the
human session. Messages addressed directly to a different thread stay in
that thread's mailbox. For hub routing and presence rules see the
[protocol](protocol.md).
