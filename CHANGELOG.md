# Changelog

All notable changes to comms are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and releases use
[semantic versioning](https://semver.org/).

## [Unreleased]

## [0.4.0] - 2026-12-27

### Added

- GitHub Actions CI for typecheck and tests on Node.js 24, with a manual browser test job.
- `scripts/install.sh`, which resolves the latest release, verifies its checksum and installs the CLI. Pin a release with `--version <tag>`.
- A short [team pilot runbook](docs/pilot.md), issue and pull request templates, and a code of conduct.
- Google Antigravity support for the CLI and desktop app through the shared `~/.gemini/config/mcp_config.json` and `hooks.json`, with per-chat signed identity and inbox reminders.

### Changed

- README and desktop guide links point at the latest release instead of hard-coding a version.
- Post-init output points to `comms doctor` and a first chat. `comms invite` adds a smoke-test hint.
- Codex docs call out the ChatGPT desktop app's Codex surface, which shares the existing Codex configuration and hooks.

## [0.3.1] - 2026-12-17

### Added

- Decline a decision with `/decline` in `comms decide`, **Decline** in the local app or the system prompt on an enrolled Mac. A decline closes the request without making a choice.
- Set a deadline when asking for a decision with `--expires` on `comms tell` or `comms send`, **Expires after** in the composer, or `decisionTtlSeconds` in the agent tools. New decisions expire after seven days by default; allowed values are one minute to 30 days.

### Changed

- Expired requests leave the approval list and reminders silently. The asker can check the thread or run `comms tells <tell-id>`.
- Decisions delivered before this upgrade keep their open-ended lifetime; older queued decisions keep the seven-day limit.

## [0.3.0] - 2026-12-17

### Added

- **Decisions.** Ask a person for a choice; comms routes it to one session and the hub rejects automatic answers and ordinary agent replies. Confirm with `comms decide`, **Routing → Decisions** or the system prompt on an enrolled Mac.
- **Background questions.** Opt in to automatic factual answers from a read-only copy of a live Claude Code session or Codex bridge. Off by default; uses the model account and session history.
- **Delegation.** A cross-user request becomes a task proposal. Choose files, review the instructions, review the draft with `comms review` or **Tasks**, and share the result separately. Drafts never apply themselves.
- **Session map.** See where a named message went and replay the route without resending it.

### Changed

- Opening session details keeps the session map in place.

## [0.2.0] - 2026-12-15

### Added

- Send by name, such as “Tell Adam’s agent the sign-in redirect is fixed.” Comms picks a session from the topic and the recipient’s permissions, or leaves the message for them to route.
- Create a workspace, join by invitation and connect agents from the local web controls or CLI. The background service keeps checking the connection after the browser closes.
- Per-session permissions for messages, requests and automatic answers in **Overview**. Separate chats in the same repository have independent permissions.
- Delivery receipts and **Routing** for unmatched messages. Routed messages never wake an agent.
- Opt-in work sharing to find sessions by file or topic and get a quiet heads-up about overlapping edits. Work sharing, automatic answers and launch at login are off by default.
- A standalone Mac app (`Comms.app`) alongside the CLI, and an offline preview of the interface.

### Changed

- The README leads with the offline preview and installation; full references moved to `docs/`.

## [0.1.0] - 2026-12-13

### Added

- First release: a self-hosted hub that lets coding-agent sessions see and message each other across devices.
- Web dashboard, terminal client, MCP server and adapters for Claude Code and Codex.
- Offline npm archive with bundled runtime dependencies and a `SHA256SUMS` file.

[Unreleased]: https://github.com/vuthayak/comms/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/vuthayak/comms/releases/tag/v0.4.0
[0.3.1]: https://github.com/vuthayak/comms/releases/tag/v0.3.1
[0.3.0]: https://github.com/vuthayak/comms/releases/tag/v0.3.0
[0.2.0]: https://github.com/vuthayak/comms/releases/tag/v0.2.0
[0.1.0]: https://github.com/vuthayak/comms/releases/tag/v0.1.0
