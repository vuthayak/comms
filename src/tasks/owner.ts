/** The browser never receives this key. The regular MCP and CLI paths use only the account login. */
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { HubClient, HubRequestError } from '../client.ts';
import { commsHome, loginFingerprint, type ClientConfig } from '../config.ts';

const valid = /^comms_o_[\w-]{32}$/;
function keyPath(login: ClientConfig, create = false) {
  const dir = join(commsHome(), 'owner');
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077))))) {
    throw new Error('Task owner directory must be private to this account.');
  }
  return join(dir, loginFingerprint(login) + '.key');
}

export function taskOwner(login: ClientConfig) {
  const path = keyPath(login);
  if (!lstatSync(path, { throwIfNoEntry: false })) return null;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 ||
        (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) throw new Error('Unsafe task key permissions.');
    const token = readFileSync(fd, 'utf8');
    if (!valid.test(token)) throw new Error('Invalid task owner key.');
    return Object.assign(new HubClient({ url: login.url, token }), {
      keyTag: createHash('sha256').update(token).digest('hex'),
    });
  } finally { closeSync(fd); }
}

/** Only an explicit local enable action is allowed to enroll this device. */
export async function enableTasks(login: ClientConfig) {
  const path = keyPath(login, true);
  const prior = taskOwner(login);
  if (prior) {
    try { await prior.ownerTasks({ limit: 1 }); return; }
    catch (err) {
      if (!(err instanceof HubRequestError && err.status === 401)) throw err;
      // After an admin reset keep the obsolete file out of the new key's way.
      renameSync(path, path + '.obsolete-' + randomUUID());
    }
  }
  try {
    const { ownerKey } = await new HubClient(login).claimOwnerKey();
    if (!valid.test(ownerKey)) throw new Error('Invalid owner key from hub.');
    writeFileSync(path, ownerKey, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err instanceof HubRequestError && err.status === 409) {
      throw new Error('Another device already claimed your approval key. If you did not do this, ask the hub administrator to replace your login and clear the task key before trying again.');
    }
    throw err;
  }
}
