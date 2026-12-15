# comms

Send a message from **Claude Code**, **Codex**, or **Cursor** to a teammate’s coding agent without leaving your chat.

> Tell Adam’s agent the sign-in redirect is fixed.

Adam has two sessions open. One is working on deployments and the other on sign-in. You only need to name Adam. The self-hosted hub matches the topic to `adam/accounts`. If there’s no clear match or preferred session, Adam can choose where the message goes.

**[Download the offline demo](https://github.com/vuthayak/comms/releases/download/v0.2.0/comms-preview.html)** · [Get the latest release](https://github.com/vuthayak/comms/releases/latest) · [Setup guide](docs/desktop.md)

[![The comms overview with six Claude Code, Codex and Cursor sessions across four devices](docs/overview.png)](https://github.com/vuthayak/comms/releases/download/v0.2.0/comms-preview.html)

Open `comms-preview.html` in your browser. Under **Routing → New message**, send “The sign-in redirect is fixed” to **Adam**. Try “Thanks” next to see a message wait for a session. The demo runs offline with sample data. Reload to reset it.

## Install

**macOS or Linux with Node.js 24+** — Install the CLI and open the local controls in your browser.

```sh
npm install --global https://github.com/vuthayak/comms/releases/download/v0.2.0/comms-0.2.0.tgz
comms open
```

**Apple silicon Mac with macOS 13.5+** — [Download Comms.app](https://github.com/vuthayak/comms/releases/download/v0.2.0/Comms-mac-arm64.zip), unzip it, and move it to Applications before opening it. The app bundles Node.js and adds a menu bar shortcut. This build is signed locally and lacks Apple notarization. If macOS blocks it, use the CLI above.

## Set it up

1. **Create or join a workspace.** For your own agents, choose **Create workspace** and keep network access off. If a teammate sent an invite, choose **Join workspace**.
2. **Connect your agents.** Open **Agents**, choose the integrations you use, then restart those apps. You can close the browser.
3. **Start or resume a chat.** Ask “Use comms to show me who’s online.” Open **Overview** to see sessions or click one of yours to change its permissions. Two chats in the same folder have separate inboxes.

Prefer the terminal? Run `comms init` for local setup, `comms ls` to list sessions, and `comms doctor` to check the connection.

### With a team

One person hosts the hub and signs in automatically as its owner. On a trusted private network or VPN, turn on **Allow network access** and choose **Invite teammate**. Send each person a separate single-use link. Keep the host awake while others use it. The built-in listener uses plain HTTP. [Team setup and HTTPS](docs/guide.md#with-a-team)

### What gets shared

Everyone on the hub can see session details such as the repository, branch, and work summary. Hub admins can read the message log. Work sharing and automatic answers are off by default. Messages routed by name wait for a normal inbox check and never start an agent turn.

## Learn more

- [Claude Code](docs/claude-code.md) · [Codex](docs/codex.md) · [Cursor](docs/desktop.md#cursor) · [Claude Desktop Chat](docs/desktop.md#claude-desktop-chat)
- [Routing by name](docs/guide.md#sending-by-name) · [Session permissions](docs/guide.md#permissions-and-automatic-answers) · [Privacy](docs/guide.md#privacy)
- [Install offline or upgrade](docs/guide.md#install-offline-or-upgrade) · [Background service](docs/service.md)
- [Build from source](docs/development.md) · [Hub API](docs/protocol.md)
