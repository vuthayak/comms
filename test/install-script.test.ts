import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../scripts/install.sh', import.meta.url));

let work: string;
let bin: string;
let log: string;
let server: Server;
let base: string;
let requests: string[];

function archive(version: string) {
  return Buffer.from('fake comms ' + version);
}

function digest(version: string) {
  return createHash('sha256').update(archive(version)).digest('hex');
}

async function listen() {
  requests = [];
  server = createServer((req, res) => {
    const url = req.url ?? '';
    requests.push(url);
    const file = url.match(/^\/download\/(v[^/]+)\/comms-([^/]+)\.tgz$/);
    const sums = url.match(/^\/download\/(v[^/]+)\/SHA256SUMS$/);
    if (url === '/latest') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ tag_name: 'v9.9.9' }));
    } else if (file && file[1] !== 'v7.7.7') {
      res.writeHead(200, { 'content-type': 'application/gzip' });
      res.end(archive(file[2]!));
    } else if (sums) {
      const version = sums[1]!.slice(1);
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(digest(version) + '  comms-' + version + '.tgz\n');
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  base = 'http://127.0.0.1:' + port;
}

function run(args: string[], version = '9.9.9') {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn('sh', [script, ...args], {
      env: {
        ...process.env,
        PATH: bin + ':' + process.env.PATH,
        FAKE_NPM_LOG: log,
        FAKE_NPM_VERSION: version,
        COMMS_RELEASES_API: base + '/latest',
        COMMS_RELEASES_DOWNLOAD: base + '/download',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('install.sh timed out')); }, 15_000);
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

beforeEach(async () => {
  work = mkdtempSync(join(tmpdir(), 'comms-install-'));
  bin = join(work, 'bin');
  mkdirSync(bin);
  log = join(work, 'npm.log');
  writeFileSync(join(bin, 'npm'), [
    '#!/bin/sh',
    'printf \'%s\\n\' "$*" >> "$FAKE_NPM_LOG"',
    'printf \'#!/bin/sh\\necho %s\\n\' "$FAKE_NPM_VERSION" > "$(dirname "$0")/comms"',
    'chmod +x "$(dirname "$0")/comms"',
    '',
  ].join('\n'));
  chmodSync(join(bin, 'npm'), 0o755);
  await listen();
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(work, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('install script', () => {
  it('resolves the latest release, checks its checksum and installs the archive', async () => {
    const result = await run([]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('9.9.9');
    expect(requests).toContain('/latest');
    expect(requests).toContain('/download/v9.9.9/comms-9.9.9.tgz');
    expect(requests).toContain('/download/v9.9.9/SHA256SUMS');
    expect(readFileSync(log, 'utf8')).toMatch(/--global .*comms-9\.9\.9\.tgz/);
  });

  it('installs a pinned release without asking GitHub for the latest one', async () => {
    const result = await run(['--version', 'v8.8.8'], '8.8.8');
    expect(result.status, result.stderr).toBe(0);
    expect(requests).not.toContain('/latest');
    expect(requests).toContain('/download/v8.8.8/comms-8.8.8.tgz');
    expect(readFileSync(log, 'utf8')).toMatch(/--global .*comms-8\.8\.8\.tgz/);
  });

  it('refuses a bad version, a missing release and a checksum mismatch before installing', async () => {
    const bad = await run(['--version', '../evil']);
    expect(bad.status).toBe(2);
    expect(existsSync(log)).toBe(false);

    const missing = await run(['--version', 'v7.7.7']);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('could not download');
    expect(existsSync(log)).toBe(false);

    await new Promise<void>((resolve) => server.close(() => resolve()));
    server = createServer((req, res) => {
      const url = req.url ?? '';
      if (url.endsWith('SHA256SUMS')) {
        res.writeHead(200);
        res.end('0'.repeat(64) + '  comms-9.9.9.tgz\n');
      } else {
        res.writeHead(200);
        res.end(archive('9.9.9'));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    base = 'http://127.0.0.1:' + port;
    const mismatch = await run(['--version', 'v9.9.9']);
    expect(mismatch.status).toBe(1);
    expect(mismatch.stderr).toContain('checksum mismatch');
    expect(existsSync(log)).toBe(false);
  });

  it('prints usage and rejects unknown options', async () => {
    const help = await run(['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--version <tag>');
    expect((await run(['--bogus'])).status).toBe(2);
    expect((await run(['--version'])).status).toBe(2);
  });
});
