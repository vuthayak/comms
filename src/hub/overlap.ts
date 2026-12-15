import { createHash } from 'node:crypto';
import type { Session } from '../protocol.ts';

export interface OverlapNotice {
  to: string;
  about: string;
  files: string[];
  key: string;
}

function edits(session: Session): string[] {
  // Older reporters also include committed paths and cannot distinguish them.
  return session.work?.files.slice(0, session.work.uncommittedCount ?? 0) ?? [];
}

/** Notify both sessions about newly shared, uncommitted paths in the same repository. */
export function overlapNotices(before: Session | null, after: Session, others: Session[]): OverlapNotice[] {
  if (!after.repo || after.status !== 'online') return [];
  const previous = new Set(before?.repo === after.repo ? edits(before) : []);
  const added = new Set(edits(after).filter((file) => !previous.has(file)));
  if (!added.size) return [];

  const notices: OverlapNotice[] = [];
  for (const other of others) {
    if (other.id === after.id || other.status !== 'online' || other.repo !== after.repo) continue;
    const files = [...new Set(edits(other).filter((file) => added.has(file)))].sort();
    if (!files.length) continue;
    for (const [to, about] of [[after.id, other.id], [other.id, after.id]] as const) {
      // Include the recipient so both notices can share a single system sender.
      const digest = createHash('sha256').update(JSON.stringify([to, about, after.repo, files])).digest('hex');
      notices.push({ to, about, files, key: 'overlap:' + digest });
    }
  }
  return notices;
}
