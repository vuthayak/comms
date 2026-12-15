/**
 * Finding a Claude Code executable to run: `claude mcp add` at install time
 * and `claude -p` for an automatic answer.
 *
 * In order:
 *  1. $COMMS_CLAUDE_BIN, when set to an absolute path.
 *  2. `claude` on PATH (the terminal install).
 *  3. On a Mac, the Claude Code that the Claude desktop app keeps for its Code
 *     tab, in ~/Library/Application Support/Claude/claude-code/<version>/<hash>/.
 *     That folder is writable by anything running as the user, so a copy is
 *     used only when the app has marked it verified and macOS confirms it is
 *     intact and signed by Anthropic.
 *
 * With none of these, the installer writes the registration itself.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { onPath } from '../executables.ts';

/** Anthropic's Apple developer team, as the desktop app's own copy of Claude Code is signed. */
export const ANTHROPIC_TEAM_ID = 'Q6L2SF6YDW';
export const CLAUDE_CODE_SIGNING_ID = 'com.anthropic.claude-code';

export interface ClaudeExecutable {
  path: string;
  source: 'env' | 'path' | 'desktop';
}

type Env = Record<string, string | undefined>;

/** Where the Claude desktop app keeps the Claude Code its Code tab runs. */
export function desktopClaudeRoot(home: string = homedir()): string {
  return join(home, 'Library', 'Application Support', 'Claude', 'claude-code');
}

/** Numeric version order; anything that is not a plain x.y.z sorts last. */
function compareVersions(a: string, b: string): number {
  const parse = (v: string) => (/^\d+(\.\d+)*$/.test(v) ? v.split('.').map(Number) : null);
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return x ? -1 : y ? 1 : 0;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (y[i] ?? 0) - (x[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

const list = (dir: string): string[] => {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
};

/** The app bundles the desktop app has marked verified, newest version first. Nothing is run. */
export function desktopClaudeCandidates(root: string = desktopClaudeRoot()): string[] {
  const found: string[] = [];
  for (const version of list(root).sort(compareVersions)) {
    for (const hash of list(join(root, version)).sort()) {
      const dir = join(root, version, hash);
      if (existsSync(join(dir, '.verified')) && existsSync(join(dir, 'claude.app', 'Contents', 'MacOS', 'claude'))) {
        found.push(join(dir, 'claude.app'));
      }
    }
  }
  return found;
}

/**
 * Whether macOS confirms the app bundle is intact and signed by Anthropic as
 * Claude Code. Runs only Apple's own /usr/bin/codesign.
 */
export function signedByAnthropic(app: string): boolean {
  const run = (args: string[]) => spawnSync('/usr/bin/codesign', args, { encoding: 'utf8', timeout: 15_000 });
  if (run(['--verify', '--strict', app]).status !== 0) return false;
  // codesign -d writes the details to stderr.
  const details = run(['-d', '--verbose=2', app]);
  return details.status === 0 && checkSigningDetails(`${details.stdout}${details.stderr}`);
}

/** True when codesign's details name Claude Code and Anthropic's team. Exported for tests. */
export function checkSigningDetails(details: string): boolean {
  const field = (name: string) => new RegExp(`^${name}=(.+)$`, 'm').exec(details)?.[1]?.trim();
  return field('Identifier') === CLAUDE_CODE_SIGNING_ID && field('TeamIdentifier') === ANTHROPIC_TEAM_ID;
}

export interface FindClaudeOptions {
  env?: Env;
  /** Root of the desktop app's copies. Default: the real one, on macOS only. */
  desktopRoot?: string | null;
  /** Checks a desktop copy's signature. Default: codesign. For tests. */
  verify?: (app: string) => boolean;
}

const verified = new Map<string, boolean>();

/** The Claude Code to run, or undefined when there is none this machine can trust. */
export function findClaude(options: FindClaudeOptions = {}): ClaudeExecutable | undefined {
  const env = options.env ?? process.env;
  const pinned = env.COMMS_CLAUDE_BIN;
  if (pinned && isAbsolute(pinned)) return { path: pinned, source: 'env' };
  const terminal = onPath('claude', env.PATH ?? '');
  if (terminal) return { path: terminal, source: 'path' };
  const root = options.desktopRoot === undefined ? (process.platform === 'darwin' ? desktopClaudeRoot() : null) : options.desktopRoot;
  if (!root) return undefined;
  const verify = options.verify ?? ((app: string) => {
    // Checked once per process: a fork must not wait on codesign every time.
    if (!verified.has(app)) verified.set(app, signedByAnthropic(app));
    return verified.get(app)!;
  });
  for (const app of desktopClaudeCandidates(root)) {
    if (verify(app)) return { path: join(app, 'Contents', 'MacOS', 'claude'), source: 'desktop' };
  }
  return undefined;
}

/**
 * The environment for running the desktop app's copy outside the app: it
 * must not update itself or phone home just to edit a config file.
 */
export function quietClaudeEnv(env: Env): Env {
  return { ...env, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
}
