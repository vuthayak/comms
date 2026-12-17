import { randomUUID } from 'node:crypto';
import type { RequestId } from '@modelcontextprotocol/sdk/types.js';
import { SendMessageRequestSchema } from '../protocol.ts';
import { offerDecision } from './decision-prompt.ts';
import type { Mailbox } from './mailbox.ts';

const ordinaryChat = 'Ask your user in this conversation and wait for their answer before replying.';
const unavailable = 'This request changed, expired or already has a reply. Check the thread before responding.';

/**
 * Never give a model a yes/no confirmation for text it drafted. Only a
 * user's typed response to this question can be sent via the form. This
 * path cannot grant permissions, approve a task or release a draft.
 */
export async function askForReply(box: Mailbox, id: string, requestId: RequestId, cancelled: AbortSignal, decisionLogin?: string) {
  const { client, session, mcp } = box.context;
  const signal = AbortSignal.any([box.signal, cancelled]);
  async function question() {
    signal.throwIfAborted();
    const thread = await client.sessionThread(session.id, id);
    await box.assertCurrent();
    signal.throwIfAborted();
    const q = thread.find(m => m.id === id);
    if (!q || (q.kind !== 'question' && q.kind !== 'decision') || q.from.id === session.id || q.from.user === '!hub' ||
        (q.decisionStatus && q.decisionStatus !== 'pending') ||
        !/^[a-z0-9][a-z0-9._-]{0,31}$/.test(q.from.user) ||
        q.to === '*' || (q.to.startsWith('@') && !q.routed) ||
        thread.some(m => m.from.id === session.id && m.replyTo === id && m.kind === 'reply')) return;
    return q;
  }

  const before = await question();
  if (!before) return { sent: false, reason: unavailable } as const;
  if (before.kind === 'decision') {
    const unavailable = { sent: false, reason: 'No decision confirmed. Do not retry automatically. Your user can run comms decide ' + id + ' themselves or open Routing → Decisions on their approval device.' } as const;
    if (!decisionLogin || !await offerDecision(box, id, decisionLogin, signal)) return unavailable;
    await box.assertCurrent();
    signal.throwIfAborted();
    const thread = await client.sessionThread(session.id, id);
    await box.assertCurrent();
    const message = thread.find(m => (m.decisionAnswer || m.decisionDeclined) && !m.auto && m.kind === 'reply' &&
      m.replyTo === id && m.thread === id && m.from.id === session.id);
    if (!message) return unavailable;
    const outcome = message.decisionDeclined ? { decisionDeclined: true } : { decisionAnswer: true };
    return { sent: true, ...outcome, id: message.id, thread: message.thread, replyTo: id } as const;
  }
  if (!box.dedicated || !mcp.getClientCapabilities()?.elicitation?.form) {
    return { sent: false, reason: ordinaryChat } as const;
  }
  // No peer-supplied prose, links or suggested answers in the native prompt.
  const response = await mcp.elicitInput({
    mode: 'form',
    message: 'Reply to @' + before.from.user + ' about question ' + id + '? Submitting sends exactly your text to the asking session. Leave out secrets. Cancel to send nothing.',
    requestedSchema: {
      type: 'object', properties: { reply: { type: 'string', title: 'Your reply', minLength: 1, maxLength: 2000 } },
      required: ['reply'],
    },
  }, { relatedRequestId: requestId, signal, timeout: 120_000 });
  if (response.action !== 'accept') return { sent: false, reason: 'No reply sent. Do not ask again automatically.' } as const;
  const answer = SendMessageRequestSchema.shape.body.safeParse(response.content?.reply);
  if (!answer.success || !answer.data.trim() || answer.data.length > 2000) return { sent: false, reason: 'No valid reply entered.' } as const;
  const after = await question();
  if (!after || after.kind !== 'question' || after.from.id !== before.from.id || after.from.user !== before.from.user ||
      after.thread !== before.thread || after.body !== before.body) return { sent: false, reason: unavailable } as const;
  const result = await client.send({
    from: session.id, replyTo: id, kind: 'reply', body: answer.data, idempotencyKey: 'typed-' + randomUUID(),
  });
  await box.assertCurrent();
  const { message, recipients } = result;
  if (message.kind !== 'reply' || message.replyTo !== id || message.from.id !== session.id ||
      message.body !== answer.data || recipients.length !== 1 || recipients[0]?.id !== before.from.id) {
    throw new Error('Could not verify the typed reply. Check the thread before sending again.');
  }
  return { sent: true, result } as const;
}
