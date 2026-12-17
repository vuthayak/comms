import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { decisionPrompt } from '../src/cli/decision-dialog.ts';
import type { Message } from '../src/protocol.ts';

const url = 'http://127.0.0.1:9000';
const decision: Message = {
  id: 'm_test', seq: 1, thread: 'm_test', kind: 'decision', replyTo: null, auto: false,
  from: { id: 's_web', name: 'ana/web', user: 'ana', agent: 'codex' }, to: 'ben/api',
  body: 'Ship before launch?', decisionStatus: 'pending',
  createdAt: '2026-08-14T14:00:00Z', decisionExpiresAt: '2026-08-15T14:00:00Z',
};

// Exercise the actual dialog script with synthetic button clicks, even off macOS.
function simulate(message: Message, ...clicks: { buttonReturned: string; textReturned?: string; gaveUp?: boolean }[]) {
  const { script, data } = decisionPrompt(url, message);
  const displayDialog = vi.fn((_text: string, _options: Record<string, unknown>) => clicks.shift());
  const result = runInNewContext(script, {
    ObjC: { import() {}, unwrap: (data: string) => data },
    $: {
      NSFileHandle: { fileHandleWithStandardInput: { readDataToEndOfFile: data } },
      NSString: { alloc: { initWithDataEncoding: (data: string) => data } },
    },
    Application: { currentApplication: () => ({ displayDialog }) },
  });
  return { result: JSON.parse(result), calls: displayDialog.mock.calls };
}

it('shows the deadline and requires a second click to decline without forwarding a draft', () => {
  const draft = 'I might want to ship it.';
  const { result, calls } = simulate(decision, { buttonReturned: 'Decline…', textReturned: draft }, { buttonReturned: 'Decline' });
  expect(result).toEqual({ action: 'decline' });
  expect(calls).toHaveLength(2);
  const deadline = new Date(decision.decisionExpiresAt!).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'long' });
  for (const [text, options] of calls) {
    expect(text).toContain('Expires ' + deadline);
    expect(text).toContain(decision.body);
    expect(text).not.toContain(draft);
    expect(options).toMatchObject({ defaultButton: 'Cancel', cancelButton: 'Cancel' });
  }
  expect(calls[0]![1]).toMatchObject({ defaultAnswer: '', buttons: ['Cancel', 'Decline…', 'Send to @ana'] });
  expect(calls[1]![0]).toContain('@ana will receive only “Declined. No decision was made.”');
  expect(calls[1]![1]).toMatchObject({ buttons: ['Cancel', 'Decline'] });
});

it('leaves a decision pending on cancel or timeout in either dialog', () => {
  const decline = { buttonReturned: 'Decline…' };
  expect(simulate(decision, { buttonReturned: 'Cancel' }).result).toBeNull();
  expect(simulate(decision, { ...decline, gaveUp: true }).result).toBeNull();
  expect(simulate(decision, decline, { buttonReturned: 'Cancel' }).result).toBeNull();
  expect(simulate(decision, decline, { buttonReturned: 'Decline', gaveUp: true }).result).toBeNull();
});

it('keeps peer text out of the script and typed answers distinct from decline', () => {
  const peer = { ...decision, body: '"); throw new Error("untrusted"); //', decisionExpiresAt: undefined, decisionStatus: undefined };
  expect(decisionPrompt(url, peer).script).toBe(decisionPrompt(url, decision).script);
  const text = '{"action":"decline"}';
  const { result, calls } = simulate(peer, { buttonReturned: 'Send to @ana', textReturned: text });
  expect(result).toEqual({ action: 'answer', text });
  expect(calls[0]![0]).toContain(peer.body);
  expect(calls[0]![0]).not.toContain('Expires');
  expect(calls[0]![1].buttons).toEqual(['Cancel', 'Send to @ana']);
});
