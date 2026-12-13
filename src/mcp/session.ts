import { execFile } from 'node:child_process';
import { hostname } from 'node:os';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import type { RegisterSessionRequest } from '../protocol.ts';

const run = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await run('git', args, { cwd, timeout: 1_500, maxBuffer: 8192, windowsHide: true });
    return stdout.trim() || undefined;
  } catch {
    return undefined; // Also usable without git, outside a repo, or at detached HEAD.
  }
}

/** Only publish the last owner/repo pair. Never publish remote credentials, URLs or disk paths. */
export function repoName(remote?: string): string | undefined {
  if (!remote) return;
  let path: string;
  if (remote.includes('://')) {
    try {
      const parsed = new URL(remote);
      if (!['https:', 'http:', 'ssh:', 'git:'].includes(parsed.protocol)) return;
      path = parsed.pathname;
    } catch {
      return;
    }
  } else {
    const scp = /^(?:[^/@:\s]+@)?[^/:\s]+:(?![\\/])(.+)$/.exec(remote);
    if (!scp) return;
    path = scp[1]!;
  }
  const parts = path.replace(/\/+$/, '').replace(/\.git$/i, '').split('/').slice(-2);
  if (!parts.every((part) => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..')) return;
  const repo = parts.join('/');
  return repo.length <= 200 ? repo : undefined;
}

export async function sessionInfo(cwd = process.cwd()): Promise<Partial<RegisterSessionRequest>> {
  const [remote, branch] = await Promise.all([
    git(cwd, 'config', '--get', 'remote.origin.url'),
    git(cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD'),
  ]);
  const line = (value?: string) => value?.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '').slice(0, 200) || null;
  return {
    repo: repoName(remote) ?? null,
    branch: line(branch),
    dir: line(basename(cwd)),
    host: line(hostname()),
  };
}
