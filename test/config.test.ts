import { linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  autoAnswerAllowed, configPath, DEFAULT_URL, loadConfig, loginFingerprint, normalizeHubUrl, readConfigFile, saveConfig, shareWorkAllowed,
} from '../src/config.ts';

let env: { COMMS_HOME: string };
let path: string;
const login = { url: 'https://hub.test/team', token: 'private-token' };

beforeEach(() => {
  env = { COMMS_HOME: mkdtempSync(join(tmpdir(), 'comms-config-')) };
  path = configPath(env);
});
afterEach(() => rmSync(env.COMMS_HOME, { recursive: true, force: true }));

it('supports environment credentials and only reuses a saved token for the same hub', () => {
  expect(readConfigFile(env)).toEqual({});
  expect(loadConfig(env)).toBeNull();
  expect(loadConfig({ ...env, COMMS_TOKEN: 'first' })).toEqual({ url: DEFAULT_URL, token: 'first' });
  saveConfig(login, env);
  expect(loadConfig({ ...env, COMMS_URL: 'https://HUB.test:443/team/' })).toEqual(login);
  for (const url of ['http://hub.test/team', 'https://elsewhere.test', 'https://hub.test/other', 'https://hub.test:8443/team']) {
    expect(() => loadConfig({ ...env, COMMS_URL: url })).toThrow('COMMS_TOKEN');
    expect(loadConfig({ ...env, COMMS_URL: url, COMMS_TOKEN: 'second' })).toEqual({ url, token: 'second' });
  }
  expect(loadConfig(env)).toEqual(login);
});

it('never follows a changed remote hub with a token-only override', () => {
  const tokenOnly = { ...env, COMMS_TOKEN: login.token };
  saveConfig(login, env);
  expect(loadConfig(tokenOnly)).toEqual(login);
  saveConfig({ url: 'https://other.test', token: 'other-login' }, env);
  expect(() => loadConfig(tokenOnly)).toThrow(/^(?!.*private-token).*COMMS_URL/);
  expect(loadConfig({ ...tokenOnly, COMMS_URL: login.url })).toEqual(login);
  writeFileSync(path, JSON.stringify({ url: login.url }));
  expect(() => loadConfig(tokenOnly)).toThrow('COMMS_URL');
  writeFileSync(path, JSON.stringify({ url: DEFAULT_URL }));
  expect(loadConfig(tokenOnly)).toEqual({ ...login, url: DEFAULT_URL });
});

it('checks both parts of a Codex login without using the fingerprint as credentials', () => {
  const pinned = { ...env, COMMS_CODEX_LOGIN: loginFingerprint(login) };
  expect(() => loadConfig(pinned)).toThrow('restart comms codex');
  const explicit = { ...pinned, COMMS_URL: login.url + '/', COMMS_TOKEN: login.token };
  expect(loadConfig(explicit)).toEqual(login);
  saveConfig(login, env, 'initial');
  expect(loadConfig(pinned)).toEqual(login);
  for (const change of [{ url: 'https://other.test' }, { token: 'another-user' }]) {
    saveConfig({ ...login, ...change }, env, 'other');
    expect(() => loadConfig(pinned)).toThrow(/^(?!.*private-token|.*another-user).*restart comms codex/);
    expect(loadConfig(explicit)).toEqual(login);
  }
});

it('rejects unsafe URLs and invalid headers before constructing a request', () => {
  for (const raw of ['file:///tmp/config', 'https://me:password@hub.test', 'https://hub.test/?', 'https://hub.test/#', 'http://hu\nb.test']) {
    expect(() => normalizeHubUrl(raw)).toThrow('HTTP(S)');
    expect(() => loadConfig({ ...env, COMMS_URL: raw, COMMS_TOKEN: 't' })).toThrow('HTTP(S)');
  }
  expect(() => loadConfig({ ...env, COMMS_TOKEN: 'private-token\0' })).toThrow(/^Invalid comms token\.$/);
});

it('honors either opt-out and keeps both on disk across atomic owner-only credential replacement', () => {
  expect(shareWorkAllowed(env)).toBe(true);
  expect(autoAnswerAllowed(env)).toBe(true);
  for (const off of ['0', ' false ', 'OFF', 'no']) {
    expect(shareWorkAllowed({ ...env, COMMS_SHARE_WORK: off })).toBe(false);
    expect(autoAnswerAllowed({ ...env, COMMS_AUTO_ANSWER: off })).toBe(false);
  }
  const settings = { autoAnswer: false, shareWork: false };
  const old = JSON.stringify(settings);
  writeFileSync(path, old, { mode: 0o644 });
  const alias = join(env.COMMS_HOME, 'original');
  linkSync(path, alias);
  expect(saveConfig(login, env)).toBe(path);
  expect(readFileSync(alias, 'utf8')).toBe(old);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readConfigFile(env)).toEqual({ ...settings, ...login });
  expect(shareWorkAllowed({ ...env, COMMS_SHARE_WORK: '1' })).toBe(false);
  expect(autoAnswerAllowed({ ...env, COMMS_AUTO_ANSWER: 'on' })).toBe(false);
  expect(readdirSync(env.COMMS_HOME).sort()).toEqual(['config.json', 'original']);
});

it('never replaces invalid settings or includes their contents in an error', () => {
  for (const text of ['private-token', 'null', '[]', '{"autoAnswer":"false"}', '{"shareWork":0}', '{"token":{}}']) {
    writeFileSync(path, text);
    expect(shareWorkAllowed(env)).toBe(false);
    expect(autoAnswerAllowed(env)).toBe(false);
    expect(() => loadConfig(env)).toThrow(/settings/);
    expect(() => saveConfig(login, env)).toThrow(/^(?!.*private-token).*settings/);
    expect(readFileSync(path, 'utf8')).toBe(text);
  }
});

it.skipIf(process.platform === 'win32')('refuses linked config files, including dangling links', () => {
  const target = join(env.COMMS_HOME, 'other');
  symlinkSync(target, path);
  expect(() => saveConfig(login, env)).toThrow('non-regular');
  writeFileSync(target, '{}');
  expect(() => readConfigFile(env)).toThrow('non-regular');
  expect(() => saveConfig(login, env)).toThrow('non-regular');
  expect(readFileSync(target, 'utf8')).toBe('{}');
  expect(autoAnswerAllowed(env)).toBe(false);
  expect(shareWorkAllowed(env)).toBe(false);
});
