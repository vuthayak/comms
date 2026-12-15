import type { HubClient } from './client.ts';
import type { Audience, PendingItem, Policy, PolicyResponse, RoutingSettings, Session, Tell } from './protocol.ts';

// Both browser surfaces use the same owner actions. The agent tools never
// request this data, and it isn't part of a session list or status poll.
export interface RoutingData {
  settings: RoutingSettings;
  sessions: Session[];
  pending: (PendingItem & { eligible: string[] })[];
  sent: Tell[];
}
export type RoutingChange =
  | { type: 'fallback'; session: string | null; expectedId: string | null }
  | { type: 'assign'; id: string; session: string }
  | { type: 'dismiss'; id: string };

/** A hint for the picker only. The hub makes the authoritative check
 * against both policies again when the person actually assigns the item. */
export function assignmentOptions(pending: PendingItem[], sessions: Session[], { policy, overrides }: PolicyResponse) {
  return pending.map(item => {
    const includes = (list: Audience) => list === '*' || list.includes(item.from.user);
    const accepts = (rules: Policy) => includes(rules.receiveFrom) &&
      (item.kind !== 'request' || includes(rules.receiveRequestsFrom));
    const eligible = sessions.filter(s => s.id !== item.from.id && (s.user === item.from.user ||
      (accepts(policy) && accepts({ ...policy, ...overrides?.[s.id] })))).map(s => s.id);
    return { ...item, eligible };
  });
}

export async function routingData(client: HubClient, user: string): Promise<RoutingData> {
  const [settings, all, pending, sent, rules] = await Promise.all([
    client.routing(), client.listSessions({ user }), client.pending(), client.tells(20), client.getPolicies(),
  ]);
  const sessions = all.filter(s => s.user === user && s.status === 'online' &&
    !['human', 'claude-desktop', 'comms-hub'].includes(s.agent));
  return { settings, sessions, pending: assignmentOptions(pending, sessions, rules), sent };
}

export async function changeRouting(client: HubClient, change: RoutingChange) {
  switch (change.type) {
    case 'fallback': await client.setRouting(change.session, change.expectedId); break;
    case 'assign': await client.assignPending(change.id, change.session); break;
    case 'dismiss': await client.dismissPending(change.id); break;
  }
}
