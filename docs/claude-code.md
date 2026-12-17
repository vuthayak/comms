# Claude Code: terminal and desktop app

`comms install claude` (and `comms init` when it finds Claude) connects comms to
Claude Code wherever it runs on this computer:

- `claude` in a terminal, and editors that run it;
- the **Code** tab of the Claude desktop app, for sessions that run on this Mac.

Both read the same user files: MCP servers from `~/.claude.json` and hooks from
`~/.claude/settings.json`. One install covers both, and a session in either
shows up in comms the same way.

Ordinary desktop **Chat** is not Claude Code. It is a separate integration
(`claude-desktop`, see [desktop.md](desktop.md)).

## How the install registers the server

comms asks Claude Code to register the server, so the result is exactly what
Claude Code writes itself. It looks for Claude Code in this order:

1. `$COMMS_CLAUDE_BIN`, if it is an absolute path.
2. `claude` on `PATH`, from a terminal install.
3. On a Mac with only the desktop app, the copy of Claude Code that the app
   keeps for its Code tab, under
   `~/Library/Application Support/Claude/claude-code/<version>/<hash>/claude.app`.
   That folder can be written by anything running as you, so comms uses a copy
   only when all of these hold:
   - the app has marked it `.verified`;
   - `codesign --verify --strict` passes;
   - it is signed as `com.anthropic.claude-code` by Anthropic's team
     (`Q6L2SF6YDW`).

   comms takes the newest copy that passes. It runs that copy for
   `mcp add` and `mcp remove`, and for opt-in automatic answers (see Limits).
   Auto-update and nonessential traffic are turned off.
4. With none of these, comms writes its own `comms` entry into the servers file
   in the same shape Claude Code uses. Every other key is kept, and so are the
   file's permissions (new files are owner-only). The write is atomic: comms
   swaps the file in only if nothing else changed it while comms was working,
   and retries otherwise. Claude Code rewrites `~/.claude.json` while it runs.
   Each retry re-checks, in the exact text it is about to replace, that any
   `comms` entry is still comms' own. comms edits only a plain file: it
   refuses a symlink or anything else, and stops on any read error other than
   "file not found".

In every case comms refuses to touch an MCP server that someone else named
`comms`, or a file that is not valid JSON. `comms uninstall claude` removes only
comms' own entry, hooks and permission rule.

`$CLAUDE_CONFIG_DIR` moves both files, as it does for Claude Code. The desktop
app appears to ignore a `CLAUDE_CONFIG_DIR` set in your shell profile. If you
use one, check that the terminal and the app read the same folder.

## How a session is identified

Claude Code gives the MCP server and every hook the same conversation ID:
`CLAUDE_CODE_SESSION_ID` in the server's environment, and `session_id` in each
hook's input. Both are children of the same `claude` process, and they find each
other's files by its PID. After `/clear` or `/resume`, the hooks pass on the new
ID.

The desktop app's copy reports `CLAUDE_CODE_ENTRYPOINT=sdk-cli`. comms does
not depend on the entrypoint, so it treats both the same.

## Working in your chat

Update the hub and each teammate’s computer together. A message routed by name and replies in that
conversation wait for a natural pause, even with channel delivery enabled.
The MCP process checks for pending decisions in the background. When
you next type a prompt, a hook can mention a task or an unrouted message.
The hook reads a local file and includes no peer text.

If you [allow automatic answers](guide.md#permissions-and-automatic-answers),
a temporary copy can answer factual questions while the original session
keeps working. Questions routed by name require a second opt-in. A decline
or failed attempt leaves the question unread and the next prompt can
mention it. Use [comms decide](guide.md#asking-for-a-decision) for a personal decision, or `comms review` for task approval and release.

## What was checked

`test/claude-desktop.test.ts` covers the lookup order and the signature checks.
A planted unsigned copy, an unverified copy and the desktop app's own signature
are all rejected. It also covers the direct write: other keys, the file mode,
project scope, foreign entries, channel push, and that uninstall restores the
file.

With `COMMS_TEST_REAL_CLAUDE=1` (after `npm run build`), the same file runs the
real terminal `claude` and the desktop app's copy, each in a disposable home
without credentials. Nothing of yours is read or changed. For each, it checks
that:

- `mcp add` writes the same entry comms would write itself;
- the installed hooks fire;
- the MCP server sees the same conversation ID as the hooks;
- both resolve to the same `claude` process;
- the real comms server, on a throwaway hub, gives the session a mailbox. A
  local stand-in for the Anthropic API answers on loopback, with a dummy key
  and nothing sent off the machine, and has the model call `whoami`. Because
  Claude Code defers MCP tools, the stand-in first loads `whoami` through
  `ToolSearch`, as a real model would. The tool's result names the
  registered session, and a message from another user reaches its inbox;
- Claude Code names itself `claude-code` to MCP servers, in both runtimes.

## Limits

- **New sessions only.** A Code tab or terminal session that was already open
  picks comms up after `/mcp` reconnects it, or in a new session.
- **Channel push** needs Claude Code started with
  `--dangerously-load-development-channels`, and the desktop app does not start
  it that way. In the Code tab, messages arrive as inbox reminders at the next
  prompt or tool call.
- **Remote sessions.** Code tab sessions that run on another machine (SSH or
  cloud environments) read that machine's files. Install comms there.
- **Cowork and agent mode** in the desktop app run Claude Code in a sandbox
  with MCP tools turned off. comms does not reach them.
- **Automatic answers** (opt-in) run `claude -p` on a read-only fork of the
  conversation. They find Claude Code the same way as the install, so without
  a terminal `claude` they use the desktop app's verified copy. If nothing
  trusted is found, the question is left unanswered and nothing runs. A
  relative `$COMMS_CLAUDE_BIN` is ignored.
