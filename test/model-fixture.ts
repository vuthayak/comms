import type { ServerResponse } from 'node:http';

let sequence = 0;

/** Give an installed engine deterministic text over its normal provider protocol. */
export function modelReply(res: ServerResponse, engine: 'claude' | 'codex', stream: boolean, answer: string) {
  if (engine === 'codex') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const item = { type: 'message', role: 'assistant', phase: 'final_answer', id: 'm_1', content: [{ type: 'output_text', text: answer }] };
    const send = (event: object) => res.write('data: ' + JSON.stringify(event) + '\n\n');
    send({ type: 'response.output_item.added', item: { ...item, content: [] } });
    send({ type: 'response.output_text.delta', delta: answer });
    send({ type: 'response.output_item.done', item });
    send({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [item] } });
  } else {
    const message = { id: 'msg_local_' + ++sequence, type: 'message', role: 'assistant', model: 'fixture', content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
    if (!stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...message, content: [{ type: 'text', text: answer }], stop_reason: 'end_turn' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type: string, data: object) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
    event('message_start', { message });
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: answer } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
    event('message_stop', {});
  }
  res.end();
}
