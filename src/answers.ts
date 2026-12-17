import { renderPeerMessage } from './adapter.ts';
import type { HubClient } from './client.ts';
import type { Tell } from './protocol.ts';

/** Only a hub-confirmed human answer can resolve a decision. */
export async function questionAnswer(client: HubClient, sessionId: string, tell: Tell) {
  const decision = tell.kind === 'decision';
  if ((!decision && tell.kind !== 'question') || tell.status !== 'delivered' || !tell.messageId || !tell.to || tell.from.id !== sessionId) return;
  // Keep the answer consistent with this receipt. Older hubs have no status.
  if (decision && tell.decisionStatus && tell.decisionStatus !== 'answered') return;
  const thread = await client.sessionThread(sessionId, tell.messageId);
  const answer = thread.findLast(m => m.replyTo === tell.messageId && m.kind === 'reply' &&
    (!decision || (m.decisionAnswer === true && !m.decisionDeclined && !m.auto)) &&
    m.from.id === tell.to!.id && m.from.user === tell.person && m.to !== '*' && !m.to.startsWith('@'));
  if (!answer) return;
  return { id: answer.id, automatic: answer.auto, ...(decision && { decisionAnswer: true }), at: answer.createdAt, text: renderPeerMessage(answer) };
}
