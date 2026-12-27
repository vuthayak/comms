/** The same entry points work from a checkout, an npm installation and a standalone executable. */
import { readFileSync, realpathSync } from 'node:fs';
import { getAsset, isSea } from 'node:sea';
import { delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const standalone = isSea();

export function cliCommand(args: string[]) {
  if (standalone) return { command: process.execPath, args };
  const ext = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
  return { command: process.execPath, args: [fileURLToPath(new URL('./cli/main.' + ext, import.meta.url)), ...args] };
}

export function readAsset(name: string): Buffer<ArrayBuffer> {
  return standalone ? Buffer.from(getAsset(name)) : readFileSync(new URL('./ui/' + name, import.meta.url));
}

/** macOS can run a newly downloaded app from a temporary randomized path. */
export function checkInstallPath(path = process.execPath) {
  if (path.includes('/AppTranslocation/')) {
    throw new Error('Move Comms.app to Applications and reopen it before connecting agents.');
  }
}

/** Installation paths can be supplied by adapters, e.g. a stable Node symlink. */
export function installedArgs(cli: string, args: string[]): string[] {
  return standalone ? args : [cli, ...args];
}

/**
 * The node to put in registered commands. The running binary's own path
 * often names an exact version (Homebrew, nvm) and breaks on the next
 * upgrade, so a PATH entry that resolves to the same binary is preferred.
 */
export function stableNodePath(env: Record<string, string | undefined> = process.env): string {
  let running: string;
  try {
    running = realpathSync(process.execPath);
  } catch {
    return process.execPath;
  }
  // A relative PATH entry would resolve against whatever directory the agent starts in.
  for (const dir of (env.PATH ?? '').split(delimiter).filter((d) => d && isAbsolute(d))) {
    const candidate = join(dir, process.platform === 'win32' ? 'node.exe' : 'node');
    try {
      if (realpathSync(candidate) === running) return candidate;
    } catch {
      // Not there; try the next directory.
    }
  }
  return process.execPath;
}

export function ownExecutableEntry(entry: unknown, agent: string): boolean {
  if (!standalone || !entry || typeof entry !== 'object') return false;
  const { command, args } = entry as { command?: unknown; args?: unknown };
  return command === process.execPath && Array.isArray(args) && args.length === 3 &&
    args[0] === 'mcp' && args[1] === '--agent' && args[2] === agent;
}
