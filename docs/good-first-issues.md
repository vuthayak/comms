# Good-first issues (drafts)

Short issue drafts for the owner to file later. None have been created on
GitHub. Each assumes the labels `bug`, `enhancement`, `documentation` and
`good first issue` exist.

---

## 1. Fix `comms create` usage message to list `--port` and `--display`

**Labels:** `bug`, `good first issue`

`comms create` accepts `--display` and `--port`, and `comms --help` shows them,
but the usage error printed for bad arguments only lists `--user`,
`--network` and `--share-work`:

```sh
$ comms create
Usage: comms create <name> [--user <handle>] [--network] [--share-work]
```

Update the message in `src/cli/workspace.ts` (and any test that matches it) to
include `--display <full name>` and `--port <n>`.

---

## 2. Add a test for `comms doctor` when no workspace is configured

**Labels:** `enhancement`, `good first issue`

`comms doctor --json` reports a failing `workspace` check with the fix text
`comms init, comms create <name> or comms join <invite>` when there is no saved
login. There is no test covering that case.

Add a test in `test/init.test.ts` (with an empty temporary `COMMS_HOME`) that
runs `comms doctor --json` and checks `ok` is `false` and the `workspace` check
has `status: 'fail'` and that fix text. No production code changes should be
needed.

---

## 3. Add a CLI command reference page

**Labels:** `documentation`, `good first issue`

The only full command list is the usage text printed by `comms --help` in
`src/cli/main.ts`. The README links to guides, but there is no page under
`docs/` that lists the commands in one place.

Add `docs/cli.md` with the commands grouped by task (setup, workspaces,
messaging, decisions, tasks, agents, hub admin), copying wording from the
existing help text and guides. Link it from the README **Learn more** list and
from `docs/guide.md`. Keep it short; no need to document every flag twice.

---

## 4. Document how to run the CLI on Windows

**Labels:** `documentation`, `good first issue`

The README install section covers macOS and Linux only, while the code has
Windows paths for the background service and local hub (named pipes, Startup
folder). Today a Windows user has to guess whether the CLI is supported or
which steps differ.

Add a short Windows note to the README **Install** section and `docs/guide.md`:
what is known to work (Node.js 24+, installing the `.tgz` with npm), what is
not verified (the POSIX `scripts/install.sh`, the Mac app), and how to run
`comms init` and `comms doctor` in PowerShell. If Windows is not supported
yet, say so plainly instead. Owner should confirm the current status first.

---

## 5. Add troubleshooting entries from the first pilot

**Labels:** `documentation`, `good first issue`

After the first 3–4 developer pilot, collect the questions that came up and
turn them into a short FAQ in `docs/pilot.md`.

Candidates already worth adding:

- `port 4477 is already in use; pass --port` when running `comms hub serve` or
  `comms create`: show `--port <n>` and how to find what holds the port
  (`lsof -i :4477` on macOS/Linux).
- An agent does not mention comms after `comms init`: restart the agent and
  check `comms doctor` for that agent's integration.
- A message waits in **Routing** instead of arriving: confirm the recipient
  has an online session with `comms ls` and ask them to assign it with
  `comms open --routing` or `comms pending`.

Keep each entry to a couple of sentences and link to the relevant guide
section rather than repeating it.
