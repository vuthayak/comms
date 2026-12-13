/**
 * The hub's own commands, run on the machine that hosts it:
 *
 *   serve [--port 4477] [--host 127.0.0.1] [--data <dir>]
 *   user add <name> [--display "Full Name"]
 *   user list
 *   user token <name>      issue a new token; the old one stops working
 *   user remove <name>
 *
 * The user commands work on the database directly, so they need access to the
 * data directory, not a token. `comms hub …` in the CLI calls runHub.
 */
import { networkInterfaces } from 'node:os';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { HandleSchema } from '../protocol.ts';
import { adminTokenPath, hubDataDir, openStore, startHub } from './server.ts';

const USAGE = `Usage:
  comms hub serve [--port <n>] [--host <address>] [--data <dir>]
  comms hub user add <name> [--display <full name>] [--data <dir>]
  comms hub user list [--data <dir>]
  comms hub user token <name> [--data <dir>]
  comms hub user remove <name> [--data <dir>]`;

export interface HubIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

const stdio: HubIo = { out: (l) => console.log(l), err: (l) => console.error(l) };

/** Runs a hub command. Resolves with the exit code; `serve` resolves only when the hub stops. */
export async function runHub(argv: string[], io: HubIo = stdio): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        port: { type: 'string' },
        host: { type: 'string' },
        data: { type: 'string' },
        display: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    io.err((err as Error).message);
    io.err(USAGE);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, sub, name] = positionals;
  const dataDir = values.data ?? hubDataDir();

  if (values.help || !command) {
    io.out(USAGE);
    return values.help ? 0 : 2;
  }

  if (command === 'serve') {
    const port = values.port === undefined ? undefined : Number(values.port);
    if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
      io.err('--port must be a number from 0 to 65535');
      return 2;
    }
    let hub;
    try {
      hub = await startHub({ dataDir, port, host: values.host });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      io.err(code === 'EADDRINUSE' ? `port ${port ?? 4477} is already in use; pass --port` : `could not start the hub: ${(err as Error).message}`);
      return 1;
    }
    const everywhere = hub.host === '0.0.0.0' || hub.host === '::';
    if (everywhere) {
      // "0.0.0.0" is not an address anyone can type in. Print the ones other machines can reach.
      io.out(`comms hub listening on port ${hub.port}, reachable from other machines at:`);
      const addresses = reachableAddresses();
      for (const address of addresses) io.out(`  http://${address}:${hub.port}`);
      if (addresses.length === 0) io.out('  (this machine has no network address right now)');
      io.out(`People connect with: comms login --url <one of the above> --token-stdin`);
    } else {
      io.out(`comms hub listening on ${hub.url}`);
      if (['127.0.0.1', 'localhost', '::1'].includes(hub.host)) {
        io.out('only this machine can reach it. For other machines: comms hub serve --host 0.0.0.0');
      }
    }
    io.out(`data: ${hub.dataDir}`);
    if (hub.adminTokenCreated) io.out(`admin token created at ${adminTokenPath(hub.dataDir)}`);
    io.out('Open the hub address in a browser to manage sessions, messages and users.');
    if (hub.store.listUsers().length === 0) io.out('No users yet. Sign in with the admin token and choose Add user, or run comms hub user add <name>.');
    if (hub.host !== '127.0.0.1' && hub.host !== 'localhost' && hub.host !== '::1') {
      io.out('tokens and messages travel unencrypted over plain http: use it on a private network or VPN,');
      io.out('or put TLS in front of the hub');
    }
    await new Promise<void>((resolve) => {
      const stop = () => resolve();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
    await hub.close();
    return 0;
  }

  if (command === 'user') {
    const store = openStore(dataDir);
    try {
      if (sub === 'list') {
        const users = store.listUsers();
        if (users.length === 0) io.out('no users');
        for (const u of users) io.out(u.displayName ? `${u.name}\t${u.displayName}` : u.name);
        return 0;
      }
      if (!name || !['add', 'token', 'remove'].includes(sub ?? '')) {
        io.err(USAGE);
        return 2;
      }
      if (sub === 'add') {
        const handle = HandleSchema.safeParse(name);
        if (!handle.success) {
          io.err(`"${name}" is not a valid user name: ${handle.error.issues[0]?.message}`);
          return 2;
        }
        const created = store.createUser(name, values.display ?? null);
        if (!created) {
          io.err(`the name "${name}" is in use or was used before; names are not given out twice.`);
          io.err(`For a new token for a current user: comms hub user token ${name}`);
          return 1;
        }
        io.out(`added ${name}. Their token, shown only now:`);
        io.out(created.token);
        return 0;
      }
      if (sub === 'token') {
        const token = store.rotateToken(name);
        if (!token) {
          io.err(`no user "${name}"`);
          return 1;
        }
        io.out(`new token for ${name}, shown only now. The old one no longer works.`);
        io.out(token);
        return 0;
      }
      if (!store.revokeUser(name)) {
        io.err(`no user "${name}"`);
        return 1;
      }
      io.out(`removed ${name}. Their token no longer works; their messages stay in the log.`);
      return 0;
    } finally {
      store.close();
    }
  }

  io.err(`unknown command "${command}"`);
  io.err(USAGE);
  return 2;
}

/** This machine's IPv4 addresses on its network interfaces, loopback left out. */
export function reachableAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flatMap((list) => list ?? [])
    .filter((entry) => entry.family === 'IPv4' && !entry.internal)
    .map((entry) => entry.address);
}

const invoked = process.argv[1] ? realpathSync(process.argv[1]) : '';
if (invoked === fileURLToPath(import.meta.url)) {
  process.exitCode = await runHub(process.argv.slice(2));
}
