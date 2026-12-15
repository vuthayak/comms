import { loadConfig } from '../../config.ts';
import { cursorHook } from './index.ts';

// Only invoked for the comms tool names in the hook matcher. Never print the
// hook event or an exception, which may contain unrelated conversation data.
try {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 512 * 1024) throw new Error();
    chunks.push(chunk);
  }
  const input: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  console.log(JSON.stringify(cursorHook(input, loadConfig())));
} catch {
  console.log(JSON.stringify({ permission: 'deny', user_message: 'Could not verify the comms login for this Cursor chat.' }));
}
