import { spawn } from 'node:child_process';
import { cliCommand } from '../runtime.ts';
import type { Mailbox } from './mailbox.ts';

/**
 * Keep owner authority outside the MCP process. A client can fabricate an
 * elicitation result, so it never supplies the text or confirms the answer.
 * The local helper displays its own blank system dialog on an enrolled Mac.
 */
export async function offerDecision(box: Mailbox, id: string, pin: string, signal: AbortSignal) {
  signal.throwIfAborted();
  await box.assertCurrent();
  const { command, args } = cliCommand(['decision-dialog']);
  const { HOME, COMMS_CONFIG, COMMS_HOME, TMPDIR, USER, LOGNAME } = process.env;
  const child = spawn(command, args, {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], cwd: '/',
    env: { HOME, COMMS_CONFIG, COMMS_HOME, TMPDIR, USER, LOGNAME, PATH: '/usr/bin:/bin', COMMS_CODEX_LOGIN: pin },
  });
  const stop = () => { child.kill(); };
  const timeout = setTimeout(stop, 135_000);
  try {
    return await new Promise<boolean>((resolve, reject) => {
      signal.addEventListener('abort', stop, { once: true });
      child.once('error', reject);
      child.once('exit', code => resolve(code === 0));
      child.once('message', async ready => {
        try {
          if (ready !== 'ready') return stop();
          await box.assertCurrent();
          signal.throwIfAborted();
          child.send('current', err => { if (err) stop(); });
        } catch { stop(); }
      });
      if (signal.aborted) return stop();
      child.send({ id, session: box.context.session.id }, err => { if (err) stop(); });
    });
  } finally {
    signal.removeEventListener('abort', stop);
    clearTimeout(timeout);
  }
}
