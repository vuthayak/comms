import { HOOK_DENY, runAntigravityHook } from './hooks.ts';

// Antigravity runs this for a small set of matched events. Never print the
// hook input or an exception, which may contain unrelated conversation data.
const event = process.argv[2] ?? '';
try {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 512 * 1024) throw new Error();
    chunks.push(chunk);
  }
  const result = await runAntigravityHook(event, Buffer.concat(chunks).toString('utf8'));
  console.log(result.stdout);
  process.exitCode = result.exitCode;
} catch {
  console.log(event === 'PreToolUse' ? JSON.stringify({ decision: 'deny', reason: HOOK_DENY }) : '{}');
}
