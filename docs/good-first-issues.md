# Good-first issues

This page reflects the issues that are currently filed in the repository. The original five drafts have all been filed. Use the links below for the current status and acceptance details.

## Original five drafts

| Draft | Status | Issue |
| --- | --- | --- |
| 1 | Open | [Fix the `comms create` usage message to list `--port` and `--display`](https://github.com/vuthayak/comms/issues/1) |
| 2 | Closed | [Add a test for `comms doctor` when no workspace is configured](https://github.com/vuthayak/comms/issues/2) |
| 3 | Closed | [Add a CLI command reference page](https://github.com/vuthayak/comms/issues/3) |
| 4 | Closed | [Document how to run the CLI on Windows](https://github.com/vuthayak/comms/issues/4) |
| 5 | Closed | [Add troubleshooting entries from the first pilot](https://github.com/vuthayak/comms/issues/5) |

The main help now shows the complete create syntax

```text
comms create <name> [--user <handle>] [--display <full name>] [--port <n>]
             [--network] [--share-work]
```

Issue [#1](https://github.com/vuthayak/comms/issues/1) remains open because the invalid-argument usage message in `src/cli/workspace.ts` still needs to include the two additional flags.

## Current open board

- [#1](https://github.com/vuthayak/comms/issues/1) Fix the `comms create` usage message to list `--port` and `--display`
- [#10](https://github.com/vuthayak/comms/issues/10) Refresh this document to match the current board
- [#11](https://github.com/vuthayak/comms/issues/11) Add Antigravity to the GitHub issue templates. [PR #22](https://github.com/vuthayak/comms/pull/22) is already open for this issue.
- [#12](https://github.com/vuthayak/comms/issues/12) Add a PowerShell installer for Windows
- [#13](https://github.com/vuthayak/comms/issues/13) Add Windows CI for typecheck and tests
- [#14](https://github.com/vuthayak/comms/issues/14) Make Claude Code and Codex hooks work on Windows
- [#15](https://github.com/vuthayak/comms/issues/15) Add first-class Grok Build support
- [#16](https://github.com/vuthayak/comms/issues/16) Add first-class Mistral Vibe support
- [#17](https://github.com/vuthayak/comms/issues/17) Add first-class DeepSeek Harness support
- [#18](https://github.com/vuthayak/comms/issues/18) Add first-class Pi coding agent support
- [#19](https://github.com/vuthayak/comms/issues/19) Support Windows as a first-class platform
- [#20](https://github.com/vuthayak/comms/issues/20) Add first-class support for more coding agents
- [#21](https://github.com/vuthayak/comms/issues/21) Add first-class OpenCode support

Check the issue conversation and existing pull requests before starting work. This list is a board snapshot and can change as issues move or new pull requests appear.
