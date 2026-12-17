import { z } from 'zod';
import { ApproveTaskRequestSchema, CreateTaskRequestSchema, DeclineTaskRequestSchema, ReleaseTaskRequestSchema,
  type OwnerTask, type Task, type TaskKind } from '../protocol.ts';
import { SnapshotSchema, type Engine } from './runner.ts';

const id = z.string().regex(/^k_[\w-]{1,118}$/);
const proposal = CreateTaskRequestSchema.shape;
const expected = { id, expectedRevision: ApproveTaskRequestSchema.shape.expectedRevision };
export const TaskActionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('tasks'), localOnly: z.literal(true).optional() }),
  z.strictObject({ type: z.literal('enableTasks') }),
  z.strictObject({ type: z.literal('propose'), person: proposal.person, session: proposal.session, title: proposal.title,
    body: proposal.body, kind: proposal.kind, requestId: proposal.requestId, suggestedFiles: proposal.suggestedFiles })
    .refine(v => (v.person === undefined) !== (v.session === undefined), 'Choose a person or a session.'),
  z.strictObject({ type: z.literal('runTask'), ...expected, engine: z.enum(['claude', 'codex']),
    session: z.string().max(120).regex(/^s_[\w-]+$/), instructions: proposal.body, files: SnapshotSchema,
    remember: z.boolean(), proof: z.string().max(64), binding: z.string().max(64) }),
  z.strictObject({ type: z.literal('declineTask'), ...expected, reason: DeclineTaskRequestSchema.shape.reason }),
  z.strictObject({ type: z.literal('laterTask'), ...expected }),
  z.strictObject({ type: z.literal('releaseTask'), ...expected, resultHash: ReleaseTaskRequestSchema.shape.resultHash }),
  z.strictObject({ type: z.literal('cancelTask'), ...expected }),
  z.strictObject({ type: z.literal('revokeTaskGrant'), grant: z.string().max(80) }),
]);
export type TaskAction = z.infer<typeof TaskActionSchema>;
export type TaskGrant = {
  id: string; sender: string; session: string; name: string; kind: TaskKind;
  files: string[]; engine: Engine; expires: string; remaining: number;
};
export type TaskBoard = {
  enabled: boolean; keyReplaced?: boolean; incoming: OwnerTask[]; sent: Task[]; grants: TaskGrant[];
  /** Bind the exact displayed owner task to this manager process, without exposing a credential. */
  proofs: Record<string, string>;
  sessions: { id: string; name: string; agent: string; branch: string | null; repo: string | null; binding: string }[];
};
