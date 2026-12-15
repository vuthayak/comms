import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubClient } from '../src/client.ts';
import { startHub } from '../src/hub/server.ts';

/** Real HTTP + SQLite, isolated data, credentials and home per test. */
export async function agentFixture(options: { shareWork?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'comms-agent-'));
  const hub = await startHub({ dataDir: join(home, 'hub'), port: 0, shareWork: options.shareWork });
  const admin = new HubClient({ url: hub.url, token: hub.adminToken });
  const { token } = await admin.adminCreateUser({ name: 'ann' });
  const { token: otherToken } = await admin.adminCreateUser({ name: 'jay' });
  const client = new HubClient({ url: hub.url, token });
  const other = new HubClient({ url: hub.url, token: otherToken });
  const peer = await other.registerSession({ key: 'peer', label: 'web', agent: 'tester' });
  const env = { HOME: home, COMMS_HOME: join(home, '.comms'), COMMS_URL: hub.url, COMMS_TOKEN: token,
    CODEX_HOME: join(home, '.codex'), PATH: process.env.PATH! };
  return {
    home, hub, client, other, peer, env,
    async close() {
      await hub.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}
