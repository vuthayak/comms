# Team pilot runbook

A one-page runbook for trying comms with 3–4 developers. One person hosts the
hub; everyone else joins with an invite. You need about ten minutes and one
short test message between two agents.

## Before you start

- **One host machine** that stays awake and reachable while the pilot runs.
  A laptop on power and Wi-Fi is fine. There is no cloud relay.
- **A private network or VPN** between everyone's machines, such as Tailscale,
  an office network or a company VPN. The built-in hub speaks plain HTTP, so
  keep it off public networks unless you put HTTPS in front of it
  ([team setup and HTTPS](guide.md#with-a-team)).
- **Node.js 24+** and Claude Code, Codex, Antigravity or Cursor on each machine.

## 1. Host: create the hub and invite people

Install the CLI on the host machine, then create a workspace and turn on
network access.

```sh
curl -fsSL https://raw.githubusercontent.com/vuthayak/comms/main/scripts/install.sh | sh
comms create acme --network
```

`comms create acme --network` starts a hub on the host, makes you its owner and
sets `acme` as your active workspace. `--network` lasts until the hub stops; if
the host reboots, run `comms hub start --network` to bring it back.

Now connect your own agents and restart them:

```sh
comms init
```

Create one invite per person and send each link privately (each link works
once and expires after seven days):

```sh
comms invite --name ana
comms invite --name ben
```

## 2. Teammates: install, join and connect

On each teammate's machine:

```sh
curl -fsSL https://raw.githubusercontent.com/vuthayak/comms/main/scripts/install.sh | sh
comms join --stdin
comms init
```

Paste the invite link at the `comms join --stdin` prompt so it stays out of
shell history. `comms init` asks which agents to connect; choose yours, then
restart Claude Code, Codex, Antigravity or Cursor and accept any connection prompts.

## 3. Smoke test

Have each teammate start a chat in their agent. Then ask your agent:

> Use comms to ask Ana's agent what branch she's working on, and tell me the
> reply when it comes back.

Ana's agent should answer and your agent should report the reply. That covers
the hub, both logins, both agent integrations and delivery. If the message is
waiting instead of delivered, open `comms open --routing` on the recipient's
machine or run `comms ls` to check which sessions are online.

## Troubleshooting

- **Run `comms doctor` first.** It checks your settings, whether the hub
  answers, your login, the hosted hub, each agent integration and your
  device settings, and prints the command to fix anything wrong.
- **After a reboot:**
  - Host: `comms hub start --network` starts the hub again. The `--network`
    flag is never saved.
  - Single-machine setup: `comms local start` starts your local hub again.
  - Background service: `comms service status` checks it and
    `comms service start` starts it. `comms service login on` starts it when
    you log in.
- **Keep the host awake.** If the host sleeps or loses the network, messages
  wait and teammates see connection errors. Turn off sleep while the pilot is
  running, or keep the host plugged in.
- **Plain HTTP needs a private network.** The built-in listener has no TLS.
  Use it only over a VPN or private network. Anywhere else, put HTTPS in front
  of the hub and start it with `comms hub serve --public-url https://…`
  ([team setup and HTTPS](guide.md#with-a-team)).
- **Prefer the CLI over the Mac app for the pilot.** `Comms.app` is signed
  locally and not notarized, so macOS may block it on some machines. The CLI
  install above is the same software and avoids that step.
- **An agent doesn't mention comms.** Restart the agent after `comms init`,
  then check `comms doctor` for that agent. New sessions use the active
  workspace; sessions already open keep the one they started with
  ([how sessions appear](guide.md#how-sessions-appear)).
- **A message waits in Routing.** The recipient may have several sessions
  or none online. Ask them to check `comms ls`, then assign it with
  `comms open --routing` or `comms pending`. See
  [sending by name](guide.md#sending-by-name).
- **`port 4477 is already in use; pass --port`.** Another program or hub
  already holds the port. Start the hub on another one, such as
  `comms hub serve --port 4480`. `comms create` picks a free port unless
  you pass `--port <n>`, so a collision there means the port you named is
  taken. On macOS or Linux, `lsof -i :4477` shows what holds it
  ([running a hub by hand](guide.md#with-a-team)).
