/** The same entry points work from a checkout, an npm installation and a standalone executable. */
import { readFileSync } from 'node:fs';
import { getAsset, isSea } from 'node:sea';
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

export function ownExecutableEntry(entry: unknown, agent: string): boolean {
  if (!standalone || !entry || typeof entry !== 'object') return false;
  const { command, args } = entry as { command?: unknown; args?: unknown };
  return command === process.execPath && Array.isArray(args) && args.length === 3 &&
    args[0] === 'mcp' && args[1] === '--agent' && args[2] === agent;
}
