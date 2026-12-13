import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubClient } from '../src/client.ts';
import { startHub } from '../src/hub/server.ts';

export async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'comms-ui-'));
  const hub = await startHub({ dataDir: root, port: 0, adminToken: 'comms_a_' + crypto.randomUUID() });
  const admin = new HubClient({ url: hub.url, token: hub.adminToken });
  const create = async (name: string, displayName: string) => {
    const { token } = await admin.adminCreateUser({ name, displayName });
    return { token, client: new HubClient({ url: hub.url, token }) };
  };
  const alex = await create('alex', 'Alex Chen');
  const sam = await create('sam', 'Sam Rivera');
  const maya = await create('maya', 'Maya Patel');
  const noa = await create('noa', 'Noa Brooks');
  const items = [
    [alex, 'api', 'claude-code', 'alex-macbook', 'studio/api', 'feat/webhooks', 'Adding webhook retries'],
    [maya, 'web', 'codex', 'maya-studio', 'studio/web', 'main', 'Polishing the checkout flow'],
    [sam, 'infra', 'cursor', 'sam-desktop', 'studio/infra', 'fix/worker-pool', 'Tuning the worker pool'],
    [noa, 'mobile', 'claude-code', 'noa-mbp', 'studio/mobile', 'main', 'Updating the payment sheet'],
    [alex, 'worker', 'codex', 'alex-macbook', 'studio/worker', 'feat/backoff', 'Reviewing failed jobs'],
    [maya, 'docs', 'cursor', 'maya-studio', 'studio/docs', 'main', 'Documenting the public API'],
  ] as const;
  const sessions = [];
  for (const [account, label, agent, host, repo, branch, summary] of items) {
    const s = await account.client.registerSession({ agent, label, key: label, host, repo, branch, summary });
    sessions.push(s);
  }
  await maya.client.closeSession(sessions[5]!.id);
  const rootMessage = await alex.client.send({ from: sessions[0]!.id, to: 'maya/web', kind: 'question',
    body: 'Is the checkout update ready for an API review?' });
  await maya.client.send({ from: sessions[1]!.id, replyTo: rootMessage.message.id, body: 'Yes. I pushed the last validation changes.' });
  await sam.client.send({ from: sessions[2]!.id, to: 'noa/mobile', kind: 'note', body: 'The staging environment is available again.' });
  return { hub, alex, maya, sam, noa, admin, sessions, async close() {
    await hub.close();
    rmSync(root, { recursive: true, force: true });
  } };
}
