import type { ForkRunner } from '../../fork.ts';
import type { CodexConnection, CodexThread, CompletedTurn } from './rpc.ts';

interface ForkResponse {
  thread: CodexThread;
  modelProvider: string;
  model: string;
  approvalPolicy: string;
  sandbox: { type: string; networkAccess: boolean };
}

// The fork has conversation context only. In particular, a read-only shell
// would still be able to read credentials, and MCP tools bypass the sandbox.
async function forkConfig(rpc: CodexConnection, cwd: string) {
  const { config } = await rpc.request<{ config: { mcp_servers?: Record<string, unknown> } }>('config/read', { cwd });
  const overrides: Record<string, unknown> = {
    web_search: 'disabled', notify: [], thread_unload_delay_secs: 1, 'agents.max_depth': 0,
  };
  for (const feature of [
    'hooks', 'plugins', 'apps', 'shell_tool', 'shell_snapshot', 'image_generation', 'view_image',
    'multi_agent', 'multi_agent_v2', 'goals', 'memories', 'code_mode', 'config_tools',
    'request_permissions_tool', 'sleep_tool', 'defer_async_user_messaging',
  ]) overrides['features.' + feature] = false;
  for (const name of Object.keys(config.mcp_servers ?? {})) {
    if (!/^[\w-]+$/.test(name)) throw new Error('Cannot safely override an MCP server name.');
    overrides['mcp_servers.' + name + '.enabled'] = false;
  }
  return overrides;
}

async function checkServers(rpc: CodexConnection, threadId: string) {
  type Page = { data: { runtimeStatus: string }[]; nextCursor: string | null };
  let cursor: string | null = null;
  do {
    const page: Page = await rpc.request('mcpServerStatus/list', { threadId, cursor });
    if (page.data.some((server) => server.runtimeStatus !== 'disabled')) {
      throw new Error('An MCP server is still enabled in the copy.');
    }
    cursor = page.nextCursor;
  } while (cursor);
}

/** Run one turn on an in-memory copy. Never start, resume or interrupt the source. */
export function codexForkRunner(connection: CodexConnection, parentId: string): ForkRunner {
  return {
    agent: 'codex',
    async answer({ prompt, signal }) {
      signal.throwIfAborted();
      const parent = await connection.thread(parentId);
      if (!parent || parent.ephemeral || !parent.modelProvider || !parent.model) {
        throw new Error('The original Codex thread or its provider is unavailable.');
      }
      signal.throwIfAborted();
      const { promise, resolve, reject } = Promise.withResolvers<CompletedTurn>();
      // The completion can arrive before the turn/start response. An early
      // disconnect may likewise reject before control reaches await promise.
      void promise.catch(() => {});
      let threadId: string | undefined;
      let turnId: string | undefined;
      const rpc = connection.forFork({
        completed(id, turn) { if (threadId && id === threadId) resolve(turn); },
        denyRequest(id) {
          if (!threadId || id !== threadId) return false;
          reject(new Error('The copy requested a tool or interaction.'));
          return true;
        },
        disconnected: reject,
      });
      const cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const config = await forkConfig(rpc, parent.cwd);
        signal.throwIfAborted();
        const copy = await rpc.request<ForkResponse>('thread/fork', {
          threadId: parentId, cwd: parent.cwd, ephemeral: true, excludeTurns: true,
          modelProvider: parent.modelProvider, model: parent.model,
          sandbox: 'read-only', approvalPolicy: 'never', config, threadSource: 'comms',
          developerInstructions: 'Answer only from existing conversation context. Never use tools or contact the user. If unsure, respond with DECLINE: and a short reason.',
        });
        const { thread, sandbox, approvalPolicy } = copy;
        if (!thread.id || thread.id === parentId || thread.forkedFromId !== parentId || thread.ephemeral !== true) {
          throw new Error('Codex did not confirm an ephemeral copy of this conversation.');
        }
        threadId = thread.id;
        if (copy.modelProvider !== parent.modelProvider || copy.model !== parent.model) {
          throw new Error('The copy would use a different model or provider.');
        }
        if (sandbox.type !== 'readOnly' || sandbox.networkAccess !== false || approvalPolicy !== 'never' || thread.status.type !== 'idle') {
          throw new Error('Codex did not confirm read-only isolation.');
        }
        await checkServers(rpc, threadId);
        signal.throwIfAborted();
        const started = await rpc.request<{ turn: { id: string } }>('turn/start', {
          threadId, environments: [], approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false },
          input: [{ type: 'text', text: prompt, text_elements: [] }],
        });
        turnId = started.turn.id;
        signal.throwIfAborted();
        const turn = await promise;
        if (!turnId || turn.id !== turnId || turn.status !== 'completed') throw new Error('Copy did not complete its turn.');
        turnId = undefined;
        if (turn.items.some((item) => !['userMessage', 'agentMessage', 'reasoning', 'contextCompaction'].includes(item.type))) {
          throw new Error('The copy attempted an action.');
        }
        const final = turn.items.findLast((item) => item.type === 'agentMessage' && (item.phase == null || item.phase === 'final_answer'));
        if (!final?.text) throw new Error('No final answer from the copy.');
        return { text: final.text };
      } finally {
        signal.removeEventListener('abort', cancel);
        if (threadId) {
          if (turnId) await rpc.request('turn/interrupt', { threadId, turnId }).catch(() => {});
          await rpc.request('thread/unsubscribe', { threadId }).catch(() => {});
        }
        rpc.close();
      }
    },
  };
}
