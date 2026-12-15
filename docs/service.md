# The background service

`comms service` keeps comms running on your computer while no window is open. It hosts the local manager on `127.0.0.1` and checks your active workspace's connection. It can also start when you log in.

It never starts a hub you host, and it never shares a hub on your network. Both stay choices you make yourself.

## Commands

| Command | What it does |
|---|---|
| `comms service start` | Starts the service unless it is already running. |
| `comms service stop` | Stops it. Hubs you host keep running. |
| `comms service status` | Shows whether it runs, and the state of the active workspace. |
| `comms service open` | Starts it if needed, and opens the manager in your browser. |
| `comms service open --no-open --json` | The same, but prints `{"url": ...}` for a window that embeds the manager. |
| `comms service open --routing` | Opens the manager on the page for who gets what you're told. Works with `--no-open` and `--json` too. |
| `comms service login on` / `off` | Starts the service when you log in, or stops doing so. |

Every command takes `--json`. `comms desktop` still runs the manager in the foreground, as before.

## Status

`comms service status --json` prints:

| Field | Meaning |
|---|---|
| `running` | The service is running. |
| `online` | The active workspace's hub answered with your login. |
| `workspace` | The active workspace, or `null`. |
| `pending` | Things told to you that are waiting for you to choose a session. |
| `login` | The service starts when you log in. |
| `state` | One of `stopped`, `starting`, `online`, `offline`, `signed-out`, `no-workspace`, `hub-stopped`. |
| `pid`, `since` | The service's process, and when it started. |
| `checkedAt`, `retryAt` | The last check, and the next one while the hub can't be reached. |
| `user`, `url` | Your name on the hub and its address. Never a token. |
| `error` | A short reason when something is wrong. |

The service checks the active login every 15 seconds. When the hub can't be reached, it retries after 2 seconds, then waits longer each time, up to a minute.

`signed-out` means the hub no longer accepts this login. `hub-stopped` means you stopped this workspace's hub on this computer. The service leaves it stopped and doesn't send your login to that address.

Switching workspaces, or changing your login, takes effect within 2 seconds.

## Links to the manager

The manager's key stays inside the service. Each `open` gives a new link that works once, within 30 seconds. Opening it hands the key to that browser tab and nowhere else.

Other accounts on your computer can read every program's command line. So the browser is never handed the link itself. Comms writes a small page that forwards to it, in a folder only you can open, and opens that page with the system's own opener, found by its full path rather than through `PATH`. Pages older than two minutes are deleted.

## Starting at login

`comms service login on` writes one file and registers nothing else with your system:

| System | File |
|---|---|
| macOS | `~/Library/LaunchAgents/comms.service.plist` |
| Linux | `$XDG_CONFIG_HOME/autostart/comms.service.desktop` (default `~/.config/autostart`) |
| Windows | `comms.service.cmd` in your Startup folder |

The file runs `comms service start`. In the macOS app it opens the app with `--background` instead, so the menu bar icon appears too. It holds no credentials. It keeps only these settings, when they are set:

- `COMMS_HOME` and `COMMS_CONFIG`, which decide which comms this is
- `COMMS_SHARE_WORK` and `COMMS_AUTO_ANSWER`, which can only restrict what comms does
- `COMMS_CLAUDE_BIN`, `CODEX_HOME` and `CLAUDE_CONFIG_DIR`, which say where your agents are
- on macOS, your `PATH`, so your agents can still be found

With a `COMMS_HOME` other than `~/.comms`, the name gains a short hash of that path, so each comms has its own entry.

Comms changes or removes only a file it wrote itself. If another program already uses that path, comms tells you and leaves the file alone. It refuses a path that cmd.exe can't quote safely, one containing `"`, `%`, `!` or `^`.

## How it works

- One service runs per `COMMS_HOME`. Its files live in `<COMMS_HOME>/service`, a folder only you can open.
- Commands reach it through a Unix socket in that folder, or a named pipe on Windows. If the folder's path is too long for a socket, the socket goes in `comms-<uid>` inside `/run/user/<uid>` on Linux, or inside `/tmp`. Comms creates that folder for you alone and checks it on every use.
- On Windows, `COMMS_HOME` must be inside your user folder, which only you can open by default.
- Each start writes a new random key to `service.key`, readable by you only. Both sides prove they know it on every request without sending it. Another account that opens the pipe, or takes its name first, learns nothing and can't answer convincingly.
- Starts take turns, so two at once still give you one service. A start that finds a socket left by a crash replaces it. If one service ever finds its socket replaced, it exits within 2 seconds and leaves the new one alone.
- `status` answers within about 2 seconds, even when the hub is slow. It reports what is known so far.
- The service runs with a reduced environment. It never inherits `COMMS_URL`, `COMMS_TOKEN`, admin tokens or `NODE_OPTIONS` from the shell that started it. Like the manager, it always uses your saved login.
