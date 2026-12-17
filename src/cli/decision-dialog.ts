/** Runs in its own process. IPC carries only IDs and a liveness check. */
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { z } from 'zod';
import { HubClient } from '../client.ts';
import { requireConfig } from '../config.ts';
import { Decisions } from '../decisions.ts';
import { approvalGuard, quote } from './approval.ts';

// Fixed script. All dynamic text is data on stdin, never executable code,
// a command-line argument or an agent-supplied default. Return cancels.
const DIALOG = `
ObjC.import("Foundation");
const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
const input = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)));
const app = Application.currentApplication();
app.includeStandardAdditions = true;
const choice = app.displayDialog(input.text, {
  withTitle: "Comms · Personal decision",
  buttons: ["Cancel", input.send], defaultButton: "Cancel", cancelButton: "Cancel",
  defaultAnswer: "", givingUpAfter: 110
});
JSON.stringify(!choice.gaveUp && choice.buttonReturned === input.send ? choice.textReturned : null);
`;

function typedAnswer(text: string, send: string, signal: AbortSignal) {
  return new Promise<string | null>((resolve, reject) => {
    const prompt = execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', DIALOG],
      { signal, timeout: 115_000, maxBuffer: 100_000 }, (err, stdout) => {
        if (err) return resolve(null);
        try {
          const value: unknown = JSON.parse(stdout);
          resolve(typeof value === 'string' && value.trim() ? value : null);
        } catch { reject(new Error('Could not read the local response.')); }
      });
    prompt.stdin!.on('error', () => resolve(null));
    prompt.stdin!.end(JSON.stringify({ text, send }));
  });
}

const request = z.strictObject({
  id: z.string().regex(/^m_[\w-]{1,118}$/), session: z.string().regex(/^s_[\w-]{1,118}$/),
});

export async function decisionDialog() {
  if (process.platform !== 'darwin' || !process.send || !process.env.COMMS_CODEX_LOGIN || process.env.COMMS_FORK) return 1;
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once('disconnect', stop);
  process.once('SIGTERM', stop);
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(130_000)]);
  try {
    const { session, id } = request.parse((await once(process, 'message', { signal }))[0]);
    const login = requireConfig();
    const desk = new Decisions(login, approvalGuard(login, signal));
    const [selected] = (await desk.list(id)).items;
    if (!selected) return 1;
    const { message, proof } = selected;
    if (message.from.id === session || message.body.length > 500 || message.body.split('\n').length > 7) return 1;
    const thread = await new HubClient(login).sessionThread(session, id);
    if (!thread.some(m => m.id === id && m.kind === 'decision' && m.body === message.body && m.from.id === message.from.id)) return 1;
    const answer = await typedAnswer(
      login.url + '\n' + message.from.name + ' → ' + message.to + '\n\n' + quote(message.body) +
        '\n\nType your decision below. Only your text goes to the asking session. Leave out secrets.',
      'Send to @' + message.from.user, signal);
    if (!answer) return 1;
    const rechecked = once(process, 'message', { signal });
    process.send('ready');
    if ((await rechecked)[0] !== 'current') return 1;
    await desk.answer(id, proof, answer);
    return 0;
  } catch { return 1; }
  finally { if (process.connected) process.disconnect(); }
}
