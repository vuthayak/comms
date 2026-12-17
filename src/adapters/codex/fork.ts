import type { ForkRunner } from '../../fork.ts';
import type { CodexConnection, CodexThread, CompletedTurn } from './rpc.ts';

interface ForkResponse {
  thread: CodexThread;
  modelProvider: string;
  model: string;
  approvalPolicy: string;
  sandbox: { type: string; networkAccess: boolean };
}

const instructions = 'Answer only from existing conversation context. Never use tools or contact the user. If unsure, respond with DECLINE: and a short reason.';

// Keep the two isolated Codex paths in sync. These flags are applied before
// the model receives any peer data. A read-only sandbox alone still allows
// local reads and cannot constrain browser, app or host-provided tools.
export const DISABLED_CODEX_FEATURES = [
  'shell_tool', 'shell_snapshot', 'shell_snapshot_v2', 'unified_exec', 'unified_exec_tty', 'incremental_exec_tools',
  'code_mode', 'code_mode_host', 'code_mode_only', 'config_tools', 'request_permissions_tool',
  'browser_use', 'browser_use_external', 'browser_use_full_cdp_access', 'browser_annotation_api',
  'computer_use', 'in_app_browser', 'in_app_local_automation', 'standalone_web_search',
  'hooks', 'plugins', 'remote_plugin', 'apps', 'enable_mcp_apps', 'tool_suggest', 'tool_call_mcp_elicitation',
  'skill_mcp_dependency_install', 'workspace_dependencies', 'multi_env_copy_file',
  'image_generation', 'view_image', 'artifact', 'memories', 'goals', 'sleep_tool',
  'multi_agent', 'multi_agent_v2', 'multi_agent_v2_dynamic_tools', 'runtime_agent_instances',
  'agent_message_board', 'agent_message_board_mcp', 'wake_on_agent_messages',
  'send_message_to_user_async', 'defer_async_user_messaging', 'default_mode_request_user_input',
] as const;

// The fork has conversation context only. In particular, a read-only shell
// would still be able to read credentials, and MCP tools bypass the sandbox.
async function forkConfig(rpc: CodexConnection, cwd: string) {
  const { config } = await rpc.request<{ config: { mcp_servers?: Record<string, unknown> } }>('config/read', { cwd });
  const overrides: Record<string, unknown> = {
    web_search: 'disabled', notify: [], thread_unload_delay_secs: 1, 'agents.max_depth': 0,
    project_doc_max_bytes: 0, 'features.skip_host_skill_discovery': true,
  };
  for (const feature of DISABLED_CODEX_FEATURES) overrides['features.' + feature] = false;
  for (const name of Object.keys(config.mcp_servers ?? {})) {
    if (!/^[\w-]+$/.test(name)) throw new Error('Cannot safely override an MCP server name.');
    overrides['mcp_servers.' + name + '.enabled'] = false;
  }
  return overrides;
}

async function checkFeatures(rpc: CodexConnection, threadId: string, signal: AbortSignal) {
  type Page = { data: { name: string; enabled: boolean }[]; nextCursor: string | null };
  // Codex 0.177.4 reports unified_exec=true even with --disable unified_exec.
  // Require confirmation of the shell_tool gate and every other restriction.
  const expected = new Map<string, boolean>(DISABLED_CODEX_FEATURES.map(name => [name, false]));
  expected.delete('unified_exec');
  expected.set('skip_host_skill_discovery', true);
  const unconfirmed = new Set(expected.keys());
  let cursor: string | null = null;
  do {
    signal.throwIfAborted();
    const page: Page = await rpc.request('experimentalFeature/list', { threadId, cursor });
    for (const { name, enabled } of page.data) {
      if (expected.has(name) && enabled !== expected.get(name)) throw new Error('Codex did not honor ' + name + ' in the copy.');
      unconfirmed.delete(name);
    }
    cursor = page.nextCursor;
  } while (cursor);
  if (unconfirmed.size) throw new Error('Codex did not confirm tool restrictions: ' + [...unconfirmed].join(', '));
}

async function checkServers(rpc: CodexConnection, threadId: string, signal: AbortSignal) {
  type Page = { data: { runtimeStatus: string }[]; nextCursor: string | null };
  let cursor: string | null = null;
  do {
    signal.throwIfAborted();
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
      let interactionRequested = false;
      const rpc = connection.forFork({
        completed(id, turn) { if (threadId && id === threadId) resolve(turn); },
        denyRequest(id) {
          if (!threadId || id !== threadId) return false;
          interactionRequested = true;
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
          sandbox: 'read-only', approvalPolicy: 'never', config, threadSource: 'comms', runtimeWorkspaceRoots: [],
          developerInstructions: instructions,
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
        await checkFeatures(rpc, threadId, signal);
        await checkServers(rpc, threadId, signal);
        signal.throwIfAborted();
        if (interactionRequested) throw new Error('The copy requested an interaction before the turn.');
        const started = await rpc.request<{ turn: { id: string } }>('turn/start', {
          threadId, environments: [], approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false },
          // Never inherit Plan mode, where the built-in user input tool can prompt.
          collaborationMode: { mode: 'default', settings: { model: parent.model, developer_instructions: instructions } },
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
