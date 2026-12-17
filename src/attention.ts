import type { AttentionResponse } from './protocol.ts';

/** Never put network-provided words in hook context. These are local, fixed
 * sentences. Digests and counters are only for local deduplication. */
export type ReviewSignal = { tasks: boolean; pending: boolean; decisions: boolean; version: string };

export function reviewSignal(info?: AttentionResponse): ReviewSignal | undefined {
  if (!info) return;
  const tasks = Number.isSafeInteger(info.tasks) && info.tasks > 0;
  const pending = Number.isSafeInteger(info.pending) && info.pending > 0;
  const decisions = Number.isSafeInteger(info.decisions) && (info.decisions ?? 0) > 0;
  if (!tasks && !pending && !decisions) return;
  const hash = info.reviewVersion;
  if (hash !== undefined && (typeof hash !== 'string' || !/^[a-f0-9]{16}$/.test(hash))) return;
  const version = hash ?? [tasks ? info.tasks : 0, pending ? info.pending : 0, decisions ? info.decisions : 0].join('-');
  return { tasks, pending, decisions, version };
}

export function reviewHint(signal?: ReviewSignal): string {
  if (!signal || (!signal.tasks && !signal.pending && !signal.decisions)) return '';
  return [
    'Comms has something for your user to review at a natural pause.',
    signal.decisions && 'For a decision still waiting for their answer, they can run `comms decide` in their terminal.',
    signal.tasks && 'For a task decision, they can run `comms review` in their terminal.',
    signal.pending && 'For a message needing a destination, they can run `comms pending` in their terminal.',
    'Mention this briefly when convenient. Do not run these commands or decide on their behalf.',
  ].filter(Boolean).join(' ');
}
