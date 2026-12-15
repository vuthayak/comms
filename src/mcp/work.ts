/**
 * Keeps a session's work context on the hub current without the agent doing
 * anything: which paths its branch changes and its commit subjects not yet on
 * the default branch, read from git on this machine. Only paths and subjects
 * leave the machine, never file contents, and only when the hub shares work
 * context and the person has not turned it off (COMMS_SHARE_WORK=0, or
 * "shareWork": false in the config file).
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AdapterContext } from '../adapter.ts';
import type { HubClient } from '../client.ts';
import { shareWorkAllowed } from '../config.ts';
import { LIMITS } from '../protocol.ts';
import type { Work } from '../protocol.ts';

const run = promisify(execFile);

/** How often one session's work is read again, at most. */
export const WORK_INTERVAL_MS = 60_000;
/** How long the hub's answer on whether it shares work is trusted. */
const FEATURE_TTL_MS = 10 * 60_000;

async function git(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    // A background status check should never contend with the user's index lock.
    const { stdout } = await run('git', ['--no-optional-locks', ...args], {
      cwd, timeout: 3_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
    });
    return stdout;
  } catch {
    return undefined;
  }
}

const UNSAFE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

function safePath(path: string): boolean {
  return path.length > 0 && path.length <= 300 && path.search(UNSAFE) < 0 &&
    !path.startsWith('/') && !/^[A-Za-z]:/.test(path) && !path.split('/').includes('..');
}

/** Paths from `git status --porcelain=v1 -z`, which are relative to the repository root. */
export function parseStatus(output: string): string[] {
  const tokens = output.split('\0');
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.length < 4) continue;
    const status = token.slice(0, 2);
    paths.push(token.slice(3));
    if (status[0] === 'R' || status[0] === 'C') i++; // the next token is the old path
  }
  return paths;
}

/** The ref a branch will merge into: origin's default branch, else a local main or master. */
async function baseRef(cwd: string): Promise<string | undefined> {
  const remoteHead = (await git(cwd, ['rev-parse', '--abbrev-ref', '--verify', '--quiet', 'origin/HEAD']))?.trim();
  if (remoteHead && remoteHead !== 'origin/HEAD') return remoteHead;
  for (const ref of ['origin/main', 'origin/master', 'main', 'master']) {
    if ((await git(cwd, ['rev-parse', '--verify', '--quiet', ref + '^{commit}'])) !== undefined) return ref;
  }
  return undefined;
}

/** What the branch in `cwd` is changing, or null outside a git repository. */
export async function readWork(cwd: string): Promise<Work | null> {
  const status = await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (status === undefined) return null;
  const base = await baseRef(cwd);
  const [committed, log] = base
    ? await Promise.all([
        git(cwd, ['diff', '--name-only', '-z', `${base}...HEAD`]),
        git(cwd, ['log', '--format=%s', '-n', String(LIMITS.workCommits), `${base}..HEAD`]),
      ])
    : [undefined, undefined];
  // Uncommitted paths first: they are what nobody else can see yet.
  const edits = new Set(parseStatus(status).filter(safePath));
  const all = [...new Set([...edits, ...(committed ?? '').split('\0').filter(safePath)])];
  const commits = (log ?? '')
    .split('\n')
    .map((line) => line.replace(UNSAFE, '').trim().slice(0, 200))
    .filter(Boolean)
    .slice(0, LIMITS.workCommits);
  const files = all.slice(0, LIMITS.workFiles);
  return {
    files, uncommittedCount: Math.min(files.length, edits.size),
    ...(all.length > files.length && { moreFiles: all.length - files.length }), commits,
  };
}

type WorkContext = Pick<AdapterContext, 'session' | 'log'>;
interface WorkOptions {
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  intervalMs?: number;
  now?: () => number;
}

export class WorkReporter {
  private feature: { on: boolean; at: number } | undefined;
  private readonly checked = new Map<string, number>();
  private readonly running = new Set<string>();

  private readonly client: HubClient;
  private readonly cwd: string;
  private readonly options: WorkOptions;

  constructor(client: HubClient, cwd: string, options: WorkOptions = {}) {
    this.client = client;
    this.cwd = cwd;
    this.options = options;
  }

  private async hubShares(): Promise<boolean> {
    const now = this.options.now?.() ?? Date.now();
    if (!this.feature || now - this.feature.at > FEATURE_TTL_MS) {
      const health = await this.client.health();
      this.feature = { on: health.features?.shareWork === true, at: now };
    }
    return this.feature.on;
  }

  /**
   * Reads the work context and sends it if it changed. At most once per
   * interval per session unless `force`. Never throws for git or hub trouble;
   * work context is a nicety, not something to fail a tool call over.
   */
  async refresh(context: WorkContext, force = false): Promise<void> {
    const id = context.session.id;
    const inactive = () => this.options.signal?.aborted || context.session.id !== id;
    if (inactive() || this.running.has(id)) return;
    const now = this.options.now?.() ?? Date.now();
    const last = this.checked.get(id);
    const allowed = () => shareWorkAllowed(this.options.env);
    const publish = async (work: Work | null) => {
      const session = await this.client.updateSession(id, { work });
      if (context.session.id === id) context.session = session;
    };
    const withdraw = async () => {
      this.checked.delete(id);
      if (context.session.work) await publish(null);
    };
    this.running.add(id);
    try {
      // Revocation takes precedence over throttling. Recheck across each await
      // so an opt-out during git or a PATCH also withdraws the old report.
      if (!allowed()) return await withdraw();
      if (!force && last !== undefined && now - last < (this.options.intervalMs ?? WORK_INTERVAL_MS)) return;
      if (!(await this.hubShares()) || inactive()) return;
      if (!allowed()) return await withdraw();

      const work = await readWork(this.cwd);
      if (inactive()) return;
      if (!allowed()) return await withdraw();
      // A reconnect can clear a report while a long-lived adapter still
      // has the old copy cached. Check before skipping an unchanged report.
      const unchanged = JSON.stringify(work) === JSON.stringify(context.session.work);
      const missing = unchanged && work && !(await this.client.getSession(id)).work;
      if (inactive()) return;
      if (!allowed()) return await withdraw();
      if (!unchanged || missing) {
        await publish(work);
        if (inactive()) return;
        if (!allowed()) return await withdraw();
      }
      this.checked.set(id, now);
    } catch (error) {
      context.log(`work context not updated: ${(error as Error).message}`);
    } finally {
      this.running.delete(id);
    }
  }
}
