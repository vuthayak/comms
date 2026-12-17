import { createHash, randomUUID } from 'node:crypto';
import { CreateTaskRequestSchema, type CreateTaskRequest } from '../protocol.ts';
import type { HubClient } from '../client.ts';
import { resolvePerson } from '../hub/route.ts';

// Never try a cross-user request as an ordinary message first. Older hubs
// would deliver it to a live conversation. The hub still resolves ambiguous
// names and refuses them, including when our own name is one of the matches.
export async function ownRequest(client: HubClient, user: string, target: { person: string } | { session: string }) {
  if ('person' in target) return !!resolvePerson(target.person, [await client.me()]);
  const to = target.session;
  if (to.startsWith('@') || to === '*') return to === '@' + user;
  return to.includes('/') ? to.startsWith(user + '/') : (await client.getSession(to)).user === user;
}

// Legacy requests should take the most restrictive path. In particular a
// vague "please review and fix" must never match a standing review grant.
export function requestTask(from: string, target: { person: string } | { session: string }, body: string, key?: string): CreateTaskRequest {
  if ('session' in target && (target.session === '*' || target.session.startsWith('@'))) {
    throw new Error('Tasks need a single session. Use tell to pick one by person.');
  }
  return CreateTaskRequestSchema.parse({
    from, ...target, title: 'Requested change', body, kind: 'patch',
    requestId: key ? createHash('sha256').update('request\0' + key).digest('hex') : randomUUID(),
  });
}
