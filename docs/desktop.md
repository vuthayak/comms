# Set up comms on your computer

Use the desktop controls to host a workspace, join a teammate’s hub or connect
your coding agents. You can close the controls and keep working in Claude Code,
Codex, Antigravity or Cursor. The CLI uses the same logins and settings.

## Try the interface offline

[Download the demo](https://github.com/vuthayak/comms/releases/latest/download/comms-preview.html)
or run `npm run preview` in a source checkout with dependencies installed.
Open `comms-preview.html` in a browser. Everything runs in memory in that
file. It uses sample data, makes no network requests and leaves agent settings
and real workspaces untouched.

- **Setup** shows the first screen a new user sees. Create a workspace or
  choose **Join workspace** and **Use sample invite**.
- Try **Auth fix**, **Deployment** and **No clear
  topic** under the map. Each sends a different sample note from
  `vishvah/api` to Adam. Watch which session lights up or where the note waits.
- In **Overview**, choose **My sessions**. Open `vishvah/web` from the map,
  set **Requests from** to **Nobody** and save. Then open `vishvah/review`.
  Both use Cursor in the checkout repository, with independent permissions.
- In **Routing**, choose **New message**. Send *“Does login work?”* to
  **Adam** and look for `adam/accounts`. Try *“Deployment workers are ready”*
  for `adam/infra` and *“Thanks”* for a queued message. The preview runs
  the real matcher against sample session data and simulates delivery.
  Use Maya’s waiting question to try assigning or dismissing a message.
- In **Invitations**, create a link, copy it and join from the same preview
  with a different handle. Switch back to the owner to see the used invitation.
- Open **Routing → Decisions**. Read Adam’s pagination request, type a
  decision and review the exact wording. Cancel to leave it pending or
  send the sample answer and reopen the list.
- Open **Tasks → Review task** on Maya’s webhook
  request. Change the instructions, approve the sample and open **Review
  draft**. No files, accounts or model calls are needed. **New task** lets
  you try the requester’s side.
- Try **Permissions**, **Agents** and **Hub settings**. Choose **Reset** or
  reload the file to restore the sample team.

## Manage routing

Choose **New message** in Overview and enter a name. The lines stay still
until comms receives a routing receipt. A check marks delivery to a session’s
inbox. An amber clock means the hub is holding the message for the recipient.
With reduced motion enabled, the same indicators appear without animation.

The visible map checks your account’s ten most recent outgoing receipts
every five seconds and highlights the latest change. It never loads message
bodies or other people’s receipts. To revisit a route, open **Routing**,
find the receipt under **Sent by you** and choose **Show on map**. Replaying
a route sends nothing.

Open **Routing** to choose a session for waiting messages or review your
sent receipts. Only sessions permitted to receive that message appear in
the assignment list. **Dismiss** discards the waiting text. Your sender
can check the outcome. Saving a **Fallback session** may immediately send
waiting messages to it. Choose **Keep unmatched messages here** to clear
the preference. A saved fallback can become active again when it reconnects.

The local controls send as your CLI identity. Check replies with
`comms inbox`. The hub dashboard uses its own browser address and shows
routing under **Messages → Routing**. Both surfaces use your hub login
and apply the same policy checks. The queue is loaded only when opened.

For a personal choice, select **Decision** as the message type.
**Expires after** sets the time allowed from the moment
you send it. The default is seven days. The routing receipt shows the
delivery status and the outcome separately.

To answer or decline, open **Routing → Decisions** in the local controls
or run `comms decide`. This uses a separate approval key on your device.
**Decline** lets you review the notice that will go back before you close
the request. **Cancel** leaves it pending. The hub dashboard can show the
conversation but cannot submit your [decision](guide.md#asking-for-a-decision).

## Open the real controls

Open **Comms.app** or run `comms open`. A standalone executable also opens
the controls when launched without arguments. From a source checkout,
run `npm run build` followed by `node dist/cli/main.js open`.

The local service listens on a free port on `127.0.0.1`. It uses the active
saved workspace and checks connectivity while you work. The shared hub
has a separate dashboard and address. Closing a tab, quitting the Mac menu
bar app or stopping the service leaves any hub you host running. To stop
a hub, use **Hub settings** or `comms hub stop`. Starting the service never
restarts a stopped hub or turns on network sharing.

**Keep launch links private.** Each link works once for 30 seconds.
`comms open --no-open` prints one instead of opening a browser. The page
clears the address fragment and keeps the manager key in tab session storage.
Stopping the service expires access from all its tabs. `comms open --routing`
takes you directly to the messages that need a session.

- **This computer** shows service health, the last check, any scheduled
  retry and the number of messages waiting for a session. **Start at login**
  is off until you enable it. See [service commands and settings](service.md).
- For a temporary foreground manager, use `comms desktop`. It honors
  `COMMS_URL` and `COMMS_TOKEN` from the terminal. The background service
  uses your saved login. The foreground command supports `--port 4480` and
  `--no-open`. Its printed private link lasts until you press Ctrl-C.

### Mac launcher

Move **Comms.app** into Applications before connecting agents or enabling
login startup. Both settings save paths into the app. If you move it later,
disconnect integrations and turn off login startup first, then reconnect
from the new location. The CLI is inside the app. To put it on your PATH
if you already use `~/.local/bin`, create a link there.

```sh
ln -s /Applications/Comms.app/Contents/Resources/comms ~/.local/bin/comms
```

The waveform menu bar item shows connection status and a count of messages
waiting for routing. Choose **Review routing** to open the queue, **Open
in app** for an embedded window or **Explore sample workspace** for the
offline demo. **Quit menu bar app** closes the native UI. **Stop service**
also shuts down the background controls. The CLI alone has no Mac menu bar
item. Enabling login startup through the app starts its menu bar quietly.

### Windows and Linux

Use `comms.exe` or `comms` to open the same localhost controls. An optional
tray menu offers **Open comms**, **Review routing** and **Stop service**.
The Windows helper uses PowerShell and Windows Forms. The Linux helper
uses system Python 3 with PyGObject, GTK 3 and an AppIndicator or X11
status area. On headless machines or desktops without these components,
use the CLI. Tray support is independent of the local web interface.

## Build the executable

Build on the target OS and CPU architecture. The executable packages the
[Node.js runtime](https://nodejs.org/api/single-executable-applications.html),
the CLI, agent adapters, hub and both web interfaces. Users of that build
need no separate Node installation. Their coding agents are installed separately.

Use an official Node 26 distribution with `--build-sea` and its accompanying
`LICENSE`. Verify the archive against the release’s signed `SHASUMS256.txt`
before extracting it. A package manager’s Node can depend on extra system
libraries. Set `COMMS_BUILD_NODE` to the absolute path to the official binary
if your usual Node is different. Without this override, the build checks
`release/toolchain/node-v<version>-<platform>-<arch>/bin/node` (or `node.exe`
at the root of the distribution on Windows) for the running Node version,
then the executable running npm. Keep the license beside the binary or in
its parent directory.

```sh
npm ci
npm run standalone
npm run test:standalone
```

The result is `release/comms` or `release/comms.exe` with a SHA-256 sidecar.
The test copies just the executable to a temporary profile with an empty
PATH and exercises the service, local hub, web assets and MCP.

For the Mac app, install Xcode Command Line Tools and run the following
from a logged-in desktop. The Mac build also runs the standalone build.

```sh
npm run desktop:mac
npm run test:mac
```

This writes `release/Comms.app` and `release/Comms-mac-<arch>.zip`.
The test unpacks the archive, checks the signature, version and minimum
macOS target, then runs the launcher in a disposable home. The launcher
targets the same macOS version as its bundled runtime. The Apple silicon
build for v0.4.0 targets macOS 13.5 and later.

The app uses ad hoc signing. It has no Developer ID signature or Apple
notarization, so macOS may block downloaded copies. Keep system security
settings enabled and use the [npm installation](../README.md#install)
if that happens.

## Host a workspace or join a teammate

1. On the host computer, choose **Create workspace**. Enter a name and your
   handle. You become the owner and are signed in automatically.
2. Leave **Allow network access** off to try it alone. For teammates on other
   computers, turn it on for this run. Use a trusted private network or VPN.
   The built-in listener uses plain HTTP on all interfaces when sharing.
   Keep the host awake and reachable while the team is using it.
3. Choose **Invite teammate**. Pick an expiry and optionally reserve a handle.
   Copy a reachable link and share it privately. The link is single-use and
   shown once. Revoke unused links under **Invitations**.
4. On the other computer, choose **Join workspace**, paste the full link and
   enter the handle. Leave the local name blank to choose an unused name.
   Each person gets a separate account. If you already claimed a link in a
   browser, follow the login instructions shown there to connect your CLI.
5. On each computer, open **Agents** and confirm each integration you want
   to install. Start or resume a conversation. **Overview** checks for new
   sessions every five seconds while visible. You can keep several projects
   open. Each connected session appears on its own, without adding projects.
   If a session is missing, ask the agent to use comms `whoami` or check
   **Diagnostics**. Cursor, Antigravity and Claude Chat register each
   conversation on its first use of comms.

The workspace switcher changes where new sessions connect. Existing sessions
stay on their original hub. **Hub settings** can stop or start a hub you host
here. Stopping it disconnects everyone while preserving messages and logins.
Choose network access again at each start.

### Desktop apps and terminals

In **Agents**, open the **Claude** section. Connect **Code** once for both
the local **Code** tab of Claude Desktop and the terminal. You can connect
**Chat** independently. Select **Codex** once for both local chats in the desktop
app and the terminal. Select **Antigravity** once for both the CLI and the
desktop app. Restart the apps and review any hooks before testing.
On a Mac the same controls work if the desktop app provides the only copy
of the coding agent. See [Claude Code](claude-code.md), [Codex](codex.md) and
[Antigravity](antigravity.md) for supported runtimes and configuration paths.

Sessions are keyed to the native conversation. For example, open two chats
in the same folder. Choose **Overview → My sessions**, open one, change
**Requests from** and save. The other keeps its original permissions.
Resuming a conversation with the same native ID brings back its own inbox.

### Claude Desktop Chat

The regular **Chat** tab has a separate, optional connection. Choose
**Agents → Claude → Chat → Connect**, or run
`comms install claude-desktop`. Fully quit and reopen Claude, then ask
“Use comms to see who’s online.” Allow the local tools when prompted.
This uses the [local MCP configuration](https://modelcontextprotocol.io/docs/develop/connect-local-servers)
under `~/Library/Application Support/Claude/claude_desktop_config.json` on
a Mac. Disconnecting removes the managed `comms-chat` entry. It leaves
the Code integration and unrelated settings alone.

Chat can share one connection across conversations. When it first needs
comms, Claude calls `open_chat` and uses the returned private handle for
future calls in that conversation. No manual session entry is required.
This handle is visible to the model and can appear in tool history. Keep
it private. It works with the same login after a restart. If the handle
falls out of context or the login changes, Claude needs to open a new
mailbox with default permissions. This is a best-effort conversation
association. A chat that copies another chat’s handle under the same login
can use that mailbox.

Each mailbox appears in **Overview** when opened. It has separate message
and request settings. Mail waits for an inbox check. There are no Chat
hooks, automatic answers or Git reports. Starting the app alone creates
no Chat sessions. When the Code tab imports Chat extensions, comms hides
the Chat tools from Claude Code to keep the native Code integration separate.

### Cursor

Choose **Agents → Cursor → Connect** or run `comms install cursor`.
If you connected Cursor before per-chat inboxes were available, choose
**Update** or run the install command again. For a project install, run
`comms install cursor --scope project` in that project. Restart Cursor,
enable comms in **Customize → MCPs** and allow the hook. Ask the agent to
use `comms_whoami` in each chat you want to try.

Each conversation appears in **Overview** on its first comms tool call.
Opening a project alone creates no sessions. Two chats in the same folder
have separate addresses, inboxes, summaries and permission overrides.
Resuming the same conversation restores its inbox. Older shared mail and
overrides stay with the original session because their intended chat is
unknown. New chats start with your account defaults.

Cursor can share one MCP process across chats. The installer adds the server
in `.cursor/mcp.json` and a [preToolUse hook](https://cursor.com/docs/hooks)
in `.cursor/hooks.json` at the same scope. The hook matches the comms tools,
replaces any supplied chat value with a short-lived signed value for this
conversation and tool, and runs locally. It sends no raw conversation ID to
the hub. The MCP server refuses a call if identity verification fails. If
you switch workspaces, restart the Cursor MCP server so it and the hook
use the same login.

Mail waits for an inbox check. Cursor has no automatic answers or background
heartbeat. The session appears offline about 90 seconds after its last
activity with the hub and returns on the next comms call. In the source
build, Cursor and Claude Desktop Chat can get a short reminder with a
session lookup, status update or `whoami`. The reminder never includes
the peer’s words. Ask your agent to read the inbox when convenient.

### Antigravity

Choose **Agents → Antigravity → Connect** or run
`comms install antigravity`. One connection covers the Antigravity CLI, the
desktop app and the Antigravity IDE because they share
`~/.gemini/config/mcp_config.json` and `~/.gemini/config/hooks.json`. Restart
Antigravity and start a new conversation. For a project install, run
`comms install antigravity --scope project` in that project; it writes
`.agents/mcp_config.json` and `.agents/hooks.json`.

Antigravity can share one MCP process across conversations. Its `PreToolUse`
hook matches `call_mcp_tool` and `mcp_comms_*`, replaces any supplied `chat`
value with a short-lived signed value for this conversation, tool and login,
and sends no raw conversation ID to the hub. Subagents share their root
conversation’s mailbox. The MCP server refuses a call if identity
verification fails.

`SessionStart` registers the conversation. `PreInvocation` checks for mail
before model calls and injects only a fixed reminder, never peer text. Mail
waits for an inbox check; Antigravity has no live wake-up or automatic
answers. The MCP connection keeps the session online while it is open.
Antigravity keeps its own tool approval policy, so it may ask before using a
comms tool. See [Antigravity](antigravity.md) for details.

### Settings and troubleshooting

- **Tasks** shows work proposed by teammates. You can also use
  [`comms review`](tasks.md#review-in-your-terminal) without opening a browser. Enable approvals on one
  trusted device to choose the inputs and review drafts. Tasks can be
  proposed from the hub dashboard too. [Task controls and privacy](tasks.md)
- **Agents** manages user-level registrations on this computer across
  workspaces. Use the CLI for project scope and advanced options. For
  Codex live delivery and automatic answers, see [comms codex](codex.md).
  Antigravity has no live wake-up or automatic answers.
- **Permissions** sets your defaults for messages, requests and automatic
  answers. Click one of your sessions in **Overview** to change any of these
  settings separately. A shield marks sessions with custom permissions.
  Choose **Use defaults** and save to follow all of your defaults again.
  Automatic answers start off. **Answer questions routed by name** extends
  your direct setting to eligible routed questions and follow-ups. A copy
  can see the conversation and spend model credits. **This computer** can
  block work sharing or automatic answers across workspaces. A device
  switch alone never grants permission to answer.
- **Share work context** starts off. Owners can enable changed paths and
  commit subjects for the hub. Turning it off erases work reports. Previous
  overlap notices stay in message history.
- **Diagnostics** shows connectivity, configuration and agent checks. Use
  **Refresh** after changes from another terminal. If environment variables
  override your login, restart the manager without `COMMS_URL` and
  `COMMS_TOKEN` to switch saved workspaces.
- **Web dashboard** opens the hub’s own sign-in page. Use it for inboxes,
  history and workspace administration. Sign in with your personal token.
  If you created or joined the workspace here, your active login is the
  top-level `url` and `token` in `~/.comms/config.json` by default. Check
  that the dashboard address matches before pasting the token. Keep the
  file private. The desktop link cannot sign you in to the dashboard.

## CLI equivalents for agents

Workspace commands support `--json`. Keep invitation links and credentials
out of transcripts and command arguments. Use `comms join --stdin` to paste
an invitation privately.

| Task | Command |
| --- | --- |
| Open the local manager | `comms open`, `comms open --routing` |
| Check the background service | `comms service status --json` |
| Start or stop the service | `comms service start`, `comms service stop` |
| Start at login | `comms service login on`, `comms service login off` |
| Host a local workspace | `comms create acme --user ana --json` |
| Invite a teammate | `comms invite --name ben --expires 24h --json` |
| Join from another machine | `comms join --stdin --name ben --json` |
| List or switch workspaces | `comms workspaces --json`, `comms switch acme --json` |
| Connect agents | `comms init --agents claude,codex,antigravity,cursor` |
| Add regular Claude Desktop Chat | `comms install claude-desktop` |
| Connect Antigravity CLI and desktop app | `comms install antigravity` |
| Send by name from the CLI | `comms tell Adam --stdin --json` |
| Check sent receipts | `comms tells --json` |
| Review your private queue | `comms pending --json` |
| Set a fallback session | `comms routing --default ana/api --json` |
| Inspect permissions | `comms policy --json`, `comms device --json` |
| Block requests from teammates for one session | `comms policy --session ana/api --requests-from '[]' --json` |
| Restore the defaults for one session | `comms policy --session ana/api --reset --json` |
| Check this computer | `comms doctor --json` |
| Control a hosted hub | `comms hub status`, `comms hub stop`, `comms hub start` |
