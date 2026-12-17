import { z } from 'zod';
import type { DecisionList } from '../decisions.ts';
import { AnswerDecisionRequestSchema, HandleSchema, PolicySchema, SessionPolicyOverridesSchema, TellRequestSchema, WorkspaceNameSchema } from '../protocol.ts';
import type { CreateInviteResponse, Invite, Policy, PolicyResponse, Session, Tell } from '../protocol.ts';
import type { RoutingData } from '../routing-controls.ts';
import type { ServiceStatus } from './service.ts';
import { AGENTS } from './agents.ts';
import { TaskActionSchema, type TaskBoard, type TaskGrant } from '../tasks/controls.ts';
import type { Task } from '../protocol.ts';

const agent = z.enum(AGENTS);
const toggle = z.boolean();
const sessionId = z.string().max(120).regex(/^s_[\w-]+$/);
const tellId = z.string().max(120).regex(/^t_[\w-]+$/);
const reviewedDecision = {
  id: z.string().regex(/^m_[\w-]{1,118}$/),
  proof: z.string().regex(/^[a-f0-9]{64}$/),
};
export const ActionSchema = z.discriminatedUnion('type', [
  ...TaskActionSchema.options,
  z.strictObject({ type: z.literal('decisions') }),
  AnswerDecisionRequestSchema.extend({ type: z.literal('answerDecision'), ...reviewedDecision }),
  z.strictObject({ type: z.literal('declineDecision'), ...reviewedDecision }),
  z.strictObject({ type: z.literal('status') }),
  z.strictObject({ type: z.literal('overview') }),
  z.strictObject({ type: z.literal('service') }),
  z.strictObject({ type: z.literal('background'), enabled: toggle, expectedSince: z.string().max(40).nullable() }),
  z.strictObject({ type: z.literal('login'), enabled: toggle }),
  z.strictObject({ type: z.literal('routing') }),
  z.strictObject({ type: z.literal('fallback'), session: sessionId.nullable(), expectedId: sessionId.nullable() }),
  z.strictObject({ type: z.literal('assign'), id: tellId, session: sessionId }),
  z.strictObject({ type: z.literal('dismiss'), id: tellId }),
  TellRequestSchema.omit({ from: true }).extend({ type: z.literal('tell') })
    .refine(v => v.decisionTtlSeconds === undefined || v.kind === 'decision', 'Only a decision accepts decisionTtlSeconds.'),
  z.strictObject({ type: z.literal('create'), workspace: WorkspaceNameSchema, user: HandleSchema, network: toggle, shareWork: toggle }),
  z.strictObject({ type: z.literal('join'), link: z.string().max(2048), user: HandleSchema, workspace: WorkspaceNameSchema.optional() }),
  z.strictObject({ type: z.literal('switch'), workspace: WorkspaceNameSchema }),
  z.strictObject({ type: z.literal('start'), network: toggle }),
  z.strictObject({ type: z.literal('stop') }),
  z.strictObject({ type: z.literal('invite'), name: HandleSchema.optional(), expiresInSeconds: z.number().int().min(60).max(2592000) }),
  z.strictObject({ type: z.literal('revoke'), id: z.string().min(1).max(120) }),
  z.strictObject({ type: z.literal('policy'), policy: PolicySchema, expected: PolicySchema }),
  z.strictObject({ type: z.literal('sessionPolicy'), id: sessionId, overrides: SessionPolicyOverridesSchema,
    expected: SessionPolicyOverridesSchema, expectedDefaults: PolicySchema.optional() }),
  z.strictObject({ type: z.literal('share'), enabled: toggle }),
  z.strictObject({ type: z.literal('device'), key: z.enum(['shareWork', 'autoAnswer']), enabled: toggle }),
  z.strictObject({ type: z.literal('integration'), agent, install: toggle }),
]);

export type Action = z.infer<typeof ActionSchema>;
export type Agent = z.infer<typeof agent>;
export type Check = { id: string; status: 'ok' | 'warn' | 'fail'; message: string; fix?: string };
export type BackgroundStatus = Pick<ServiceStatus,
  'running' | 'state' | 'checkedAt' | 'retryAt' | 'workspace' | 'login' | 'pending' | 'tasks' | 'since'>;
export interface DesktopState {
  service?: BackgroundStatus;
  revision: string;
  active: string | null;
  workspaces: { name: string; url: string }[];
  user: string;
  owner: boolean;
  url: string;
  hosted: boolean;
  online: boolean;
  stopped: boolean;
  network: boolean;
  addresses: string[];
  shareWork: boolean;
  agents: Record<Agent, { state: 'ours' | 'other' | 'none' | 'error'; scope: 'user' | 'project' | null; needsHook?: boolean }>;
  device: { shareWork: boolean; autoAnswer: boolean; env: {shareWork?: boolean; autoAnswer?: boolean} };
  policy: Policy | null;
  overrides?: PolicyResponse['overrides'];
  sessions: Session[];
  recent?: Tell[];
  invites: Invite[];
  checks: Check[];
  error?: string;
}
export interface Result { state: DesktopState; invite?: CreateInviteResponse; notice?: string }
export type Overview = PolicyResponse & Pick<DesktopState, 'sessions' | 'recent'>;
export type ResponseData = Result | { decisions: DecisionList } | { closing: true } | { service: BackgroundStatus; revision: string } | { overview: Overview } | { routing: RoutingData } | { tell: Tell } | { changed: true } | { tasks: TaskBoard } | { grants: TaskGrant[] } | { task: Task };
export type RequestAction = (action: Action, revision: string) => Promise<ResponseData>;
