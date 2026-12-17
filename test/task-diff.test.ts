import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { draftResult, SnapshotSchema, type Draft } from '../src/tasks/runner.ts';

const draft = (text: string): Draft => ({
  kind: 'patch', engine: 'codex', instructions: 'Update the example', files: [{ name: 'example.ts', text }],
});
const edit = (before: string, after: string, name = 'example.ts') => ({ name, before, after });
const answer = (...changes: ReturnType<typeof edit>[]) => JSON.stringify({ summary: 'Update the example', changes });

it('shows one line of context, handles shifted offsets and omits unrelated content even inside a replacement', () => {
  const old = 'first\ncontext\nprivate\nmore\nlast';
  const result = draftResult(draft('private\nstart\n' + old + '\nend\nprivate\n'),
    answer(edit(old, 'first\ninserted\ncontext\nprivate\nmore\nchanged')));
  expect(result.patch).toBe([
    '--- a/example.ts', '+++ b/example.ts',
    '@@ -3,2 +3,3 @@', ' first', '+inserted', ' context',
    '@@ -6,3 +7,3 @@', ' more', '-last', '+changed', ' end', '',
  ].join('\n'));
});

it('produces a Git-applicable draft across multiple files with CRLF, deletion, adjacent edits and missing final newlines', () => {
  const input = draft('a\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng\r\nh');
  input.files.push({ name: 'other.ts', text: 'abc xyz\nend\n' });
  const raw = answer(edit('h', 'z\r\n'), edit('b\r\n', ''), edit('c', 'changed'),
    edit('xyz', 'more', 'other.ts'), edit('abc', 'def', 'other.ts'), edit('end\n', 'end', 'other.ts'));
  const result = draftResult(input, raw);
  expect(result.patch).toContain('\\ No newline at end of file');
  const cwd = mkdtempSync(join(tmpdir(), 'comms-diff-'));
  try {
    for (const file of input.files) writeFileSync(join(cwd, file.name), file.text);
    execFileSync('git', ['apply', '--no-index', '--whitespace=nowarn', '-'], {
      cwd, input: result.patch!, stdio: 'pipe',
      env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1' },
    });
    expect(readFileSync(join(cwd, 'example.ts'), 'utf8')).toBe('a\r\nchanged\r\nd\r\ne\r\nf\r\ng\r\nz\r\n');
    expect(readFileSync(join(cwd, 'other.ts'), 'utf8')).toBe('def more\nend');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it('rejects missing, ambiguous, overlapping, empty and out-of-scope edits', () => {
  const file = draft('abc abc xyz\n');
  for (const changes of [
    [edit('absent', 'x')], [edit('abc', 'x')], [edit('xy', 'X'), edit('yz', 'Y')],
    [edit('xyz', 'xyz')], [edit('abc abc xyz', '')], [edit('xyz', 'x', 'other.ts')], [edit('xyz', 'x', '../other.ts')],
  ]) expect(() => draftResult(file, answer(...changes))).toThrow();
});

it('rejects controls in snapshots, raw text, escaped JSON strings and text assembled from individually valid pieces', () => {
  for (const hidden of ['\u001b', '\r', '\u009b', '\u202e', '\u2067', '\u061c', '\ud800']) {
    expect(SnapshotSchema.safeParse(draft('before' + hidden + 'after').files).success).toBe(false);
    const file = draft('before');
    expect(() => draftResult({ ...file, kind: 'review' }, hidden + 'ok')).toThrow();
    for (const key of ['summary', 'name', 'before', 'after']) {
      const data = JSON.parse(answer(edit('before', 'after')));
      if (key === 'summary') data.summary += hidden;
      else data.changes[0][key] += hidden;
      const escaped = JSON.stringify(data).replace(hidden, '\\u' + hidden.charCodeAt(0).toString(16).padStart(4, '0'));
      expect(() => draftResult(file, escaped)).toThrow();
    }
  }
  expect(() => draftResult(draft('abc\r\nend'), answer(edit('\n', 'x')))).toThrow();
});

it('bounds comparison work and validates the snapshot byte budget and unique file names', () => {
  expect(() => draftResult(draft('before'), answer(edit('before', 'x\n'.repeat(4096))))).toThrow('too large');
  expect(SnapshotSchema.safeParse(draft('界'.repeat(16001)).files).success).toBe(false);
  expect(SnapshotSchema.safeParse([...draft('ok').files, { name: 'EXAMPLE.ts', text: 'also' }]).success).toBe(false);
});
