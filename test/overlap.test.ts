import { expect, it } from 'vitest';
import { overlapNotices } from '../src/hub/overlap.ts';
import type { Session } from '../src/protocol.ts';

function session(id: string, files: string[], extra?: Partial<Session>): Session {
  return {
    id, name: 'local/' + id, user: 'local', agent: 'test', repo: 'team/repo', branch: 'main',
    dir: null, host: null, summary: null, status: 'online', createdAt: '', lastSeenAt: '',
    work: { files, uncommittedCount: files.length, commits: [] }, ...extra,
  };
}

it('only reports newly overlapping edits with two stable and independent deduplication keys', () => {
  const before = session('a', ['old']);
  const after = session('a', ['z', 'a', 'old', 'only-me']);
  const peer = session('b', ['old', 'a', 'a', 'z']);
  const notices = overlapNotices(before, after, [peer]);
  expect(notices).toMatchObject([
    { to: 'a', about: 'b', files: ['a', 'z'] },
    { to: 'b', about: 'a', files: ['a', 'z'] },
  ]);
  expect(notices[0]!.key).not.toBe(notices[1]!.key);
  expect(overlapNotices(session('b', ['old']), peer, [after]).reverse()).toEqual(notices);
  expect(overlapNotices(after, after, [peer])).toEqual([]);
});

it('ignores stale, ambiguous, legacy, committed and cross-repository matches', () => {
  const self = session('one', ['src/a']);
  const others = [
    self, session('two', ['src/a'], { status: 'offline' }), session('three', ['src/a'], { repo: 'team/elsewhere' }),
    session('four', [], { work: { files: ['src/a'], commits: [] } }),
    session('five', [], { work: { files: ['other', 'src/a'], uncommittedCount: 1, commits: [] } }),
    session('six', ['src/A']), session('seven', ['src/a'], { repo: null }),
  ];
  expect(overlapNotices(null, self, others)).toEqual([]);
  expect(overlapNotices(null, { ...self, repo: null }, others)).toEqual([]);
  expect(overlapNotices(null, { ...self, work: null }, others)).toEqual([]);
});
