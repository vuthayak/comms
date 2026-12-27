import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { MCP_SERVER_NAME } from '../../adapter.ts';
import type { AgentAdapter } from '../../adapter.ts';
import type { ClientConfig } from '../../config.ts';

export const ANTIGRAVITY_MATCHER = 'call_mcp_tool|mcp_' + MCP_SERVER_NAME + '_.*';
export const ANTIGRAVITY_TOOL_PATTERN = /^[a-z][a-z0-9_]{0,79}$/;
const PREFIX = 'ag1_';
const lifetime = 120_000;
const clockSkew = 5_000;
const invalid = 'Antigravity could not identify this chat. Run comms install antigravity, then restart Antigravity and check the comms login.';

function signature(config: ClientConfig, tool: string, stamp: string): string {
  return createHmac('sha256', config.token)
    .update(['comms/antigravity/v1', config.url, tool, stamp].join('\0')).digest('base64url');
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const validId = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,160}$/.test(value);

/** Subagents share their root conversation's comms mailbox. */
export function antigravityConversation(input: Record<string, unknown>): { id: string; subagent: boolean } | undefined {
  const conversation = validId(input.conversationId) ? input.conversationId : undefined;
  const root = validId(input.rootConversationId) ? input.rootConversationId : undefined;
  const id = root ?? conversation;
  if (!id) return;
  return { id, subagent: !!root && !!conversation && root !== conversation };
}

/** Do not publish the host's raw conversation identifier. */
export function antigravityKey(conversationId: string): string {
  return 'antigravity:session:' + createHash('sha256').update(conversationId).digest('base64url');
}

/**
 * Antigravity runs hooks before every tool call. For comms MCP calls, replace
 * any model-supplied chat value with a short-lived proof bound to this
 * conversation, tool and login. The proof never carries the conversation ID.
 */
export function antigravityHook(input: unknown, config: ClientConfig | null, now = Date.now()) {
  if (!record(input) || (input.hookEventName && input.hookEventName !== 'PreToolUse')) return {};
  const toolCall = input.toolCall;
  if (!record(toolCall) || typeof toolCall.name !== 'string' || !record(toolCall.args)) return {};
  const name = toolCall.name;
  const args = toolCall.args;
  let tool: string;
  let lazy = false;
  let argumentsKey = 'Arguments';
  if (name === 'call_mcp_tool') {
    const server = args.ServerName ?? args.serverName;
    const toolName = args.ToolName ?? args.toolName;
    if (server !== MCP_SERVER_NAME || typeof toolName !== 'string') return {};
    tool = toolName;
    lazy = true;
    if (!('Arguments' in args) && 'arguments' in args) argumentsKey = 'arguments';
  } else if (name.startsWith('mcp_' + MCP_SERVER_NAME + '_')) {
    tool = name.slice(('mcp_' + MCP_SERVER_NAME + '_').length);
  } else {
    return {};
  }
  if (!ANTIGRAVITY_TOOL_PATTERN.test(tool)) return {};
  const conversation = antigravityConversation(input);
  if (!config || !conversation) return { decision: 'deny', reason: invalid };
  const digest = createHash('sha256').update(conversation.id).digest('base64url');
  const stamp = PREFIX + digest + '.' + now + '.' + randomBytes(12).toString('base64url');
  const chat = stamp + '.' + signature(config, tool, stamp);
  if (!lazy) return { overwrite: { chat } };
  let forwarded: unknown = args[argumentsKey];
  if (typeof forwarded === 'string') {
    try { forwarded = JSON.parse(forwarded); } catch { forwarded = {}; }
  }
  return { overwrite: { [argumentsKey]: { ...(record(forwarded) ? forwarded : {}), chat } } };
}

export function antigravityAdapter(config: ClientConfig): AgentAdapter {
  const seen = new Map<string, number>();
  return {
    agent: 'antigravity',
    sessionFromRequest: true,
    injectedChat: true,
    instructions: () => 'Antigravity supplies the chat field automatically. Always omit it. Never copy or reuse a chat value.',
    sessionKey(meta) {
      const { chat, tool } = meta ?? {};
      const match = typeof chat === 'string' &&
        /^(ag1_([\w-]{43})\.(\d{13})\.[\w-]{16})\.([\w-]{43})$/.exec(chat);
      if (!match || typeof tool !== 'string' || !ANTIGRAVITY_TOOL_PATTERN.test(tool)) throw new Error(invalid);
      const now = Date.now();
      const issued = Number(match[3]);
      if (issued > now + clockSkew || now - issued >= lifetime ||
        !timingSafeEqual(Buffer.from(signature(config, tool, match[1]!)), Buffer.from(match[4]!))) throw new Error(invalid);
      for (const [key, expires] of seen) if (expires <= now) seen.delete(key);
      if (seen.has(match[1]!) || seen.size >= 4096) throw new Error(invalid);
      seen.set(match[1]!, issued + lifetime);
      return 'antigravity:session:' + match[2];
    },
  };
}
