# Developing comms

## Run from source

Use Node.js 24 or newer with npm for the CLI, web interfaces and tests.
See [building a native executable](desktop.md#build-the-executable) for the
additional packaging tools. To try the offline interface, run the following
commands and open `comms-preview.html`.

```sh
git clone https://github.com/vuthayak/comms.git
cd comms
npm ci
npm run preview
```

To connect agents from your terminal, build the CLI and run setup.
If you have an invitation, run `node dist/cli/main.js join --stdin`
before `init`.

```sh
npm run build
node dist/cli/main.js init
node dist/cli/main.js doctor
```

Use `node dist/cli/main.js review` to handle task decisions, or
`node dist/cli/main.js open` for the optional browser controls.
Use `npm link` if you want a global `comms` command for this checkout.
Keep the checkout in place while linked or when an agent integration
references its files. For isolated tests, use a temporary home as the
integration tests do. `COMMS_HOME` alone only relocates comms data.
An agent installer can still write to that agent’s normal settings.

## How it is put together

| Path | What it is |
| --- | --- |
| `src/tasks/` | Local approvals, short-lived permissions and isolated draft generation. |
| `src/protocol.ts` | The hub's HTTP contract, as zod schemas. [Protocol guide](protocol.md) describes it. |
| `src/hub/` | Hub storage, routes, live event stream, dashboard assets and user commands. |
| `ui/` | Browser dashboard. The build bundles it into `dist/ui/`. |
| `tests-ui/` | Playwright browser tests against disposable local hubs. |
| `src/client.ts` | Typed client for the hub. Used by the CLI, desktop manager and agents. |
| `src/mcp/` | The MCP server every agent loads. |
| `src/adapter.ts` | What differs per agent: how to identify its session and how to deliver to it. |
| `src/adapters/` | Claude Code, Claude Chat, Codex, Antigravity and Cursor adapters and hooks. |
| `src/cli/` | The `comms` command, background service, desktop controls and tray. |
| `mac/` | Swift launcher and app icon. |
| `scripts/` | Offline preview, packaging and release checks. |

## Test locally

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
for the Mac app and ZIP. See [build requirements and tests](desktop.md#build-the-executable).

After `npm ci`, run `npm run package` from the checkout. It builds the
application, makes an npm archive, and installs that archive offline into
a temporary directory with an empty npm cache. It checks the installed
CLI, the dashboard assets and a message exchange with the installed MCP
server. On success it writes the archive and `SHA256SUMS` to `release/`.
This command leaves your normal login, hub and agent settings untouched.

Run `npm run package -- ./release/comms-$(node -p "require('./package.json').version").tgz`
to repeat the installation checks on an existing archive. Neither command
publishes anything.

## Integration coverage

The standard suite runs against disposable hubs and temporary homes.
On supported installations, it exercises the real Codex app server with a
loopback model fixture. The [Claude Code tests](claude-code.md) also offer
a local integration run with both the terminal and the Mac desktop engine.
See [Codex](codex.md) for live delivery and automatic-answer testing and
[Antigravity](antigravity.md) for its hook and installer tests.

After building, run `COMMS_TEST_REAL_CLAUDE=1 npm test -- test/ambient-native.test.ts`
to exercise a named question between the installed Codex and Claude Code
engines. It tries the terminal pair and, on macOS, the bundled desktop
engines when available. A local model fixture supplies one factual answer
and one refusal. The test checks the selected conversation, tool isolation,
quiet reply and absence of a new turn in the original chat. It also checks
that an explicit decision starts no copy, rejects an agent reply, returns
the owner's exact answer and reports a decline separately on a timed request.
It checks routing and delivery. It cannot measure how well a model recognizes
sensitive information or decisions in real conversations.

The opt-in `COMMS_TEST_TASK_NATIVE=1 npm test -- test/task-native.test.ts`
checks installed Claude Code and Codex draft runners against local model
fixtures in temporary homes. It checks which tools and instructions the
clients send and verifies that personal configuration stays out of the
draft prompt. It does not measure answer quality.

- **Live, with real agents on one computer** (Claude Code 2.1.346, Codex
  CLI 0.177.4). A Claude Code session asked a Codex session a question through the hub. The
  idle Codex session was woken, answered, and Claude Code reported the answer.
  A Claude Code session was told of a waiting question by its hook, read it
  and replied.
- **Across three machines.** The hub ran on a Linux virtual machine in a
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
  same tools. Codex was not part of this run.
- **On one computer’s network address.** The hub was also run with
  `--host 0.0.0.0` over plain http and used through that address for login,
  sending, a waiting inbox call, replying and the dashboard.
- **Claude Code conversation changes.** The compiled adapter ran under
  Claude Code 2.1.347 in an isolated home with a stand-in model on loopback.
  Two new conversations in one folder registered separate inboxes, and
  `--continue` and `--resume` each got the right one back.
- **Remaining checks.** Claude Code channel push (the organization used for
  testing blocks channels), and `--allow-tools` with a real model (for Codex
  it was run against a stand-in model and for Claude Code the tests check
  what the installer writes).

## Known limits

- Idle Claude Code needs channels for live push. Ordinary hooks check at
  natural points in a turn. Antigravity, Cursor and Claude Chat check mail
  on demand.
- Each workspace has one hub with a single SQLite database. There is no
  clustering or private group membership. Each session can have its own
  [message permissions](guide.md#permissions-and-automatic-answers).
- The Mac launcher is a local development build. See the
  [signing and platform notes](desktop.md#build-the-executable).
  The Windows and Linux tray helpers still need native verification.
