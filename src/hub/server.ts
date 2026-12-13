/**
 * Starts the hub: opens the database in the data directory, finds or creates
 * the admin token, and serves the API.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { commsHome, DEFAULT_PORT } from '../config.ts';
import { VERSION } from '../version.ts';
import { createApp } from './app.ts';
import { newToken, Store } from './store.ts';

export const HUB_VERSION = VERSION;

export interface HubOptions {
  /** Where the database and the admin token live. Default: $COMMS_DATA_DIR, else ~/.comms/hub. */
  dataDir?: string;
  /** Default 4477. Use 0 for any free port. */
  port?: number;
  /** Address to listen on. Default 127.0.0.1, which only this machine can reach. */
  host?: string;
  /** Default: $COMMS_ADMIN_TOKEN, else the token file in the data directory, created on first start. */
  adminToken?: string;
  /** Most messages one session may send per minute. */
  sendsPerMinute?: number;
}

export interface RunningHub {
  url: string;
  port: number;
  host: string;
  dataDir: string;
  adminToken: string;
  /** True when this start created the admin token file. */
  adminTokenCreated: boolean;
  store: Store;
  close: () => Promise<void>;
}

export function hubDataDir(env: Record<string, string | undefined> = process.env): string {
  return env.COMMS_DATA_DIR || join(commsHome(env), 'hub');
}

export function adminTokenPath(dataDir: string): string {
  return join(dataDir, 'admin-token');
}

export function openStore(dataDir: string): Store {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return new Store(join(dataDir, 'hub.db'));
}

/** The admin token for a data directory, creating the file when asked and absent. */
export function resolveAdminToken(dataDir: string, create: boolean): { token: string | null; created: boolean } {
  if (process.env.COMMS_ADMIN_TOKEN) return { token: process.env.COMMS_ADMIN_TOKEN, created: false };
  const path = adminTokenPath(dataDir);
  if (existsSync(path)) return { token: readFileSync(path, 'utf8').trim(), created: false };
  if (!create) return { token: null, created: false };
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const token = newToken('a');
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return { token, created: true };
}

export async function startHub(options: HubOptions = {}): Promise<RunningHub> {
  const dataDir = options.dataDir ?? hubDataDir();
  const host = options.host ?? '127.0.0.1';
  const store = openStore(dataDir);
  const admin = options.adminToken
    ? { token: options.adminToken, created: false }
    : resolveAdminToken(dataDir, true);
  const { app } = createApp({
    store,
    adminToken: admin.token!,
    version: HUB_VERSION,
    sendsPerMinute: options.sendsPerMinute,
  });

  const { server, port } = await new Promise<{ server: ReturnType<typeof serve>; port: number }>((resolve, reject) => {
    const s = serve({ fetch: app.fetch, port: options.port ?? DEFAULT_PORT, hostname: host }, (info: AddressInfo) =>
      resolve({ server: s, port: info.port }),
    );
    s.once('error', reject);
  });

  return {
    url: `http://${host.includes(':') ? `[${host}]` : host}:${port}`,
    port,
    host,
    dataDir,
    adminToken: admin.token!,
    adminTokenCreated: admin.created,
    store,
    close: () =>
      new Promise<void>((resolve) => {
        // Open event streams would otherwise keep the server from closing.
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
        server.close(() => {
          store.close();
          resolve();
        });
      }),
  };
}
