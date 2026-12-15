import { describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli/main.ts';
import { trayLine, trayProgram, trayAction, type TrayHost } from '../src/cli/tray.ts';
import { checkInstallPath } from '../src/runtime.ts';

const status = {
  running: true, online: true, login: false, pending: 1, workspace: 'lab', state: 'online' as const, pid: 42,
  checkedAt: null, retryAt: null, since: null, user: 'cloud', url: 'https://private.example', error: 'private details',
};

function host(): TrayHost {
  return { status: () => status, open: vi.fn(() => 'private'), stop: vi.fn(), onChange: () => () => {} };
}

describe('native service controls', () => {
  it('does not launch a helper for macOS, headless Linux or a relative system folder', () => {
    const env = { PATH: '/project', DISPLAY: ':0' };
    expect(trayProgram('darwin', env)).toBeNull();
    expect(trayProgram('linux', {})).toBeNull();
    expect(trayProgram('linux', env)?.command).toBe('/usr/bin/python3');
    expect(trayProgram('linux', { WAYLAND_DISPLAY: 'wayland-0' })?.args[0]).toBe('-I');
    expect(trayProgram('win32', { SystemRoot: '.' })).toBeNull();
    const win = trayProgram('win32', { SystemRoot: 'C:\\Windows' });
    expect(win?.command).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(win?.args).toContain('-NoProfile');
  });

  it('sends only a one-line status label and count across the helper pipe', () => {
    expect(trayLine(status)).toBe('lab - Connected\t1\n');
    expect(trayLine({ ...status, workspace: 'lab\t\n', state: 'offline' })).toBe('lab - Reconnecting\t1\n');
  });

  it('ignores unknown actions and never accepts a URL from a helper', () => {
    const service = host();
    const open = vi.fn();
    trayAction(service, 'open https://example.org', open);
    expect(service.open).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    trayAction(service, 'routing', open);
    trayAction(service, 'open', open);
    expect(open.mock.calls.map(([link]) => link)).toEqual(['private&page=routing', 'private']);
    trayAction(service, 'stop', open);
    expect(service.stop).toHaveBeenCalledOnce();
  });

  it('survives a burst of unclaimed links', () => {
    const service = host();
    service.open = () => { throw new Error('private'); };
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      trayAction(service, 'open');
      expect(log).toHaveBeenCalledOnce();
      expect(log.mock.calls.flat().join(' ')).not.toContain('private');
      expect(service.stop).not.toHaveBeenCalled();
    } finally { log.mockRestore(); }
  });

  it('avoids persisting a translocated path in agent configs', () => {
    expect(() => checkInstallPath('/var/folders/x/AppTranslocation/123/d/Comms.app/Contents/Resources/comms')).toThrow('Applications');
    expect(() => checkInstallPath('/Applications/Comms.app/Contents/Resources/comms')).not.toThrow();
  });

  it('keeps npm help and an interactive npm invocation free of service side effects', async () => {
    for (const argv of [[], ['open', '--help'], ['service', '-h']]) {
      const out = vi.fn();
      expect(await runCli(argv, { interactive: true, out, err: vi.fn(), stdin: async () => '' })).toBe(0);
      expect(out).toHaveBeenCalledWith(expect.stringContaining('comms service start'));
    }
  });
});
