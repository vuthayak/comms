/** Only the local terminal prompt supplies paths. Proposals never get to pick files. */
import fs, { constants, type BigIntStats } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { commsHome, configPath } from '../config.ts';
import { containsCredential, credentialName } from './credentials.ts';
import { SnapshotSchema, type Snapshot } from './runner.ts';

const segment = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,119}$/;
const device = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const privateDir = /^(?:\.ssh|\.aws|\.gnupg|\.comms|\.kube|\.azure|\.docker)$/i;

function canonical(path: string) {
  return (fs.existsSync(path) ? fs.realpathSync.native(path) : resolve(path)).toLowerCase();
}

// macOS can reject symlinks in *every* component at open time. Node exposes
// only O_NOFOLLOW, which protects the leaf on other Unix systems.
const noFollow = process.platform === 'darwin' ? 0x20000000 /* O_NOFOLLOW_ANY */ : constants.O_NOFOLLOW;

function checkFile(actual: BigIntStats, expected: BigIntStats) {
  if (!actual.isFile() || actual.nlink !== 1n || actual.dev !== expected.dev || actual.ino !== expected.ino ||
      actual.size !== expected.size || actual.mtimeNs !== expected.mtimeNs || actual.ctimeNs !== expected.ctimeNs) {
    throw new Error('Selected file changed or is linked. Choose a plain file.');
  }
}

function readText(root: string, parts: string[], remaining: number) {
  let path = root;
  for (const part of parts.slice(0, -1)) {
    path = join(path, part);
    if (!fs.lstatSync(path).isDirectory()) throw new Error('Choose files under real directories without links.');
  }
  path = join(path, parts.at(-1)!);
  const before = fs.lstatSync(path, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n) throw new Error('Choose a regular file without links.');
  if (before.size < 1 || before.size > remaining) throw new Error('Choose nonempty text files totaling at most 48,000 bytes.');
  const fd = fs.openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | noFollow);
  try {
    checkFile(fs.fstatSync(fd, { bigint: true }), before);
    // On Linux also check the path of the opened descriptor itself, in case
    // a parent directory was swapped between lstat and open.
    if (fs.realpathSync.native(path) !== path ||
        (process.platform === 'linux' && fs.readlinkSync('/proc/self/fd/' + fd) !== path)) {
      throw new Error('Select the exact path without aliases.');
    }
    // Include an EOF probe. Never follow a growing file past the byte budget.
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let count = 0;
    while (count < bytes.length) {
      const n = fs.readSync(fd, bytes, { offset: count, length: bytes.length - count, position: count });
      if (!n) break;
      count += n;
    }
    if (count !== bytes.length - 1) throw new Error('Selected file changed while reading.');
    checkFile(fs.fstatSync(fd, { bigint: true }), before);
    checkFile(fs.lstatSync(path, { bigint: true }), before);
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, count));
    if (containsCredential(text)) {
      throw new Error('Remove credentials before selecting this file.');
    }
    return { text, count };
  } finally { fs.closeSync(fd); }
}

export function selectSnapshots(root: string, paths: string[]): Snapshot {
  if (!paths.length || paths.length > 8) throw new Error('Choose between one and eight files.');
  if (!fs.lstatSync(root).isDirectory()) throw new Error('Select from a real directory.');
  const base = fs.realpathSync.native(root);
  const home = canonical(commsHome()), config = canonical(configPath());
  const names = new Set<string>();
  const selections = paths.map(path => {
    const parts = path.split('/');
    if (path.length > 512 || parts.some(p => !segment.test(p) || p.endsWith('.') || device.test(p))) {
      throw new Error('Use simple relative paths separated by / without spaces or hidden files.');
    }
    const name = parts.at(-1)!;
    if (names.has(name.toLowerCase())) throw new Error('Choose files with distinct filenames.');
    names.add(name.toLowerCase());
    const full = join(base, ...parts).toLowerCase();
    if (credentialName(name) || full === config ||
        full.startsWith(home + sep) || full.split(sep).some(s => privateDir.test(s))) {
      throw new Error('Choose source files outside credential and Comms settings locations.');
    }
    return { name, parts };
  });
  let remaining = 48000;
  const files = selections.map(({ name, parts }) => {
    const { text, count } = readText(base, parts, remaining);
    remaining -= count;
    return { name, text };
  });
  const checked = SnapshotSchema.safeParse(files);
  if (!checked.success) throw new Error('Use nonempty UTF-8 text without hidden controls.');
  return checked.data;
}
