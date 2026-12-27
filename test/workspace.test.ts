import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HubClient, HubRequestError } from '../src/client.ts';
import { integrations } from '../src/cli/integrations.ts';
import { runCli } from '../src/cli/main.ts';
import { parseInvite } from '../src/cli/workspace.ts';
import {
  deviceSettings, forgetWorkspace, listWorkspaces, loadConfig, readConfigFile, saveConfig, setDeviceSettings, switchWorkspace,
} from '../src/config.ts';
import { startHub } from '../src/hub/server.ts';
import type { RunningHub } from '../src/hub/server.ts';
import { Store } from '../src/hub/store.ts';

async function code(promise: Promise<unknown>): Promise<string | null> {
  return promise.then(() => null, (e: unknown) => (e instanceof HubRequestError ? e.code : String(e)));
}

describe('invites and joining', () => {
  let hub: RunningHub;
  let dir: string;
  let admin: HubClient;
  let owner: HubClient;
  let ownerToken: string;
  const anonymous = () => new HubClient({ url: hub.url, token: '' });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'comms-invite-'));
    hub = await startHub({ dataDir: dir, port: 0, workspace: 'team' });
    admin = new HubClient({ url: hub.url, token: hub.adminToken });
    ownerToken = hub.store.createUser('olu', null, 'owner')!.token;
    owner = new HubClient({ url: hub.url, token: ownerToken });
  });

  afterEach(async () => {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('lets an owner invite someone once, with the code only in the link fragment', async () => {
    expect((await owner.me()).role).toBe('owner');
    const created = await owner.invite();
    expect(created.code).toMatch(/^ci_[A-Za-z0-9_-]{43}$/);
    expect(created.link).toBe(hub.url + '/#join=' + created.code);
    expect(created.localOnly).toBe(true);
    expect(created.invite).toMatchObject({ createdBy: 'olu', status: 'pending', name: null, usedBy: null });
    expect(Date.parse(created.invite.expiresAt) - Date.parse(created.invite.createdAt)).toBe(7 * 86400_000);
    // Only a hash is stored.
    const db = readFileSync(join(dir, 'hub.db'));
    expect(db.includes(Buffer.from(created.code))).toBe(false);

    expect(await anonymous().checkInvite(created.code)).toEqual({
      valid: true, workspace: 'team', invitedBy: 'olu', name: null, expiresAt: created.invite.expiresAt,
    });
    const joined = await anonymous().join({ code: created.code, name: 'ana', displayName: 'Ana' });
    expect(joined.user).toMatchObject({ name: 'ana', displayName: 'Ana', role: 'member' });
    expect(joined.workspace).toBe('team');
    expect((await new HubClient({ url: hub.url, token: joined.token }).me()).name).toBe('ana');

    expect((await anonymous().checkInvite(created.code)).valid).toBe(false);
    expect(await code(anonymous().join({ code: created.code, name: 'ben' }))).toBe('not_found');
    expect((await owner.listInvites())[0]).toMatchObject({ status: 'used', usedBy: 'ana' });
    // Neither the issuer nor the admin can get a code back later.
    expect(JSON.stringify(await owner.listInvites())).not.toContain(created.code);
    expect(JSON.stringify(await admin.listInvites(true))).not.toContain(created.code);
  });

  it('keeps invites to owners and lets the issuer, an owner or the admin revoke', async () => {
    const { token } = await admin.adminCreateUser({ name: 'mo' });
    const member = new HubClient({ url: hub.url, token });
    expect(await code(member.invite())).toBe('forbidden');
    expect(await code(member.hubSettings())).toBe('forbidden');
    expect(await member.listInvites()).toEqual([]);

    const first = await owner.invite();
    expect(await code(member.revokeInvite(first.invite.id))).toBe('not_found');
    expect((await owner.revokeInvite(first.invite.id)).status).toBe('revoked');
    expect(await code(owner.revokeInvite(first.invite.id))).toBe('conflict');
    expect(await code(anonymous().join({ code: first.code, name: 'ana' }))).toBe('not_found');

    const second = await admin.invite({}, true);
    expect(second.invite.createdBy).toBe('!admin');
    expect((await anonymous().checkInvite(second.code)).invitedBy).toBeNull();
    expect((await owner.revokeInvite(second.invite.id)).status).toBe('revoked');
    const third = await owner.invite();
    expect((await admin.revokeInvite(third.invite.id, true)).status).toBe('revoked');
    expect((await admin.listInvites(true)).map((i) => i.status)).toEqual(['revoked', 'revoked', 'revoked']);

    await admin.adminSetRole('mo', 'owner');
    expect((await member.invite()).invite.createdBy).toBe('mo');
  });

  it('honors a pinned name, keeps the invite on a taken name, and expires', async () => {
    const pinned = await owner.invite({ name: 'ana' });
    expect((await anonymous().checkInvite(pinned.code)).name).toBe('ana');
    expect(await code(anonymous().join({ code: pinned.code, name: 'ben' }))).toBe('invalid_request');
    expect((await anonymous().join({ code: pinned.code })).user.name).toBe('ana');
    expect(await code(owner.invite({ name: 'ana' }))).toBe('conflict');

    const open = await owner.invite();
    expect(await code(anonymous().join({ code: open.code, name: 'olu' }))).toBe('conflict');
    expect(await code(anonymous().join({ code: open.code }))).toBe('invalid_request');
    expect((await anonymous().checkInvite(open.code)).valid).toBe(true);

    const store = new Store(join(dir, 'hub.db'), { now: () => new Date(Date.now() + 8 * 86400_000) });
    try {
      expect(store.pendingInvite(open.code)).toBeNull();
      expect(store.getInvite(open.invite.id)?.status).toBe('expired');
      expect(store.redeemInvite(open.code, 'zed', null)).toEqual({ ok: false, reason: 'invalid' });
    } finally {
      store.close();
    }
    expect(await code(owner.invite({ expiresInSeconds: 31 * 86400 }))).toBe('invalid_request');
    expect(await code(anonymous().checkInvite('ci_short'))).toBe('invalid_request');
  });

  it('sends no credential on the open routes and rate-limits join attempts', async () => {
    const seen: (string | null)[] = [];
    const spy = new HubClient({
      url: hub.url, token: '', fetch: (input, init) => {
        seen.push(new Headers(init?.headers).get('authorization'));
        return fetch(input, init);
      },
    });
    const bogus = 'ci_' + 'A'.repeat(43);
    expect((await spy.checkInvite(bogus)).valid).toBe(false);
    expect(seen).toEqual([null]);
    for (let i = 1; i < 20; i++) await spy.checkInvite(bogus);
    expect(await code(spy.checkInvite(bogus))).toBe('rate_limited');
  });

  it('lets owners turn work sharing on and off at runtime, erasing work when off', async () => {
    expect(await owner.hubSettings()).toEqual({ workspace: 'team', shareWork: false, network: false, urls: [hub.url] });
    expect((await owner.setHubSettings({ shareWork: true })).shareWork).toBe(true);
    expect((await owner.health()).features?.shareWork).toBe(true);
    const session = await owner.registerSession({ key: 'k', agent: 'test' });
    const work = { files: ['a.ts'], commits: [] };
    await owner.updateSession(session.id, { work });
    expect((await owner.getSession(session.id)).work).toEqual(work);
    expect((await admin.setHubSettings({ shareWork: false }, true)).shareWork).toBe(false);
    expect((await owner.getSession(session.id)).work).toBeNull();
    expect(hub.store.getSetting('shareWork')).toBe('false');
  });

  it('remembers work sharing across restarts unless the start says otherwise', async () => {
    await owner.setHubSettings({ shareWork: true });
    await hub.close();
    hub = await startHub({ dataDir: dir, port: 0 });
    owner = new HubClient({ url: hub.url, token: ownerToken });
    expect((await owner.hubSettings()).shareWork).toBe(true);
    await hub.close();
    hub = await startHub({ dataDir: dir, port: 0, shareWork: false });
    expect(hub.store.getSetting('shareWork')).toBe('false');
  });

  it('advertises a public URL in invite links', async () => {
    const proxied = await startHub({ dataDir: mkdtempSync(join(tmpdir(), 'comms-invite-')), port: 0, publicUrl: 'https://comms.example.com/' });
    try {
      const boss = new HubClient({ url: proxied.url, token: proxied.store.createUser('boss', null, 'owner')!.token });
      const created = await boss.invite();
      expect(created.links).toEqual(['https://comms.example.com/#join=' + created.code]);
      expect(created.localOnly).toBe(false);
      expect(parseInvite(created.link)).toEqual({ url: 'https://comms.example.com', code: created.code });
    } finally {
      await proxied.close();
      rmSync(proxied.dataDir, { recursive: true, force: true });
    }
  });
});

describe('saved workspaces and device settings', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'comms-ws-'));
    vi.stubEnv('COMMS_HOME', home);
    for (const key of ['COMMS_CONFIG', 'COMMS_URL', 'COMMS_TOKEN', 'COMMS_SHARE_WORK', 'COMMS_AUTO_ANSWER']) vi.stubEnv(key, undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('keeps each hub’s token with its own address when switching', () => {
    saveConfig({ url: 'http://10.0.0.1:4477', token: 'legacy' });
    expect(readConfigFile().workspaces).toBeUndefined();
    saveConfig({ url: 'http://10.0.0.2:4477', token: 'team-token' }, process.env, 'team');
    expect(listWorkspaces()).toEqual({
      active: 'team',
      workspaces: [
        { name: 'default', url: 'http://10.0.0.1:4477', active: false },
        { name: 'team', url: 'http://10.0.0.2:4477', active: true },
      ],
    });
    expect(switchWorkspace('default')).toEqual({ url: 'http://10.0.0.1:4477', token: 'legacy' });
    expect(loadConfig()).toEqual({ url: 'http://10.0.0.1:4477', token: 'legacy' });
    expect(() => switchWorkspace('nope')).toThrow(/No workspace/);
    // A plain login to a known hub updates that workspace; a new hub gets its own.
    saveConfig({ url: 'http://10.0.0.2:4477', token: 'rotated' });
    expect(listWorkspaces().active).toBe('team');
    saveConfig({ url: 'https://hub.example.com', token: 'x' });
    expect(listWorkspaces().active).toBe('hub-example-com');
    expect(() => forgetWorkspace('hub-example-com')).toThrow(/active/);
    forgetWorkspace('default');
    expect(listWorkspaces().workspaces.map((w) => w.name)).toEqual(['hub-example-com', 'team']);
    expect(statSync(join(home, 'config.json')).mode & 0o777).toBe(0o600);
  });

  it('refuses a malformed workspace list', () => {
    writeFileSync(join(home, 'config.json'), JSON.stringify({ workspaces: { 'Bad Name': { url: 'x', token: 'y' } } }));
    expect(() => readConfigFile()).toThrow(/Invalid comms settings/);
  });

  it('stores device opt-outs and reports only environment values that turn one off', () => {
    expect(deviceSettings()).toEqual({ shareWork: true, autoAnswer: true, effective: { shareWork: true, autoAnswer: true }, env: {} });
    expect(setDeviceSettings({ autoAnswer: false })).toMatchObject({ shareWork: true, autoAnswer: false, effective: { autoAnswer: false } });
    vi.stubEnv('COMMS_SHARE_WORK', '1');
    expect(deviceSettings()).toMatchObject({ effective: { shareWork: true }, env: {} });
    vi.stubEnv('COMMS_SHARE_WORK', ' Off ');
    expect(deviceSettings()).toMatchObject({ shareWork: true, effective: { shareWork: false }, env: { shareWork: ' Off ' } });
  });

  it('never mistakes Object members for saved workspaces', () => {
    saveConfig({ url: 'http://10.0.0.1:4477', token: 'a' }, process.env, 'team');
    for (const name of ['constructor', 'tostring', 'valueof', 'hasownproperty']) {
      expect(() => switchWorkspace(name)).toThrow(/No workspace/);
      expect(() => forgetWorkspace(name)).toThrow(/No workspace/);
    }
    saveConfig({ url: 'http://10.0.0.2:4477', token: 'b' }, process.env, 'constructor');
    expect(switchWorkspace('team').token).toBe('a');
    expect(switchWorkspace('constructor')).toEqual({ url: 'http://10.0.0.2:4477', token: 'b' });
    expect(readConfigFile().workspaces?.team?.token).toBe('a');
  });
});

describe.skipIf(process.platform === 'win32')('workspace commands', () => {
  let home: string;
  const started: string[] = [];

  async function cli(args: string[], stdin = '') {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(args, { out: (s) => out.push(s), err: (s) => err.push(s), stdin: async () => stdin });
    return { code, out, err, text: [...out, ...err].join('\n'), json: () => JSON.parse(out.at(-1) ?? 'null') };
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'comms-cmd-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('COMMS_HOME', join(home, '.comms'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'));
    vi.stubEnv('CODEX_HOME', join(home, '.codex'));
    for (const key of ['COMMS_CONFIG', 'COMMS_URL', 'COMMS_TOKEN', 'COMMS_SHARE_WORK', 'COMMS_AUTO_ANSWER']) vi.stubEnv(key, undefined);
  });

  afterEach(async () => {
    for (const name of started.splice(0)) await cli(['hub', 'stop', '--workspace', name]);
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('creates a private hub, invites, joins from another home, switches and reports health', async () => {
    started.push('crew');
    const created = await cli(['create', 'crew', '--user', 'olu', '--json']);
    expect(created.code, created.text).toBe(0);
    const report = created.json();
    expect(report).toMatchObject({ workspace: 'crew', state: 'running', network: false, addresses: [], shareWork: false, user: { name: 'olu', role: 'owner' } });
    expect(report.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(statSync(join(home, '.comms', 'workspaces', 'crew')).mode & 0o777).toBe(0o700);
    expect(listWorkspaces().active).toBe('crew');
    expect((await cli(['create', 'crew', '--user', 'olu'])).code).toBe(2);
    expect((await cli(['create', 'local'])).code).toBe(2);

    const invite = (await cli(['invite', '--name', 'ana', '--expires', '1h', '--json'])).json();
    expect(invite.localOnly).toBe(true);
    expect(invite.link).toBe(report.url + '/#join=' + invite.code);
    const shown = await cli(['invite']);
    expect(shown.text).toContain('works here only');
    expect(shown.text).toContain('smoke test');

    // Ana joins from her own machine: another comms home. The link comes over stdin, never argv.
    const ownerConfig = readConfigFile();
    vi.stubEnv('COMMS_HOME', join(home, 'ana'));
    const joined = await cli(['join', '--stdin', '--json'], invite.link + '\n');
    expect(joined.code, joined.text).toBe(0);
    expect(joined.json()).toMatchObject({ workspace: 'crew', url: report.url, user: { name: 'ana', role: 'member' } });
    expect((await cli(['invite', '--json'])).json().error.code).toBe('forbidden');
    expect((await cli(['join', '--stdin'], invite.link)).code).toBe(1);
    const doctor = await cli(['doctor', '--json']);
    const checks = doctor.json();
    expect(checks.ok, doctor.text).toBe(true);
    expect(checks.checks.find((c: { id: string }) => c.id === 'hub.token').message).toContain('ana');
    expect(checks.agents).toEqual({
      'claude-desktop': { state: 'none', scope: null },
      claude: { state: 'none', scope: null }, codex: { state: 'none', scope: null },
      antigravity: { state: 'none', scope: null }, cursor: { state: 'none', scope: null },
    });
    vi.stubEnv('COMMS_HOME', join(home, '.comms'));
    expect(readConfigFile()).toEqual(ownerConfig);

    const listed = (await cli(['invite', 'list', '--json'])).json().invites;
    expect(listed.map((i: { status: string }) => i.status)).toEqual(['pending', 'used']);
    expect((await cli(['invite', 'revoke', listed[0].id])).code).toBe(0);

    expect((await cli(['hub', 'share-work', 'on', '--json'])).json()).toMatchObject({ workspace: 'crew', shareWork: true });
    expect((await cli(['hub', 'status', '--json'])).json()).toMatchObject({ state: 'sharing', network: false });
    const restart = await cli(['hub', 'start', '--network', '--json']);
    expect(restart.json().warnings[0]).toContain('Already running on this machine only');
    expect((await cli(['hub', 'stop', '--json'])).json().state).toBe('stopped');
    const down = (await cli(['doctor', '--json'])).json();
    expect(down.ok).toBe(false);
    expect(down.checks.find((c: { id: string }) => c.id === 'hub.hosted')).toMatchObject({ status: 'fail', fix: 'comms hub start' });
    // A restart is local again and keeps the address and the sharing choice.
    expect((await cli(['hub', 'start', '--json'])).json()).toMatchObject({ state: 'sharing', network: false, url: report.url });

    const all = (await cli(['workspaces', '--json'])).json();
    expect(all.active).toBe('crew');
    expect(all.workspaces).toEqual([expect.objectContaining({
      name: 'crew', active: true, saved: true, user: expect.objectContaining({ name: 'olu' }), hosted: { state: 'sharing', network: false },
    })]);
    expect((await cli(['switch', 'nowhere'])).code).toBe(1);
    expect((await cli(['switch', 'crew', '--json'])).json()).toEqual({ workspace: 'crew', url: report.url });
  }, 30_000);

  it('binds the network only when asked, for that run only', async () => {
    started.push('lan');
    const created = (await cli(['create', 'lan', '--user', 'olu', '--network', '--json'])).json();
    expect(created.network).toBe(true);
    expect(created.url).toMatch(/^http:\/\/127\.0\.0\.1:/);
    const doctor = (await cli(['doctor', '--json'])).json();
    expect(doctor.checks.find((c: { id: string }) => c.id === 'hub.network').status).toBe('warn');
    expect((await cli(['invite', '--json'])).json().localOnly).toBe(false);
    await cli(['hub', 'stop']);
    expect((await cli(['hub', 'start', '--json'])).json().network).toBe(false);
  }, 30_000);

  it('reads integrations without changing them and spots a foreign comms server', async () => {
    mkdirSync(join(home, '.cursor'), { recursive: true });
    writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { comms: { command: 'other' } } }));
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', '.claude.json'), JSON.stringify({
      mcpServers: { comms: { command: 'node', args: ['/x/dist/cli/main.js', 'mcp', '--agent', 'claude-code'] } },
    }));
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(join(home, '.codex', 'config.toml'), 'model = "x"\n\n# >>> comms managed 0123456789abcdef01234567\n[mcp_servers.comms]\ncommand = "node" # <<< comms managed\n');
    const found = await integrations(process.env, home);
    expect(found.claude).toMatchObject({ state: 'ours', scope: 'user' });
    expect(found.codex).toMatchObject({ state: 'ours', scope: 'user' });
    expect(found.cursor).toMatchObject({ state: 'other', scope: 'user' });
    writeFileSync(join(home, '.claude', '.claude.json'), '{nope');
    expect((await integrations(process.env, home)).claude.state).toBe('error');
  });

  it('never replaces an existing login when joining from the same machine', async () => {
    started.push('crew');
    saveConfig({ url: 'http://10.0.0.1:4477', token: 'older' });
    const created = (await cli(['create', 'crew', '--user', 'olu', '--json'])).json();
    const ownerLogin = readConfigFile().workspaces!.crew!;
    expect(readConfigFile().workspaces!.default).toEqual({ url: 'http://10.0.0.1:4477', token: 'older' });

    const { link } = (await cli(['invite', '--json'])).json();
    const refused = await cli(['join', '--stdin', '--name', 'ana', '--workspace', 'crew', '--json'], link);
    expect(refused.code).toBe(2);
    expect(refused.json().error.message).toContain('already exists');
    const owner = new HubClient(ownerLogin);
    expect((await owner.listInvites())[0]!.status).toBe('pending');

    const joined = await cli(['join', '--stdin', '--name', 'ana', '--json'], link);
    expect(joined.code, joined.text).toBe(0);
    expect(joined.json()).toMatchObject({ workspace: 'crew-2', url: created.url, user: { name: 'ana' } });
    expect(readConfigFile().workspaces!.crew).toEqual(ownerLogin);
    expect((await new HubClient(ownerLogin).me()).name).toBe('olu');

    // A hub hosted here but no longer saved still holds its name.
    switchWorkspace('default');
    forgetWorkspace('crew');
    const again = (await cli(['invite', '--workspace', 'crew-2', '--json'])).json();
    expect(again.error.code).toBe('forbidden');
    const next = await owner.invite();
    const third = await cli(['join', '--stdin', '--name', 'ben', '--json'], next.link);
    expect(third.json().workspace).toBe('crew-3');
    expect((await cli(['switch', 'crew', '--json'])).json().workspace).toBe('crew');
    expect(readConfigFile().workspaces!.crew).toEqual(ownerLogin);
  }, 30_000);

  it('parses invite links and rejects anything else', () => {
    const code = 'ci_' + 'b'.repeat(43);
    expect(parseInvite('http://10.0.0.5:4477/#join=' + code)).toEqual({ url: 'http://10.0.0.5:4477', code });
    expect(parseInvite(code, 'http://10.0.0.5:4477')).toEqual({ url: 'http://10.0.0.5:4477', code });
    expect(() => parseInvite(code)).toThrow(/--url/);
    expect(() => parseInvite('http://x/#join=nope')).toThrow(/not a comms invite/);
    expect(() => parseInvite('http://user:pw@x/#join=' + code)).toThrow();
  });

  it('prints JSON errors and device settings', async () => {
    const failed = await cli(['switch', 'BAD', '--json']);
    expect(failed.code).toBe(2);
    expect(failed.json().error.code).toBe('usage');
    expect((await cli(['device', '--share-work', 'off', '--json'])).json()).toMatchObject({ shareWork: false, autoAnswer: true });
    expect((await cli(['device', '--share-work', 'maybe'])).code).toBe(2);
  });
});

describe.skipIf(process.platform === 'win32')('joining keeps older logins', () => {
  it('files a pre-workspace login before joining a hub without a name', async () => {
    const home = mkdtempSync(join(tmpdir(), 'comms-legacy-'));
    const dir = mkdtempSync(join(tmpdir(), 'comms-legacy-hub-'));
    vi.stubEnv('COMMS_HOME', home);
    for (const key of ['COMMS_CONFIG', 'COMMS_URL', 'COMMS_TOKEN']) vi.stubEnv(key, undefined);
    const hub = await startHub({ dataDir: dir, port: 0 });
    try {
      saveConfig({ url: 'http://10.9.9.9:4477', token: 'older' });
      const { code } = await new HubClient({ url: hub.url, token: hub.adminToken }).invite({}, true);
      const out: string[] = [];
      const exit = await runCli(['join', '--stdin', '--name', 'ana', '--json'], {
        out: (s) => out.push(s), err: () => {}, stdin: async () => hub.url + '/#join=' + code,
      });
      expect(exit, out.join('\n')).toBe(0);
      expect(JSON.parse(out.at(-1)!).workspace).toBe('127-0-0-1');
      expect(listWorkspaces().workspaces.map((w) => w.name)).toEqual(['127-0-0-1', 'default']);
      expect(switchWorkspace('default').token).toBe('older');
    } finally {
      await hub.close();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('redirects', () => {
  it('never follows a redirect, so no token or invite reaches another server', async () => {
    const { createServer } = await import('node:http');
    const hits: string[] = [];
    const target = createServer((req, res) => { hits.push(String(req.headers.authorization)); res.end('{}'); });
    const redirector = createServer((_req, res) => {
      const address = target.address() as { port: number };
      res.writeHead(307, { location: `http://127.0.0.1:${address.port}/v1/join` }).end();
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(redirector.address() as { port: number }).port}`;
      expect(await code(new HubClient({ url, token: 'comms_u_secret' }).me())).toBe('unreachable');
      expect(await code(new HubClient({ url, token: '' }).join({ code: 'ci_' + 'A'.repeat(43), name: 'ana' }))).toBe('unreachable');
      expect(hits).toEqual([]);
    } finally {
      target.close();
      redirector.close();
    }
  });
});
