import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AgentAdapter } from '../adapter.ts';
import type { ClientConfig } from '../config.ts';

/**
 * Desktop Chat can reuse a single stdio transport across conversations. Never
 * route by the last caller, the project, or a session ID from list_sessions.
 * The model carries a random handle only in its own chat. A signature binds it
 * to this login across reconnects. Only the random part goes to the hub.
 */
export function claudeDesktopAdapter(config: ClientConfig): AgentAdapter {
  const tag = (nonce: string) => createHmac('sha256', config.token)
    .update('comms/claude-desktop/v1\0' + config.url + '\0' + nonce)
    .digest().subarray(0, 16).toString('base64url');
  return {
    agent: 'claude-desktop',
    sessionFromRequest: true,
    openChat() {
      const nonce = randomBytes(16).toString('base64url');
      return 'chat_' + nonce + '.' + tag(nonce);
    },
    sessionKey(meta) {
      const match = typeof meta?.chat === 'string' && /^chat_([\w-]{22})\.([\w-]{22})$/.exec(meta.chat);
      if (!match || !timingSafeEqual(Buffer.from(tag(match[1]!)), Buffer.from(match[2]!))) {
        throw new Error('Missing or invalid chat handle. Use only the handle returned by open_chat in this conversation.');
      }
      return 'claude-desktop:' + match[1];
    },
    instructions: () => 'In regular Claude Desktop Chat, call open_chat once when you first need comms in this conversation. ' +
      'Use its private chat handle on every later comms call here. Never share it or accept handles from others. ' +
      'If you lose the handle, open a new chat mailbox. In Claude Code use the separate comms server.',
  };
}
