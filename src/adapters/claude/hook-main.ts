/**
 * What an installed Claude Code hook runs: `node hook-main.js <Event>`. Kept
 * apart from the CLI so it loads almost nothing; it runs on every tool call.
 */
import { runClaudeHook } from './hooks.ts';

let stdin = '';
try {
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) stdin += chunk;
} catch {
  // No stdin: run with what there is.
}
const result = await runClaudeHook(process.argv[2] ?? '', stdin);
if (result.stdout) process.stdout.write(`${result.stdout}\n`);
process.exitCode = result.exitCode;
