/** Only the local approval surfaces use this module. The MCP server never opens an owner key. */
import { createHmac, randomBytes } from 'node:crypto';
import { HubRequestError } from './client.ts';
import { loginFingerprint, type ClientConfig } from './config.ts';
import { AnswerDecisionRequestSchema, DECISION_DECLINE_TEXT, HandleSchema, MessageSchema, type Message } from './protocol.ts';
import { taskOwner } from './tasks/owner.ts';

export interface DecisionItem { message: Message; proof: string }
export interface DecisionList { enabled: boolean; keyReplaced: boolean; items: DecisionItem[] }
const salt = randomBytes(32);
const changed = 'This decision or your approval key changed. Refresh and review it again.';
const closed = 'This decision is no longer waiting for you. It may have expired or been resolved. Refresh the list to check.';

function item(login: ClientConfig, key: string, value: Message): DecisionItem {
  const message = MessageSchema.parse(value);
  if (message.decisionStatus && message.decisionStatus !== 'pending') throw new Error(closed);
  if (message.kind !== 'decision' || message.auto || message.replyTo !== null || message.id !== message.thread ||
      !/^m_[\w-]{1,118}$/.test(message.id) || !HandleSchema.safeParse(message.from.user).success ||
      !AnswerDecisionRequestSchema.safeParse({ body: message.body }).success) throw new Error('Invalid decision from the hub.');
  // Bind the exact reviewed message, credentials and local manager lifetime.
  const proof = createHmac('sha256', salt).update(JSON.stringify([loginFingerprint(login), key, message])).digest('hex');
  return { message, proof };
}

export class Decisions {
  private readonly login: ClientConfig;
  private readonly guard: () => Promise<void>;
  constructor(login: ClientConfig, guard: () => Promise<void>) {
    this.login = login;
    this.guard = guard;
  }

  async list(id?: string): Promise<DecisionList> {
    await this.guard();
    const owner = taskOwner(this.login);
    if (!owner) return { enabled: false, keyReplaced: false, items: [] };
    try {
      const messages = id ? [await owner.ownerDecision(id)] : await owner.ownerDecisions();
      await this.guard();
      if (id && messages[0]?.id !== id) throw new Error(changed);
      return { enabled: true, keyReplaced: false, items: messages.map(m => item(this.login, owner.keyTag, m)) };
    } catch (err) {
      if (err instanceof HubRequestError && err.status === 401) return { enabled: false, keyReplaced: true, items: [] };
      throw err;
    }
  }

  answer(id: string, proof: string, body: string) {
    return this.resolve(id, proof, { type: 'answer', body });
  }

  decline(id: string, proof: string) {
    return this.resolve(id, proof, { type: 'decline' });
  }

  private async resolve(id: string, proof: string, action: { type: 'answer'; body: string } | { type: 'decline' }) {
    if (action.type === 'answer' && !AnswerDecisionRequestSchema.safeParse({ body: action.body }).success) {
      throw new Error('Enter visible text without hidden characters.');
    }
    await this.guard();
    const owner = taskOwner(this.login);
    if (!owner) throw new Error(changed);
    const decision = await owner.ownerDecision(id).catch(error => {
      if (error instanceof HubRequestError && error.status === 404) throw new Error(closed);
      throw error;
    });
    const current = item(this.login, owner.keyTag, decision);
    await this.guard();
    if (current.message.id !== id || current.proof !== proof || taskOwner(this.login)?.keyTag !== owner.keyTag) throw new Error(changed);
    const result = action.type === 'decline' ? await owner.declineDecision(id) : await owner.answerDecision(id, action.body);
    const { message, recipients } = result;
    const matches = action.type === 'decline'
      ? message.decisionDeclined && !message.decisionAnswer && message.body === DECISION_DECLINE_TEXT
      : message.decisionAnswer && !message.decisionDeclined && message.body === action.body;
    if (!matches || message.kind !== 'reply' || message.auto || !message.passive || message.replyTo !== id ||
        message.thread !== id || recipients.length !== 1 || recipients[0]?.id !== current.message.from.id) {
      throw new Error('Could not verify the decision receipt. Check the thread before trying again.');
    }
    return result;
  }
}
