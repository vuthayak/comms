/** Runs in its own process. IPC carries only IDs and a liveness check. */
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { z } from 'zod';
import { HubClient } from '../client.ts';
import { requireConfig } from '../config.ts';
import { Decisions } from '../decisions.ts';
import { DECISION_DECLINE_TEXT, type Message } from '../protocol.ts';
import { approvalGuard, label, quote } from './approval.ts';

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
  buttons: input.canDecline ? ["Cancel", "Decline…", input.send] : ["Cancel", input.send],
  defaultButton: "Cancel", cancelButton: "Cancel", defaultAnswer: "", givingUpAfter: 90
});
let result = null;
if (!choice.gaveUp && choice.buttonReturned === input.send) {
  result = { action: "answer", text: choice.textReturned };
} else if (input.canDecline && !choice.gaveUp && choice.buttonReturned === "Decline…") {
  const confirm = app.displayDialog(input.confirm, {
    withTitle: "Comms · Decline decision?",
    buttons: ["Cancel", "Decline"], defaultButton: "Cancel", cancelButton: "Cancel", givingUpAfter: 20
  });
  if (!confirm.gaveUp && confirm.buttonReturned === "Decline") result = { action: "decline" };
}
JSON.stringify(result);
`;

export function decisionPrompt(url: string, message: Message) {
  const deadline = message.decisionExpiresAt ? '\nExpires ' + new Date(message.decisionExpiresAt).toLocaleString(undefined,
    { dateStyle: 'medium', timeStyle: 'long' }) : '';
  const context = label(url) + '\n' + label(message.from.name) + ' → ' + label(message.to) + deadline + '\n\n' + quote(message.body);
  return { script: DIALOG, data: JSON.stringify({
    text: context + '\n\nType your decision below. Only your text goes to the asking session. Leave out secrets.',
    send: 'Send to @' + message.from.user,
    // Older hubs support answering only.
    canDecline: message.decisionStatus === 'pending',
    confirm: context + '\n\nDecline this request? @' + message.from.user + ' will receive only “' + DECISION_DECLINE_TEXT + '”',
  }) };
}

const response = z.union([
  z.strictObject({ action: z.literal('answer'), text: z.string().refine(text => !!text.trim()) }),
  z.strictObject({ action: z.literal('decline') }),
]);

function ask(url: string, message: Message, signal: AbortSignal) {
  const { script, data } = decisionPrompt(url, message);
  return new Promise<z.infer<typeof response> | null>((resolve, reject) => {
    const prompt = execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script],
      { signal, timeout: 115_000, maxBuffer: 100_000 }, (err, stdout) => {
        if (err) return resolve(null);
        try {
          const value = response.safeParse(JSON.parse(stdout));
          resolve(value.success ? value.data : null);
        } catch { reject(new Error('Could not read the local response.')); }
      });
    prompt.stdin!.on('error', () => resolve(null));
    prompt.stdin!.end(data);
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
    if (!thread.some(m => m.id === id && m.kind === 'decision' && m.body === message.body && m.from.id === message.from.id &&
      (m.decisionStatus === undefined || m.decisionStatus === 'pending') && m.decisionExpiresAt === message.decisionExpiresAt)) return 1;
    const answer = await ask(login.url, message, signal);
    if (!answer) return 1;
    const rechecked = once(process, 'message', { signal });
    process.send('ready');
    if ((await rechecked)[0] !== 'current') return 1;
    if (answer.action === 'decline') await desk.decline(id, proof);
    else await desk.answer(id, proof, answer.text);
    return 0;
  } catch { return 1; }
  finally { if (process.connected) process.disconnect(); }
}
