/** Real stdio and hook checks shared by npm and standalone packaging. All homes are disposable. */
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export async function verifyDesktopChat({ cli, work, env, version }) {
  cli(['install', 'claude-desktop']);
  const config = process.platform === 'darwin' ? join(work, 'Library', 'Application Support')
    : process.platform === 'win32' ? join(work, 'AppData', 'Roaming') : join(work, '.config');
  const file = join(config, 'Claude', 'claude_desktop_config.json');
  const entry = () => JSON.parse(readFileSync(file, 'utf8')).mcpServers['comms-chat'];
  const chat = new Client({ name: 'Claude Desktop', version });
  try {
    await chat.connect(new StdioClientTransport({ ...entry(), env, cwd: work }));
    const open = await chat.callTool({ name: 'open_chat', arguments: {} });
    assert(!open.isError);
    const self = await chat.callTool({ name: 'whoami', arguments: { chat: open.structuredContent.chat } });
    assert.equal(self.structuredContent.session.id, open.structuredContent.session.id);
  } finally {
    await chat.close();
    cli(['uninstall', 'claude-desktop']);
  }
  assert.equal(entry(), undefined);
}

// Exercise the exact registration installed from the tarball in our disposable home.
// Two native conversation IDs use a single transport, then reconnect in reverse order.
export async function verifyCursor({ cli, work, env, version }) {
  cli(['install', 'cursor']);
  const settings = file => JSON.parse(readFileSync(join(work, '.cursor', file), 'utf8'));
  const entry = settings('mcp.json').mcpServers.comms;
  const [hook] = settings('hooks.json').hooks.preToolUse;
  const name = 'comms_whoami';
  assert.match('MCP:' + name, new RegExp(hook.matcher));
  const sessions = new Map();
  for (const order of [['one', 'two', 'one'], ['two', 'one']]) {
    const app = new Client({ name: 'cursor', version });
    try {
      await app.connect(new StdioClientTransport({ ...entry, env, cwd: work }));
      for (const id of order) {
        const input = JSON.stringify({ hook_event_name: 'preToolUse', conversation_id: id, tool_name: 'MCP:' + name, tool_input: {} });
        const proof = JSON.parse(execSync(hook.command, { input, cwd: work, env, encoding: 'utf8', timeout: 5000 }));
        const result = await app.callTool({ name, arguments: proof.updated_input });
        assert(!result.isError, name);
        const session = result.structuredContent.session.id;
        if (sessions.has(id)) assert.equal(session, sessions.get(id));
        sessions.set(id, session);
      }
    } finally {
      await app.close();
    }
  }
  assert.notEqual(sessions.get('one'), sessions.get('two'));
  cli(['uninstall', 'cursor']);
  assert.equal(settings('mcp.json').mcpServers.comms, undefined);
  assert.equal(settings('hooks.json').hooks.preToolUse, undefined);
}

// Exercise the shared Antigravity registration, its installed PreToolUse hook
// and two native conversations over one MCP connection.
export async function verifyAntigravity({ cli, work, env, version }) {
  cli(['install', 'antigravity']);
  const dir = join(work, '.gemini', 'config');
  const settings = file => JSON.parse(readFileSync(join(dir, file), 'utf8'));
  const entry = settings('mcp_config.json').mcpServers.comms;
  const hooks = settings('hooks.json').hooks.comms;
  assert.equal(entry.disabled, false);
  assert.match(hooks.PreToolUse[0].matcher, /call_mcp_tool/);
  const sessions = new Map();
  const app = new Client({ name: 'antigravity', version });
  try {
    await app.connect(new StdioClientTransport({ ...entry, env, cwd: work }));
    for (const id of ['one', 'two', 'one']) {
      const input = JSON.stringify({
        hookEventName: 'PreToolUse', conversationId: id, rootConversationId: id,
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'comms', ToolName: 'whoami', Arguments: {} } },
      });
      const proof = JSON.parse(execSync(hooks.PreToolUse[0].hooks[0].command, {
        input, cwd: work, env, encoding: 'utf8', timeout: 5000,
      }));
      const result = await app.callTool({ name: 'whoami', arguments: proof.overwrite.Arguments });
      assert(!result.isError, 'whoami');
      const session = result.structuredContent.session.id;
      if (sessions.has(id)) assert.equal(session, sessions.get(id));
      sessions.set(id, session);
    }
  } finally {
    await app.close();
  }
  assert.notEqual(sessions.get('one'), sessions.get('two'));
  cli(['uninstall', 'antigravity']);
  const afterMcp = existsSync(join(dir, 'mcp_config.json')) ? settings('mcp_config.json') : {};
  const afterHooks = existsSync(join(dir, 'hooks.json')) ? settings('hooks.json') : {};
  assert.equal(afterMcp.mcpServers?.comms, undefined);
  assert.equal(afterHooks.hooks?.comms, undefined);
}
