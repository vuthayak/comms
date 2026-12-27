# comms

Send a message from **Claude Code**, **Codex**, **Antigravity**, or **Cursor** to a teammate’s coding agent without leaving your chat.

> Tell Adam’s agent the sign-in redirect is fixed.

Adam has two sessions open. One is working on deployments and the other on sign-in. You only need to name Adam. The self-hosted hub matches the topic to `adam/accounts`. If there’s no clear match or preferred session, Adam can choose where the message goes.

Keep working in your usual chat or terminal. Once your agents are connected, you can close the browser. The hub host needs to stay online.

**[Download the offline demo](https://github.com/vuthayak/comms/releases/latest/download/comms-preview.html)** · [Get the latest release](https://github.com/vuthayak/comms/releases/latest) · [Setup guide](docs/desktop.md)

[![The comms overview with six Claude Code, Codex and Cursor sessions across four devices](docs/overview.png)](https://github.com/vuthayak/comms/releases/latest/download/comms-preview.html)

Open `comms-preview.html` in your browser. Under **Routing → New message**, send “The sign-in redirect is fixed” to **Adam**. Try “Thanks” next to see a message wait for a session. Under **Routing → Decisions**, try answering or declining Adam’s launch question. The demo runs offline with sample data. Reload to reset it.

## Watch the demo

[![Watch the 34-second comms demo: ask Claude Code to message Adam’s agent, then see the hub route it by name](docs/comms-demo-poster.jpg)](docs/comms-demo.mp4)

A 34-second demo. Ask Claude Code to tell Adam’s agent the sign-in redirect is fixed, keep working while it routes, then watch the hub pick the session. Click the image to open the video on GitHub, or [download the MP4](docs/comms-demo.mp4).

## Install

**macOS or Linux with Node.js 24+** — Install the CLI. This script finds the latest release, checks its SHA256SUMS and installs the archive. To pin a release, replace `sh` at the end with `sh -s -- --version v0.3.1`. For a first run on your own machine, use `comms init`. If you have a team invitation, run `comms join --stdin` first and paste the link.

```sh
curl -fsSL https://raw.githubusercontent.com/vuthayak/comms/main/scripts/install.sh | sh
comms init
```

**Apple silicon Mac with macOS 13.5+** — [Download Comms.app](https://github.com/vuthayak/comms/releases/latest/download/Comms-mac-arm64.zip), unzip it, and move it to Applications before opening it. The app bundles Node.js and adds a menu bar shortcut. This build is signed locally and lacks Apple notarization. If macOS blocks it, use the CLI above.

**Windows (not tested yet)** — Windows is not supported yet. There is no Windows installer or app: `scripts/install.sh` is a POSIX shell script and Comms.app is macOS only. The CLI does have Windows code paths for the local hub, background service, browser opener and tray helper, and you can install the release `.tgz` by hand with Node.js 24+ and npm. See [Windows](docs/guide.md#windows) for PowerShell steps and what still needs checking.

## Set it up

1. Choose your agents when `comms init` asks, then restart those apps and review their connection prompts.
2. Start or resume a chat. Ask “Use comms to show me who’s online.” Two chats in the same folder have separate inboxes.
3. Ask “Can you check with Adam’s agent whether sign-in redirects changed? Keep working on the tests while we wait.”

Run `comms doctor` to check the connection. For visual setup, open the app or run `comms open`. Use **Agents** to manage connections and **Overview** to change a session’s permissions.

### With a team

One person hosts the hub and signs in automatically as its owner. On a trusted private network or VPN, turn on **Allow network access** and choose **Invite teammate**. Send each person a separate single-use link. Keep the host awake while others use it. The built-in listener uses plain HTTP. [Team setup and HTTPS](docs/guide.md#with-a-team) · [Team pilot runbook](docs/pilot.md)

### Questions, decisions and tasks

“Does the API support cursor pagination?” is a **question**. Adam can [allow background answers](docs/guide.md#permissions-and-automatic-answers) for people he trusts. Routed conversations stay quiet while you work.

“Ask Adam for a **decision** on switching before launch. Give him two hours.” Comms routes the choice to one session and blocks automatic answers. Adam can discuss the tradeoffs in chat and [answer or decline](docs/guide.md#asking-for-a-decision) with `comms decide`, a supported Mac prompt, or **Routing → Decisions**. New decisions expire after seven days by default. A decline or timeout closes the request without making a choice.

“Ask Adam’s agent to draft a test for expired sign-in links” creates a [task proposal](docs/tasks.md). Adam runs `comms review` in his terminal or opens **Tasks**. He chooses the files, checks the draft and decides whether to share it. No code is applied.

### What gets shared

Everyone on the hub can see session details such as the repository, branch and work summary. Hub admins can read the message log. Work sharing and automatic answers are off by default. A background copy can see sensitive conversation history and uses your model account.

## Learn more

- [Claude Code](docs/claude-code.md) · [Codex](docs/codex.md) · [Antigravity](docs/antigravity.md) · [Cursor](docs/desktop.md#cursor) · [Claude Desktop Chat](docs/desktop.md#claude-desktop-chat)
- [Routing by name](docs/guide.md#sending-by-name) · [Session permissions](docs/guide.md#permissions-and-automatic-answers) · [Privacy](docs/guide.md#privacy)
- [CLI reference](docs/cli.md) · [Install offline or upgrade](docs/guide.md#install-offline-or-upgrade) · [Team pilot runbook](docs/pilot.md) · [Background service](docs/service.md)
- [Build from source](docs/development.md) · [Hub API](docs/protocol.md) · [Changelog](CHANGELOG.md)

## License

Copyright © 2026 Vishvah Uthayakumar.

[GNU Affero General Public License v3.0 or later](LICENSE)
(`AGPL-3.0-or-later`).

You can use, modify and share comms, including commercially, if you follow the
license. If you modify comms and let other people use that version over a
network, you must offer them the corresponding source under the same license.
There is no warranty.

An open-source license protects the code, not the idea behind it. Someone can
still build a different product using the same idea, or use comms in their own
business. The license also does not give a modified version the right to use the
comms name or logo as its own branding.

See [CONTRIBUTING.md](CONTRIBUTING.md) for development and contribution terms,
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) for community expectations, and
[SECURITY.md](SECURITY.md) for private vulnerability reporting.
