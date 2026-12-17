import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AgentAdapter } from '../../adapter.ts';
import type { ClientConfig } from '../../config.ts';

// Cursor runs a shared MCP server. Its preToolUse hook sees "MCP:<tool>",
// without the server name. Namespace our tools so we leave other servers alone.
export const CURSOR_PREFIX = 'comms_';
export const OLD_CURSOR_MATCHER = '^MCP:comms_(whoami|list_sessions|find_sessions|tell|tell_status|send_message|reply|read_inbox|read_thread|set_status)$';
export const CURSOR_MATCHER = OLD_CURSOR_MATCHER.replace('tell_status', 'tell_status|task|task_status|cancel_task');
const matcher = new RegExp(CURSOR_MATCHER);
const lifetime = 120_000;
const invalid = 'Cursor could not identify this chat. Run comms install cursor, then restart Cursor and check the comms hook and login.';

function signature(config: ClientConfig, tool: string, stamp: string): string {
  return createHmac('sha256', config.token)
    .update(['comms/cursor/v1', config.url, tool, stamp].join('\0')).digest('base64url');
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** A local, short-lived proof for one tool call. No network, transcript or shared "current chat" file. */
export function cursorHook(input: unknown, config: ClientConfig | null, now = Date.now()) {
  if (!record(input) || input.hook_event_name !== 'preToolUse' ||
    typeof input.tool_name !== 'string' || !matcher.test(input.tool_name)) return {};
  const id = input.conversation_id;
  if (!config || !record(input.tool_input) || typeof id !== 'string' || !/^[\w-]{1,160}$/.test(id)) {
    return { permission: 'deny', user_message: invalid };
  }
  const digest = createHash('sha256').update(id).digest('base64url');
  const stamp = 'cc1_' + digest + '.' + now + '.' + randomBytes(12).toString('base64url');
  const chat = stamp + '.' + signature(config, input.tool_name.slice(4), stamp);
  // Always replace a model-supplied value. Cursor does its normal approval checks.
  return { permission: 'allow', updated_input: { ...input.tool_input, chat } };
}

export function cursorAdapter(config: ClientConfig): AgentAdapter {
  const seen = new Map<string, number>();
  return {
    agent: 'cursor',
    sessionFromRequest: true,
    toolPrefix: CURSOR_PREFIX,
    instructions: () => 'Cursor supplies the chat field automatically. Always omit it. Never copy or reuse a chat value.',
    sessionKey(meta) {
      const { chat, tool } = meta ?? {};
      const match = typeof chat === 'string' &&
        /^(cc1_([\w-]{43})\.(\d{13})\.[\w-]{16})\.([\w-]{43})$/.exec(chat);
      if (!match || typeof tool !== 'string' || !matcher.test('MCP:' + tool)) throw new Error(invalid);
      const now = Date.now();
      const issued = Number(match[3]);
      if (issued > now || now - issued >= lifetime ||
        !timingSafeEqual(Buffer.from(signature(config, tool, match[1]!)), Buffer.from(match[4]!))) throw new Error(invalid);
      for (const [key, expires] of seen) if (expires <= now) seen.delete(key);
      if (seen.has(match[1]!) || seen.size >= 4096) throw new Error(invalid);
      seen.set(match[1]!, issued + lifetime);
      return 'cursor:session:' + match[2];
    },
  };
}
