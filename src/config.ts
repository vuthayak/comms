/**
 * Where a client finds its hub: the COMMS_URL and COMMS_TOKEN environment
 * variables, else ~/.comms/config.json. The MCP server, the CLI and the
 * adapters all read it through here.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { HubClient } from './client.ts';

export const DEFAULT_PORT = 4477;
export const DEFAULT_URL = `http://127.0.0.1:${DEFAULT_PORT}`;

export interface ClientConfig {
  url: string;
  token: string;
}

type Env = Record<string, string | undefined>;

/** The directory comms keeps its files in: $COMMS_HOME, else ~/.comms. */
export function commsHome(env: Env = process.env): string {
  return env.COMMS_HOME || join(homedir(), '.comms');
}

export function configPath(env: Env = process.env): string {
  return env.COMMS_CONFIG || join(commsHome(env), 'config.json');
}

/** What the config file holds; empty when there is none or it cannot be read. */
export function readConfigFile(env: Env = process.env): Partial<ClientConfig> {
  const path = configPath(env);
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<ClientConfig>;
    return {
      url: typeof parsed.url === 'string' ? parsed.url : undefined,
      token: typeof parsed.token === 'string' ? parsed.token : undefined,
    };
  } catch {
    return {};
  }
}

/** Environment first, then the config file. Null when no token is set anywhere. */
export function loadConfig(env: Env = process.env): ClientConfig | null {
  const file = readConfigFile(env);
  const token = env.COMMS_TOKEN || file.token;
  if (!token) return null;
  return { url: env.COMMS_URL || file.url || DEFAULT_URL, token };
}

/** Writes the config file, readable by its owner only. */
export function saveConfig(config: ClientConfig, env: Env = process.env): string {
  const path = configPath(env);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

export const NOT_CONFIGURED =
  'comms is not set up here. Ask your hub admin for a token, then run `comms login --url <hub url> --token <token>`, ' +
  'or set COMMS_URL and COMMS_TOKEN.';

/** A client for the configured hub. Throws with setup instructions when nothing is configured. */
export function clientFromConfig(env: Env = process.env): HubClient {
  const config = loadConfig(env);
  if (!config) throw new Error(NOT_CONFIGURED);
  return new HubClient(config);
}
