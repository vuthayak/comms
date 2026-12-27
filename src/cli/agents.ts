/** Names accepted by both the CLI and the device manager. */
export const AGENTS = ['claude', 'codex', 'antigravity', 'cursor', 'claude-desktop'] as const;
export type AgentName = typeof AGENTS[number];
