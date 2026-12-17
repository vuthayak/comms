import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HubClient } from '../src/client.ts';
import { saveConfig, shareWorkAllowed } from '../src/config.ts';
import { findSessions, normalizePath } from '../src/hub/find.ts';
import { startHub } from '../src/hub/server.ts';
import type { RunningHub } from '../src/hub/server.ts';
import { pullAdapter, startMcp } from '../src/mcp/index.ts';
import { parseStatus, readWork, WorkReporter } from '../src/mcp/work.ts';
import type { Session } from '../src/protocol.ts';
import { agentFixture } from './agent-fixture.ts';

const temps: string[] = [];
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'ignore' });
}

function write(dir: string, path: string, text = 'x\n'): void {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), text);
}

/** main with two files, then a feature branch with one commit and some uncommitted work. */
function repo(): string {
  const dir = temp('comms-work-');
  git(dir, 'init', '-q', '-b', 'main');
  write(dir, 'src/api/orders.ts');
  write(dir, 'README.md');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'start');
  git(dir, 'checkout', '-qb', 'feat/pagination');
  write(dir, 'src/types/pagination.ts');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'Add cursor type');
  write(dir, 'src/api/orders.ts', 'changed\n');
  write(dir, 'notes/todo.md');
  return dir;
}

function session(over: Partial<Session> & { name: string }): Session {
  return {
    id: 's_' + over.name.replace(/\W/g, ''), user: over.name.split('/')[0]!, agent: 'codex', repo: 'acme/api', branch: null,
    dir: null, host: null, summary: null, work: null, status: 'online', createdAt: '', lastSeenAt: '', ...over,
  };
}

describe('reading work from git', () => {
  it('parses porcelain status including renames', () => {
    expect(parseStatus(' M src/a.ts\0?? new.ts\0R  to.ts\0from.ts\0')).toEqual(['src/a.ts', 'new.ts', 'to.ts']);
  });

  it('lists uncommitted paths first, then the branch’s, with its commit subjects', async () => {
    const work = await readWork(repo());
    expect(work).toEqual({ files: ['src/api/orders.ts', 'notes/todo.md', 'src/types/pagination.ts'], uncommittedCount: 2, commits: ['Add cursor type'] });
  });

  it('counts a modified branch file once and excludes unsafe paths from the count', async () => {
    const dir = repo();
    write(dir, 'src/types/pagination.ts', 'edited again\n');
    git(dir, 'add', 'src/types/pagination.ts');
    if (process.platform !== 'win32') write(dir, 'bad\nname.ts');
    const work = (await readWork(dir))!;
    expect(work.files).toEqual(['src/api/orders.ts', 'src/types/pagination.ts', 'notes/todo.md']);
    expect(work.uncommittedCount).toBe(3);
  });

  it('is null outside a repository and caps long lists', async () => {
    expect(await readWork(temp('comms-plain-'))).toBeNull();
    const dir = repo();
    for (let i = 0; i < 60; i++) write(dir, `many/f${i}.ts`);
    const work = (await readWork(dir))!;
    expect(work.files).toHaveLength(50);
    expect(work.uncommittedCount).toBe(50);
    expect(work.moreFiles).toBe(13);
  });
});

describe('matching sessions', () => {
  const sessions = [
    session({ name: 'ben/api', summary: 'Cursor pagination for GET /orders', branch: 'feat/pagination',
      work: { files: ['src/api/orders.ts', 'src/types/pagination.ts'], commits: ['Add cursor type'] } }),
    session({ name: 'cy/api', status: 'offline', work: { files: ['src/api/users.ts'], commits: [] } }),
    session({ name: 'dee/web', repo: 'acme/web', summary: 'orders page', work: { files: ['app/orders/page.tsx'], commits: [] } }),
  ];

  it('ranks an exact path above a neighbour and explains why', () => {
    const matches = findSessions(sessions, { file: './src/api/orders.ts' });
    expect(matches.map((m) => [m.session.name, m.score])).toEqual([['ben/api', 10], ['cy/api', 3]]);
    expect(matches[0]!.reasons).toEqual(['is changing src/api/orders.ts']);
  });

  it('matches directories, partial paths, words and repositories', () => {
    expect(findSessions(sessions, { file: 'src/api/' }).map((m) => m.session.name)).toEqual(['ben/api', 'cy/api']);
    expect(findSessions(sessions, { file: 'orders/page.tsx' }).map((m) => m.session.name)).toEqual(['dee/web']);
    const topic = findSessions(sessions, { q: 'who is working on orders pagination?' });
    expect(topic.map((m) => m.session.name)).toEqual(['ben/api', 'dee/web']);
    expect(topic[0]!.reasons.join(' ')).toContain('summary mention');
    expect(findSessions(sessions, { q: 'orders', repo: 'web' }).map((m) => m.session.name)).toEqual(['dee/web']);
    expect(findSessions(sessions, { repo: 'acme/api', exclude: 's_benapi' }).map((m) => m.session.name)).toEqual(['cy/api']);
    expect(normalizePath('\\src\\a.ts')).toBe('src/a.ts');
  });
});

describe('sharing on the hub', () => {
  let hub: RunningHub;
  let dir: string;
  async function start(shareWork: boolean) {
    hub = await startHub({ dataDir: dir, port: 0, shareWork });
    return new HubClient({ url: hub.url, token: hub.adminToken });
  }
  beforeEach(() => { dir = temp('comms-hubwork-'); });
  afterEach(async () => { await hub.close(); });

  it('stores and finds work only while the hub shares it, and forgets it when it stops', async () => {
    let admin = await start(true);
    const { token } = await admin.adminCreateUser({ name: 'ben' });
    let ben = new HubClient({ url: hub.url, token });
    expect((await ben.health()).features).toMatchObject({ shareWork: true });
    const s = await ben.registerSession({ key: 'k', agent: 'codex', repo: 'acme/api' });
    const work = { files: ['src/api/orders.ts'], commits: ['Add cursor type'] };
    expect((await ben.updateSession(s.id, { work })).work).toEqual(work);
    expect((await ben.findSessions({ file: 'src/api/orders.ts' })).map((m) => m.session.name)).toEqual(['ben/api']);
    await expect(ben.updateSession(s.id, { work: { files: ['../etc/passwd'], commits: [] } })).rejects.toThrow();
    await expect(ben.findSessions({})).rejects.toThrow();

    await hub.close();
    admin = await start(false);
    ben = new HubClient({ url: hub.url, token });
    expect((await ben.health()).features).toMatchObject({ shareWork: false });
    expect((await ben.getSession(s.id)).work).toBeNull();
    expect((await ben.updateSession(s.id, { work })).work).toBeNull();
    await hub.close();
    await start(true);
    ben = new HubClient({ url: hub.url, token });
    expect((await ben.getSession(s.id)).work).toBeNull(); // forgotten, not just hidden
  });
});

describe('opting out', () => {
  it('honors either local opt-out and keeps the preference across logins', () => {
    const home = temp('comms-optout-');
    const env = { COMMS_HOME: home };
    expect(shareWorkAllowed(env)).toBe(true);
    expect(shareWorkAllowed({ ...env, COMMS_SHARE_WORK: 'off' })).toBe(false);
    writeFileSync(join(home, 'config.json'), JSON.stringify({ url: 'http://h', token: 't', shareWork: false }));
    expect(shareWorkAllowed(env)).toBe(false);
    saveConfig({ url: 'http://h2', token: 't2' }, env);
    expect(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))).toEqual({ url: 'http://h2', token: 't2', shareWork: false });
    expect(shareWorkAllowed({ ...env, COMMS_SHARE_WORK: '1' })).toBe(false);
  });

  it('skips publishing when disabled and withdraws prior work even inside the refresh interval', async () => {
    const fixture = await agentFixture({ shareWork: true });
    try {
      const s = await fixture.client.registerSession({ key: 'k', agent: 'codex' });
      const context = { session: s, log: vi.fn() };
      const env = { ...fixture.env, COMMS_SHARE_WORK: '0' };
      const reporter = new WorkReporter(fixture.client, repo(), { env, now: () => 0 });
      const update = vi.spyOn(fixture.client, 'updateSession');
      await reporter.refresh(context);
      expect(update).not.toHaveBeenCalled();
      env.COMMS_SHARE_WORK = '1';
      await reporter.refresh(context);
      expect((await fixture.client.getSession(s.id)).work?.files).toContain('src/api/orders.ts');
      env.COMMS_SHARE_WORK = 'off';
      await reporter.refresh(context);
      await reporter.refresh(context);
      expect(update).toHaveBeenCalledTimes(2);
      expect(update).toHaveBeenLastCalledWith(s.id, { work: null });
      expect((await fixture.client.getSession(s.id)).work).toBeNull();
      expect((await fixture.other.findSessions({ file: 'src/api/orders.ts' }))).toEqual([]);
      env.COMMS_SHARE_WORK = '1';
      await reporter.refresh(context);
      expect(context.session.work?.uncommittedCount).toBe(2);
      expect(context.log).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });

  it('restores a freshly checked report after reconnect clears the hub copy', async () => {
    const fixture = await agentFixture({ shareWork: true });
    try {
      const session = await fixture.client.registerSession({ key: 'returning', agent: 'codex' });
      const context = { session, log: vi.fn() };
      const reporter = new WorkReporter(fixture.client, repo(), { env: fixture.env });
      const update = vi.spyOn(fixture.client, 'updateSession');
      await reporter.refresh(context);
      await reporter.refresh(context, true);
      expect(update).toHaveBeenCalledTimes(1);
      await fixture.client.closeSession(session.id);
      const reopened = await fixture.client.registerSession({ key: 'returning', agent: 'codex' });
      expect(reopened.work).toBeNull();
      await reporter.refresh(context, true);
      expect(update).toHaveBeenCalledTimes(2);
      expect((await fixture.client.getSession(session.id)).work?.files).toContain('src/api/orders.ts');
    } finally {
      await fixture.close();
    }
  });

  it('withdraws a report if the user opted out while the upload was in flight', async () => {
    const fixture = await agentFixture({ shareWork: true });
    try {
      const session = await fixture.client.registerSession({ key: 'k', agent: 'codex' });
      const env = { ...fixture.env, COMMS_SHARE_WORK: '1' };
      const publish = fixture.client.updateSession.bind(fixture.client);
      const update = vi.spyOn(fixture.client, 'updateSession').mockImplementationOnce(async (id, patch) => {
        const result = await publish(id, patch);
        env.COMMS_SHARE_WORK = 'off';
        return result;
      });
      await new WorkReporter(fixture.client, repo(), { env }).refresh({ session, log: vi.fn() });
      expect(update).toHaveBeenCalledTimes(2);
      expect(update).toHaveBeenLastCalledWith(session.id, { work: null });
      expect((await fixture.client.getSession(session.id)).work).toBeNull();
    } finally {
      await fixture.close();
    }
  });

  it('stops before publishing if the bridge closes during a refresh', async () => {
    const fixture = await agentFixture({ shareWork: true });
    try {
      const session = await fixture.client.registerSession({ key: 'k', agent: 'codex' });
      const controller = new AbortController();
      const reporter = new WorkReporter(fixture.client, repo(), { env: fixture.env, signal: controller.signal });
      const update = vi.spyOn(fixture.client, 'updateSession');
      const pending = reporter.refresh({ session, log: vi.fn() });
      controller.abort();
      await pending;
      expect(update).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });
});

describe('find_sessions through MCP', () => {
  it('publishes the agent’s work without being asked, so a peer can find it by path', async () => {
    const fixture = await agentFixture({ shareWork: true });
    const agent = new Client({ name: 'test-agent', version: '1' });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    const runtime = await startMcp(
      { adapter: pullAdapter('codex', 'thread-1'), client: fixture.client, label: 'api', cwd: repo(), log: () => {} }, remote);
    try {
      await agent.connect(local);
      expect(agent.getInstructions()).toContain('find_sessions');
      await vi.waitFor(async () => {
        const matches = await fixture.other.findSessions({ file: 'src/api/orders.ts' });
        expect(matches.map((m) => m.session.name)).toEqual(['ann/api']);
      }, { timeout: 5_000 });
      const result = await agent.callTool({ name: 'find_sessions', arguments: { q: 'cursor' } });
      // The caller is left out of its own results; jay's session has no work.
      expect((result.structuredContent as { matches: unknown[] }).matches).toEqual([]);
      const bad = await agent.callTool({ name: 'find_sessions', arguments: {} });
      expect(bad.isError).toBe(true);
    } finally {
      await agent.close();
      await runtime.close();
      await fixture.close();
    }
  });
});
