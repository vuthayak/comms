import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionSchema } from '../src/cli/desktop-protocol.ts';
import { generate } from '../src/tasks/runner.ts';
import { selectSnapshots } from '../src/tasks/selection.ts';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), 'comms-selection-'));
  vi.stubEnv('COMMS_HOME', join(root, 'private'));
  vi.stubEnv('COMMS_CONFIG', join(root, 'local', 'settings.json'));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function put(path: string, content: string | Buffer = 'source') {
  const target = join(root, path);
  fs.mkdirSync(dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

describe('desktop file selection', () => {
  const action = (name: string, text: string) => ({
    type: 'runTask', id: 'k_review', session: 's_api', expectedRevision: 1, instructions: 'Review auth changes',
    binding: 'local', proof: 'test', engine: 'codex', remember: true, files: [{ name, text }],
  });

  it('keeps ordinary auth source files and short example tokens usable', () => {
    const draft = action('auth.ts', 'const examples = ["comms_o_example", "comms_u_<token>", "ci_placeholder"];');
    expect(ActionSchema.parse(draft)).toEqual(draft);
  });

  it('rejects credential filenames and embedded credentials before accepting a run', () => {
    for (const name of ['a'.repeat(64) + '.key', 'service.key', 'auth.json', 'credentials.yml', 'private.pem', 'ID_RSA']) {
      expect(ActionSchema.safeParse(action(name, 'example')).success).toBe(false);
    }
    for (const secret of ['comms_u_', 'comms_o_', 'comms_a_'].map(prefix => prefix + 'a_-A'.repeat(8))
      .concat(['ci_' + 'Z'.repeat(43), '-----BEGIN PRIVATE KEY-----', '-----BEGIN OPENSSH PRIVATE KEY-----'])) {
      const input = action('config.ts', 'const example = "' + secret + '";');
      const result = ActionSchema.safeParse(input);
      expect(result.success).toBe(false);
      expect(result.error?.message).not.toContain(secret);
    }
  });

  it('also checks files passed to the runner without a desktop request', async () => {
    const files = action('settings.ts', 'comms_o_' + 'x'.repeat(32)).files;
    await expect(generate({ engine: 'codex', kind: 'review', instructions: 'Review', files }, AbortSignal.abort()))
      .rejects.toThrow('Invalid or sensitive draft files.');
  });
});

describe('terminal file selection', () => {
  it('captures only the chosen basenames and exact text, in order, independent of later edits', () => {
    const text = 'const name = "Māia"\r\n\t// 文\n';
    put('src/auth.ts', text);
    put('src/other.ts');
    put('test/auth.test.ts', 'tests');
    const files = selectSnapshots(root, ['test/auth.test.ts', 'src/auth.ts']);
    put('src/auth.ts', 'changed');
    expect(files).toEqual([{ name: 'auth.test.ts', text: 'tests' }, { name: 'auth.ts', text }]);
  });

  it('rejects unsafe path syntax, hidden files, devices and duplicate basenames before reading', () => {
    put('src/main.ts');
    put('test/MAIN.ts');
    const read = vi.spyOn(fs, 'openSync');
    for (const path of ['', 'src/../main.ts', '../main.ts', './main.ts', '.env', '.git/config', 'src//main.ts',
      'src/', '/main.ts', 'C:/main.ts', 'src\\main.ts', 'main.ts:stream', 'src/*.ts', 'src/main.ts\n',
      'dir name/a.ts', 'aux.txt', 'nul', 'COM1.js', 'file.', 'a\u202ets', 'api.ts\0', 'a'.repeat(121)]) {
      expect(() => selectSnapshots(root, [path])).toThrow(/relative paths/);
    }
    expect(() => selectSnapshots(root, ['src/main.ts', 'test/MAIN.ts'])).toThrow(/distinct/);
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses directories, missing files, hard links and a non-directory root', () => {
    const file = put('src/main.ts');
    fs.linkSync(file, join(root, 'alias.ts'));
    for (const path of ['src', 'missing', 'alias.ts', 'src/main.ts']) {
      expect(() => selectSnapshots(root, [path])).toThrow();
    }
    expect(() => selectSnapshots(file, ['name.ts'])).toThrow();
  });

  it.skipIf(process.platform === 'win32')('refuses file and parent symlinks even when pointing inside the root', () => {
    const path = put('src/main.ts');
    fs.symlinkSync(path, join(root, 'leaf.ts'));
    fs.symlinkSync(dirname(path), join(root, 'alias'));
    expect(() => selectSnapshots(root, ['leaf.ts'])).toThrow(/links/);
    expect(() => selectSnapshots(root, ['alias/main.ts'])).toThrow(/links/);
    expect(() => selectSnapshots(join(root, 'alias'), ['main.ts'])).toThrow(/real directory/);
  });

  it('limits count, individual and cumulative UTF-8 bytes including files on the boundary', () => {
    const paths = Array.from({ length: 9 }, (_, i) => String(i) + '.ts');
    for (const path of paths) put(path, '文'.repeat(2000));
    expect(selectSnapshots(root, paths.slice(0, 8))).toHaveLength(8);
    expect(() => selectSnapshots(root, [])).toThrow(/eight files/);
    expect(() => selectSnapshots(root, paths)).toThrow(/eight files/);
    put('full.ts', '文'.repeat(16000));
    expect(selectSnapshots(root, ['full.ts'])[0]?.text).toHaveLength(16000);
    expect(() => selectSnapshots(root, ['full.ts', '0.ts'])).toThrow(/48,000/);
    put('large.ts', 'x'.repeat(48001));
    expect(() => selectSnapshots(root, ['large.ts'])).toThrow(/48,000/);
  });

  it('rejects malformed UTF-8, empty text and controls', () => {
    for (const text of ['', '\ufeffabc', 'zzz\0', 'x\r', 'text\u202e', 'x\u001b[32m', Buffer.from([0xc0, 0x80])]) {
      put('main.ts', text);
      expect(() => selectSnapshots(root, ['main.ts'])).toThrow();
    }
  });

  it('rejects known credential files, customized Comms paths, keys and embedded tokens', () => {
    for (const path of ['id_ed25519', 'AWS/credentials', 'private/info.json', 'local/settings.json', 'SERVICE.KEY',
      'config/credentials.json', 'auth.json', 'key.pem', 'app.env.local', 'secrets.yaml']) {
      put(path);
      expect(() => selectSnapshots(root, [path])).toThrow(/credential/);
    }
    expect(() => selectSnapshots(join(root, 'private'), ['info.json'])).toThrow(/credential/);
    for (const value of ['comms_o_' + 'x'.repeat(32), 'ci_' + 'x'.repeat(43), '-----BEGIN OPENSSH PRIVATE KEY-----']) {
      put('src/main.ts', value);
      expect(() => selectSnapshots(root, ['src/main.ts'])).toThrow(/^Remove credentials before selecting this file\.$/);
    }
  });

  it('closes the file and refuses a short read even when metadata looks unchanged', () => {
    put('entry.ts', 'first');
    vi.spyOn(fs, 'readSync').mockReturnValueOnce(0);
    const close = vi.spyOn(fs, 'closeSync');
    expect(() => selectSnapshots(root, ['entry.ts'])).toThrow(/changed/);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('caps reads if a file grows after the initial size check', () => {
    const path = put('entry.ts', 'first');
    const read = fs.readSync;
    const lengths: number[] = [];
    vi.spyOn(fs, 'readSync').mockImplementation((fd, buffer, opts) => {
      lengths.push(opts!.length!);
      fs.appendFileSync(path, 'b'.repeat(48000));
      return read(fd, buffer, opts);
    });
    expect(() => selectSnapshots(root, ['entry.ts'])).toThrow(/changed/);
    expect(lengths).toEqual([6]);
  });

  it.skipIf(process.platform === 'win32')('refuses a replacement even when the file length is unchanged', () => {
    const path = put('entry.ts', 'first');
    const replacement = put('new.ts', 'other');
    const read = fs.readSync;
    vi.spyOn(fs, 'readSync').mockImplementationOnce((fd, buffer, opts) => {
      fs.renameSync(replacement, path);
      return read(fd, buffer, opts);
    });
    expect(() => selectSnapshots(root, ['entry.ts'])).toThrow(/changed/);
  });
});
