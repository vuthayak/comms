/**
 * Who is working on something: ranks sessions against a path, some words, and
 * a repository. Plain string matching over what sessions publish (summary,
 * branch, commit subjects, changed paths). No model, no index: a hub holds a
 * company's worth of sessions, not millions.
 */
import type { FindSessionsQuery, Session, SessionMatch } from '../protocol.ts';

/** Most matches one answer carries. */
export const FIND_LIMIT = 20;

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'who', 'what', 'working', 'work', 'on', 'is',
  'are', 'any', 'anyone', 'session', 'sessions', 'agent', 'changes', 'change', 'changing',
]);

/** Repository-relative, forward slashes, no "./" or leading "/". */
export function normalizePath(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
}

function dirOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

function words(text: string): string[] {
  return [...new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3 && !STOPWORDS.has(w)))];
}

/** "api" matches "acme/api"; "acme/api" matches only itself. Case does not matter. */
export function repoMatches(repo: string | null, wanted: string): boolean {
  if (!repo) return false;
  const a = repo.toLowerCase();
  const b = wanted.toLowerCase().replace(/\.git$/, '').replace(/\/+$/, '');
  return a === b || a.endsWith('/' + b);
}

const list = (paths: string[]) => (paths.length > 3 ? `${paths.slice(0, 3).join(', ')} and ${paths.length - 3} more` : paths.join(', '));

function fileScore(session: Session, wanted: string): { score: number; reason?: string } {
  const files = session.work?.files ?? [];
  if (!files.length) return { score: 0 };
  const path = normalizePath(wanted);
  if (!path) return { score: 0 };
  const asDir = path.replace(/\/+$/, '');

  const exact = files.filter((f) => f === path);
  if (exact.length) return { score: 10, reason: `is changing ${path}` };
  // Paths can be given relative to a subdirectory, or a session can live in a monorepo package.
  const suffix = files.filter((f) => f.endsWith('/' + path) || path.endsWith('/' + f));
  if (suffix.length) return { score: 8, reason: `is changing ${list(suffix)}` };
  const under = files.filter((f) => f.startsWith(asDir + '/'));
  if (under.length) return { score: 6, reason: `is changing ${under.length} file(s) under ${asDir}/: ${list(under)}` };
  const dir = dirOf(path);
  const near = dir ? files.filter((f) => dirOf(f) === dir) : [];
  if (near.length) return { score: 3, reason: `is changing files next to it in ${dir}/: ${list(near)}` };
  return { score: 0 };
}

function topicScore(session: Session, query: string): { score: number; reasons: string[] } {
  const wanted = words(query);
  if (!wanted.length) return { score: 0, reasons: [] };
  const fields: { name: string; weight: number; text: string }[] = [
    { name: 'summary', weight: 3, text: session.summary ?? '' },
    { name: 'commits', weight: 2, text: (session.work?.commits ?? []).join('\n') },
    { name: 'branch', weight: 2, text: session.branch ?? '' },
    { name: 'changed paths', weight: 1, text: (session.work?.files ?? []).join('\n') },
    { name: 'name', weight: 1, text: `${session.name} ${session.repo ?? ''} ${session.dir ?? ''}` },
  ];
  let score = 0;
  const hits = new Map<string, string[]>();
  for (const word of wanted) {
    let best: (typeof fields)[number] | undefined;
    for (const field of fields) {
      if (words(field.text).some((w) => w === word || (word.length >= 4 && w.startsWith(word)))) {
        if (!best || field.weight > best.weight) best = field;
      }
    }
    if (best) {
      score += best.weight;
      hits.set(best.name, [...(hits.get(best.name) ?? []), word]);
    }
  }
  const reasons = [...hits].map(([field, ws]) => `${field} mention${ws.length > 1 ? '' : 's'} ${ws.map((w) => `"${w}"`).join(', ')}`);
  return { score, reasons };
}

/**
 * Sessions ranked for the query, best first, ties broken by online first.
 * `repo` only narrows; `file` and `q` each add to a session's score, and a
 * session that matches neither is left out. With only `repo`, every session
 * in that repository matches.
 */
export function findSessions(sessions: Session[], query: FindSessionsQuery): SessionMatch[] {
  const matches: SessionMatch[] = [];
  for (const session of sessions) {
    if (query.exclude && (session.id === query.exclude || session.name === query.exclude)) continue;
    if (query.repo && !repoMatches(session.repo, query.repo)) continue;
    let score = 0;
    const reasons: string[] = [];
    if (query.file) {
      const f = fileScore(session, query.file);
      score += f.score;
      if (f.reason) reasons.push(f.reason);
    }
    if (query.q) {
      const t = topicScore(session, query.q);
      score += t.score;
      reasons.push(...t.reasons);
    }
    if (!query.file && !query.q && query.repo) {
      score = 1;
      reasons.push(`works in ${session.repo}`);
    }
    if (score > 0) matches.push({ session, score, reasons });
  }
  return matches
    .sort((a, b) => b.score - a.score || (a.session.status === b.session.status ? 0 : a.session.status === 'online' ? -1 : 1))
    .slice(0, FIND_LIMIT);
}
