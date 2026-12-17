import { randomInt } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { type ClientConfig, loginFingerprint, requireConfig } from '../config.ts';
import { UsageError } from './client.ts';
import { hostedAvailable, localStatusFor } from './local.ts';

export interface Prompt {
  say(text: string): void;
  ask(prompt: string): Promise<string>;
}

// Keep terminal controls and newlines out of labels, and visually separate
// every line of untrusted content from the actual prompts.
export function label(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu,
    c => '\\u{' + c.codePointAt(0)!.toString(16) + '}');
}
export const quote = (value: string) => value.split('\n').map(line => '  | ' + label(line)).join('\n');
export const numbered = <T>(items: T[], choice: string) => /^[1-9]\d*$/.test(choice) ? items[Number(choice) - 1] : undefined;

export async function confirm(io: Prompt, action: string) {
  const phrase = action + ' ' + randomInt(100000, 1000000);
  const ok = await io.ask('Type ' + phrase + ' to confirm, or press Enter to leave it unchanged. ') === phrase;
  if (!ok) io.say('Cancelled.');
  return ok;
}

export function approvalGuard(login: ClientConfig, signal: AbortSignal) {
  const check = () => {
    signal.throwIfAborted();
    if (loginFingerprint(requireConfig()) !== loginFingerprint(login)) throw new Error('Your login changed. Start again.');
  };
  return async () => {
    check();
    const local = await localStatusFor(login.url);
    if (local && !hostedAvailable(local, login.url)) throw new Error('Start your local hub before reviewing.');
    check();
  };
}

export async function interactive(command: string, handle: (
  io: Prompt, login: ClientConfig, guard: () => Promise<void>, signal: AbortSignal,
) => Promise<void>): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY || process.env.COMMS_FORK) {
    throw new UsageError('Run comms ' + command + ' in your own interactive terminal.');
  }
  const login = requireConfig();
  const terminal = createInterface({ input: process.stdin, output: process.stdout, historySize: 0 });
  const controller = new AbortController();
  const stop = () => controller.abort();
  terminal.once('SIGINT', stop);
  terminal.once('close', stop);
  process.once('SIGINT', stop);
  try {
    await handle({
      ask: text => terminal.question(text, { signal: controller.signal }),
      say: text => console.log(text),
    }, login, approvalGuard(login, controller.signal), controller.signal);
    return controller.signal.aborted ? 130 : 0;
  } catch (error) {
    if (controller.signal.aborted) return 130;
    throw error;
  } finally {
    process.off('SIGINT', stop);
    controller.abort();
    terminal.close();
  }
}
