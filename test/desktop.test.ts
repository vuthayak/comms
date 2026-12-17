import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HubClient } from '../src/client.ts';
import { startDesktop } from '../src/cli/desktop.ts';
import { desktopRequest } from '../src/cli/desktop-api.ts';
import { runCli } from '../src/cli/main.ts';
import { loadConfig, saveConfig, setDeviceSettings } from '../src/config.ts';
import { startHub } from '../src/hub/server.ts';

describe('loopback desktop controls', () => {
  let home: string;
  let manager: Awaited<ReturnType<typeof startDesktop>>;
  let url: URL;
  let headers: Record<string, string>;
  const post = (action: object, revision = '', changes: Record<string, string> = {}) => fetch(url.origin + '/action', {
    method: 'POST', headers: { ...headers, ...changes }, body: JSON.stringify({ action, revision }),
  });
  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'comms-desk-'));
    for (const name of ['COMMS_CONFIG','COMMS_URL','COMMS_TOKEN','COMMS_AUTO_ANSWER','COMMS_SHARE_WORK','CODEX_HOME','CLAUDE_CONFIG_DIR']) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv('COMMS_HOME', home);
    vi.stubEnv('HOME', home);
    manager = await startDesktop((action, rev) => desktopRequest(runCli, action, rev));
    url = new URL(manager.url);
    headers = { authorization: 'Bearer ' + url.hash.slice(5), origin: url.origin, 'content-type': 'application/json' };
  });
  afterEach(async () => {
    await manager?.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('requires the private launch key, exact host, same origin and JSON for every action', async () => {
    expect(url.hostname).toBe('127.0.0.1');
    const page = await fetch(url);
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(await page.text()).not.toContain(url.hash.slice(5));
    expect((await fetch(url.origin + '/action')).status).toBe(404);
    expect((await fetch(url.origin + '/config.json')).status).toBe(404);
    const invalid: Record<string, string>[] = [
      { authorization: '' }, { origin: '' }, { origin: 'https://other.invalid' }, { 'content-type': 'text/plain' },
    ];
    for (const header of invalid) {
      expect((await post({type:'status'}, '', header)).status).toBe(403);
      expect((await post({type:'enableTasks'}, '', header)).status).toBe(403);
    }
    const status = await new Promise<number | undefined>((resolve, reject) => {
      request(url, {headers:{host:'other.invalid'}}, response => {
        response.resume();
        resolve(response.statusCode);
      }).on('error',reject).end();
    });
    expect(status).toBe(403);
  });

  it('exchanges a separate browser launch code only once and only from the manager origin', async () => {
    const code = new URL(manager.launch).hash.slice('#launch='.length);
    const claim = (origin: string) => fetch(url.origin + '/claim', {
      method: 'POST', headers: { ...headers, origin, authorization: 'Bearer ' + code },
    });
    expect((await post({type: 'status'}, '', {authorization:'Bearer ' + code})).status).toBe(403);
    expect((await claim('https://other.invalid')).status).toBe(403);
    expect((await (await claim(url.origin)).json()).key).toBe(url.hash.slice(5));
    expect((await claim(url.origin)).status).toBe(403);
  });

  it('rejects invalid inputs and a stale form after a CLI change', async () => {
    const initial = (await (await post({ type: 'status' })).json()).state;
    expect(initial.active).toBeNull();
    for (const malformed of [
      {type:'create', workspace:'../escape', user:'ana', network:false, shareWork:false},
      {type:'integration', agent:'unknown', install:true},
      {type:'integration', agent:'cursor', install:true, args:['--allow-tools']},
      {type:'exec', command:'version'},
      {type:'runTask',id:'k_1',from:'s_fake',files:['../secret']},
      {type:'propose',from:'s_another',kind:'review',title:'Review',body:'Look',person:'ann',requestId:'request_1'},
      {type:'tell', person:'sam', body:'bad', from:'s_another'},
      {type:'tell', person:'sam', body:'bad', kind:'reply'},
      {type:'answerDecision', id:'m_test', body:'yes'},
      {type:'answerDecision', id:'m_test', body:'yes', proof:'0'.repeat(64), to:'another'},
      {type:'assign', id:'../other', session:'s_a'},
    ]) expect((await post(malformed, initial.revision)).status).toBe(400);
    expect((await post({type:'join',link:'x'.repeat(130000)},initial.revision)).status).toBe(413);
    setDeviceSettings({ shareWork: false });
    expect((await post({type:'device', key:'shareWork', enabled:true}, initial.revision)).status).toBe(400);
    const after = (await (await post({ type: 'status' })).json()).state;
    expect(after.device.shareWork).toBe(false);
    expect(loadConfig()).toBeNull();
  });

  it('never probes a different process listening on the stopped hub’s former port', async () => {
    const original = (await desktopRequest(runCli, { type: 'status' }, '') as { state: { revision: string } }).state;
    const owner = await desktopRequest(runCli, { type: 'create', workspace: 'check', user: 'ivy',
      network: false, shareWork: false }, original.revision);
    if (!('state' in owner)) throw new Error('Missing workspace');
    await desktopRequest(runCli, { type: 'stop' }, owner.state.revision);
    let contacts = 0;
    const other = createServer((_req, res) => { contacts++; res.end('{}'); });
    await new Promise<void>((done, reject) => other.once('error', reject).listen(Number(new URL(owner.state.url).port), '127.0.0.1', done));
    try {
      const response = await (await post({ type: 'status' })).json();
      expect(response.state.stopped).toBe(true);
      for (const type of ['overview', 'routing']) expect((await post({ type }, response.state.revision)).status).toBe(400);
      // A member joining the same local hub has a different name and token.
      saveConfig({ url: owner.state.url, token: 'another-login' }, process.env, 'guest');
      const member = await (await post({ type: 'status' })).json();
      expect(member.state).toMatchObject({ active: 'guest', hosted: false, stopped: true });
      expect((await post({ type: 'overview' }, member.state.revision)).status).toBe(400);
      expect(contacts).toBe(0);
    } finally {
      other.close();
    }
  });

  it('only returns waiting text on a private routing read and accepts full-length Unicode tells', async () => {
    const hub = await startHub({ dataDir: join(home, 'routes'), port: 0 });
    try {
      const ann = hub.store.createUser('ann', null, 'owner')!;
      const jay = hub.store.createUser('jay', null)!;
      saveConfig({ url: hub.url, token: ann.token }, process.env, 'studio');
      const client = new HubClient({ url: hub.url, token: jay.token });
      const peer = await client.registerSession({ key: 'one', agent: 'codex' });
      await client.tell({ from: peer.id, person: 'Ann', body: 'private waiting text' });
      const { state } = await (await post({ type: 'status' })).json();
      expect(JSON.stringify(state)).not.toContain('private waiting text');
      const { revision } = state;
      expect(await (await post({ type: 'overview' }, revision)).text()).not.toContain('private waiting text');
      expect(await (await post({ type: 'routing' }, revision)).text()).toContain('private waiting text');
      const body = '葉'.repeat(16000);
      const action = { type: 'tell', person: 'Jay', body, requestId: 'desk-test' };
      const { tell } = await (await post(action, revision)).json();
      expect(tell.to.id).toBe(peer.id);
      const { overview } = await (await post({ type: 'overview' }, revision)).json();
      expect(overview.recent).toEqual([tell]);
      expect(JSON.stringify(overview)).not.toContain('葉');
      expect((await client.inbox(peer.id)).messages[0]?.body).toBe(body);
      saveConfig({ url: hub.url, token: jay.token }, process.env, 'different');
      for (const stale of [action, { type: 'routing' }]) {
        const result = await post(stale, revision);
        expect(result.status).toBe(400);
        expect(await result.text()).not.toContain('private waiting text');
      }
    } finally {
      await hub.close();
    }
  });

  it('never returns a saved credential and cannot manage the local hub as a remote workspace', async () => {
    const hub = await startHub({ dataDir:join(home,'remote'), port:0 });
    try {
      const user = hub.store.createUser('tess',null,'owner')!;
      saveConfig({url: hub.url, token:user.token},process.env,'studio');
      const response = await post({type:'status'});
      const text = await response.text();
      expect(text).not.toContain(user.token);
      expect(text).not.toContain(hub.adminToken);
      const {state} = JSON.parse(text);
      expect(state).toMatchObject({active:'studio',hosted:false,owner:true,online:true});
      const denied = await post({type:'stop'},state.revision);
      expect(denied.status).toBe(400);
      const created = await post({type:'invite',expiresInSeconds:600},state.revision);
      const invitation = (await created.json()).invite;
      expect(invitation.code).toBeTruthy();
      expect(await (await post({type:'status'})).text()).not.toContain(invitation.code);
    } finally {
      await hub.close();
    }
  });
});
