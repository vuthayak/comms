import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Never resolve a command relative to the workspace an agent happens to open. */
export function onPath(name: string, path = process.env.PATH ?? ''): string | undefined {
  return path.split(delimiter).filter(isAbsolute)
    .map(dir => join(dir, process.platform === 'win32' ? name + '.exe' : name)).find(executable);
}

export function macApplications(): string[] {
  return process.platform === 'darwin' ? ['/Applications', join(homedir(), 'Applications')] : [];
}

/** Antigravity CLI or desktop app is installed on this computer. */
export function antigravityInstalled(
  roots = macApplications(),
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (onPath('agy', env.PATH ?? '') || onPath('antigravity-app', env.PATH ?? '')) return true;
  const home = env.HOME || homedir();
  if (process.platform === 'darwin') {
    return roots.some((root) => ['Antigravity.app', 'Google Antigravity.app', 'Antigravity IDE.app']
      .some((app) => existsSync(join(root, app, 'Contents', 'Info.plist'))));
  }
  if (process.platform === 'win32') {
    // Tests and sandboxed homes set HOME. Do not read the real user's app folder then.
    const sandboxed = !!env.HOME && resolve(env.HOME) !== resolve(homedir());
    const local = !sandboxed && env.LOCALAPPDATA && isAbsolute(env.LOCALAPPDATA)
      ? env.LOCALAPPDATA : join(home, 'AppData', 'Local');
    return [
      join('Programs', 'Antigravity', 'Antigravity.exe'),
      join('Programs', 'Google Antigravity', 'Antigravity.exe'),
      join('Programs', 'antigravity', 'Antigravity.exe'),
      join('Antigravity', 'Antigravity.exe'),
      join('agy', 'bin', 'agy.exe'),
    ].some((path) => existsSync(join(local, path)));
  }
  return existsSync(join(home, '.local', 'share', 'applications', 'antigravity-app.desktop')) ||
    existsSync('/usr/share/applications/antigravity-app.desktop');
}

/** The desktop fallback can live under ~/Applications. Check the binary
 * itself instead of launching a shell wrapper from that writable directory. */
function signedByOpenAI(path: string): boolean {
  const requirement = 'anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2"';
  return spawnSync('/usr/bin/codesign', ['--verify', '--strict', '-R=' + requirement, path], {
    timeout: 10_000, stdio: 'ignore',
  }).status === 0;
}

export function bundledCodex(roots = macApplications(), verify = signedByOpenAI): string | undefined {
  for (const root of roots) {
    for (const app of ['ChatGPT.app', 'Codex.app']) {
      const resources = join(root, app, 'Contents', 'Resources');
      const found = [
        join(resources, 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS', 'codex'),
        join(resources, 'codex'),
      ].find(path => executable(path) && verify(path));
      if (found) return found;
    }
  }
}

export function codexExecutable(): string {
  const path = onPath('codex') ?? bundledCodex();
  if (!path) throw new Error('Could not find Codex. Install the Codex CLI on PATH or the macOS desktop app in Applications.');
  return path;
}
