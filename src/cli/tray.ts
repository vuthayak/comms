/** Native helpers deal only in display strings and three fixed menu actions.
 * No shell, configuration files, tokens, URLs or peer messages cross this pipe. */
import { spawn } from 'node:child_process';
import { win32 } from 'node:path';
import { createInterface } from 'node:readline';
import { openInBrowser } from './desktop.ts';
import type { ServiceStatus } from './service.ts';

export interface TrayHost {
  status(): ServiceStatus;
  open(): string;
  stop(): void;
  onChange(listener: () => void): () => void;
}

const states = {
  online: 'Connected', offline: 'Reconnecting', starting: 'Connecting', stopped: 'Stopped',
  'hub-stopped': 'Hub stopped', 'no-workspace': 'Set up comms', 'signed-out': 'Sign in again',
};

export function trayLine({ workspace, state, pending }: ServiceStatus): string {
  const name = workspace?.replace(/[^a-z0-9-]/gi, '').slice(0, 32);
  const title = (name ? name + ' - ' : 'comms - ') + states[state];
  return title + '\t' + pending + '\n';
}

// Windows PowerShell ships with Windows. Read stdin asynchronously to avoid
// blocking the WinForms event loop. EOF also removes the icon on a service crash.
const windows = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$icon = New-Object System.Windows.Forms.NotifyIcon
$icon.Icon = [System.Drawing.SystemIcons]::Application
$icon.Text = 'comms'
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$label = $menu.Items.Add('comms')
$label.Enabled = $false
$open = $menu.Items.Add('Open comms')
$open.add_Click({ [Console]::WriteLine('open') })
$icon.add_DoubleClick({ [Console]::WriteLine('open') })
$routing = $menu.Items.Add('Review routing')
$routing.add_Click({ [Console]::WriteLine('routing') })
$quit = $menu.Items.Add('Stop service')
$quit.add_Click({ [Console]::WriteLine('stop') })
$icon.ContextMenuStrip = $menu
$icon.Visible = $true
$inputStream = [IO.StreamReader]::new([Console]::OpenStandardInput())
$script:next = $inputStream.ReadLineAsync()
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 300
$timer.add_Tick({
    if (!$script:next.IsCompleted) { return }
    if ($script:next.IsFaulted -or $null -eq $script:next.Result) {
        [System.Windows.Forms.Application]::Exit()
        return
    }
    $fields = $script:next.Result.Split([char]9)
    $label.Text = $fields[0]
    $icon.Text = $fields[0]
    $routing.Text = 'Review routing (' + $fields[1] + ')'
    $script:next = $inputStream.ReadLineAsync()
})
try {
    $timer.Start()
    [System.Windows.Forms.Application]::Run()
} finally {
    $timer.Dispose()
    $icon.Visible = $false
    $icon.Dispose()
    $menu.Dispose()
}
`;

// GTK can use the desktop's AppIndicator implementation or the classic X11
// status area. A headless or minimal installation needs neither to run comms.
const linux = String.raw`
import gi, os, sys
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk, GLib
try:
    gi.require_version("AyatanaAppIndicator3", "0.1")
    from gi.repository import AyatanaAppIndicator3 as Indicator
except (ValueError, ImportError):
    try:
        gi.require_version("AppIndicator3", "0.1")
        from gi.repository import AppIndicator3 as Indicator
    except (ValueError, ImportError):
        Indicator = None
menu = Gtk.Menu()
def row(text, action=None):
    button = Gtk.MenuItem.new_with_label(text)
    if action:
        button.connect("activate", lambda *_: print(action, flush=True))
    else:
        button.set_sensitive(False)
    menu.append(button)
    return button
title = row("comms")
row("Open comms", "open")
routing = row("Review routing", "routing")
row("Stop service", "stop")
menu.show_all()
if Indicator:
    tray = Indicator.Indicator.new("comms", "mail-message-new", Indicator.IndicatorCategory.COMMUNICATIONS)
    tray.set_status(Indicator.IndicatorStatus.ACTIVE)
    tray.set_menu(menu)
else:
    tray = Gtk.StatusIcon.new_from_icon_name("mail-message-new")
    tray.connect("activate", lambda *_: print("open", flush=True))
    tray.connect("popup-menu", lambda icon, key, time: menu.popup(None, None, Gtk.StatusIcon.position_menu, icon, key, time))
    tray.set_visible(True)
buffer = b""
def receive(fd, condition):
    global buffer
    chunk = os.read(fd, 4096)
    if not chunk:
        Gtk.main_quit()
        return False
    buffer += chunk
    while b"\n" in buffer:
        line, buffer = buffer.split(b"\n", 1)
        label, count = line.decode("ascii").split("\t")
        title.set_label(label)
        routing.set_label("Review routing (" + count + ")")
        if not Indicator:
            tray.set_tooltip_text(label)
    return True
GLib.io_add_watch(sys.stdin.fileno(), GLib.IO_IN | GLib.IO_HUP, receive)
Gtk.main()
`;

export function trayProgram(platform: NodeJS.Platform, env: NodeJS.ProcessEnv) {
  if (platform === 'win32' && env.SystemRoot && win32.isAbsolute(env.SystemRoot)) {
    return { command: win32.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      args: ['-NoProfile', '-NonInteractive', '-STA', '-Command', windows] };
  }
  if (platform === 'linux' && (env.DISPLAY || env.WAYLAND_DISPLAY)) {
    return { command: '/usr/bin/python3', args: ['-I', '-c', linux] };
  }
  // The Mac app owns its menu bar item separately.
  return null;
}

export function trayAction(host: TrayHost, action: string, open = openInBrowser) {
  if (action === 'stop') return host.stop();
  if (action !== 'open' && action !== 'routing') return;
  const failed = () => console.error('Run comms open to reopen the dashboard.');
  try {
    open(host.open() + (action === 'routing' ? '&page=routing' : ''), failed);
  } catch {
    // A burst of unclaimed launch links can temporarily exhaust the limit.
    failed();
  }
}

export function startTray(host: TrayHost): () => void {
  const program = trayProgram(process.platform, process.env);
  if (!program) return () => {};
  const child = spawn(program.command, program.args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const lines = createInterface({ input: child.stdout });
  let stopped = false;
  const send = () => {
    if (!stopped && child.stdin.writable) child.stdin.write(trayLine(host.status()));
  };
  const unsubscribe = host.onChange(send);
  const close = () => {
    if (stopped) return;
    stopped = true;
    unsubscribe();
    lines.close();
    child.stdin.end();
    if (child.pid && child.exitCode === null) {
      const timer = setTimeout(() => child.kill(), 1500);
      timer.unref();
      child.once('exit', () => clearTimeout(timer));
    }
  };
  child.once('error', close);
  child.once('exit', close);
  child.stdin.on('error', close);
  lines.on('line', action => {
    if (!stopped) trayAction(host, action);
  });
  send();
  return close;
}
