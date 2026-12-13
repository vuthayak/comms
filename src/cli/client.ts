import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { parseArgs } from 'node:util';
import { renderPeerMessage } from '../adapter.ts';
import { HubClient } from '../client.ts';
import { clientFromConfig, DEFAULT_URL, saveConfig } from '../config.ts';
import { HandleSchema, LIMITS, MessageKindSchema, SendMessageRequestSchema } from '../protocol.ts';
import type { Session } from '../protocol.ts';

export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
  stdin: (mode?: 'token' | 'body') => Promise<string>;
}

export class UsageError extends Error {}

/** Peer-provided text must not send control sequences to a human's terminal. */
export function printable(text: string): string {
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
}

export function parse<const T extends Record<string, { type: 'boolean' | 'string'; short?: string }>>(args: string[], options: T) {
  try {
    return parseArgs({ args, allowPositionals: true, options });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

function noExtra(args: string[]): void {
  if (args.length) throw new UsageError('Unexpected positional arguments. Check comms --help.');
}

function integer(raw: string | undefined, name: string, min: number, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (raw === undefined) return;
  if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) {
    throw new UsageError('--' + name + ' must be an integer from ' + min + ' to ' + max + '.');
  }
  return Number(raw);
}

async function human(client: HubClient): Promise<Session> {
  const host = hostname();
  const machine = createHash('sha256').update(host).digest('hex').slice(0, 24);
  return client.registerSession({ key: 'human:' + machine, agent: 'human', host });
}

function sessionLine(session: Session): string {
  const location = [session.repo ?? session.dir, session.branch].filter(Boolean).join(' · ');
  return [session.name, session.status, session.agent, location || '-', session.summary || '-']
    .map((cell) => printable(cell).replace(/\s+/g, ' ')).join('\t');
}

export async function clientCommand(command: string, args: string[], io: CliIo): Promise<void> {
  const json = { type: 'boolean' } as const;
  const string = { type: 'string' } as const;
  const output = (asJson: boolean | undefined, result: unknown, lines: string[]) => {
    if (asJson) io.out(JSON.stringify(result));
    else for (const line of lines) io.out(printable(line));
  };

  if (command === 'login') {
    const { values, positionals } = parse(args, { url: string, token: string, 'token-stdin': { type: 'boolean' }, json });
    noExtra(positionals);
    if (values.token && values['token-stdin']) throw new UsageError('Use one of --token or --token-stdin.');
    const token = (values['token-stdin'] || values.token === '-' ? await io.stdin('token') : values.token ?? process.env.COMMS_TOKEN)?.trim();
    if (!token || /\s/.test(token)) throw new UsageError('Supply a token with --token-stdin, --token <token> or COMMS_TOKEN.');
    const raw = values.url ?? process.env.COMMS_URL ?? DEFAULT_URL;
    const url = URL.parse(raw);
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new UsageError('Use an HTTP(S) hub URL without credentials, query or fragment.');
    }
    const config = { url: url.href.replace(/\/+$/, ''), token };
    const user = await new HubClient(config).me();
    const path = saveConfig(config);
    output(values.json, { user, url: config.url, path }, ['Logged in as ' + user.name + ' on ' + config.url + '.', 'Saved ' + path]);
    return;
  }

  if (command === 'whoami') {
    const { values, positionals } = parse(args, { json });
    noExtra(positionals);
    const client = clientFromConfig();
    const user = await client.me();
    output(values.json, { user, url: client.url }, [user.name + ' on ' + client.url]);
    return;
  }

  if (command === 'ls') {
    const { values, positionals } = parse(args, { all: { type: 'boolean', short: 'a' }, user: string, json });
    noExtra(positionals);
    if (values.user && !HandleSchema.safeParse(values.user).success) throw new UsageError('Invalid user handle.');
    const sessions = await clientFromConfig().listSessions({ all: values.all, user: values.user });
    output(values.json, { sessions }, sessions.length
      ? ['SESSION\tSTATUS\tAGENT\tREPOSITORY · BRANCH\tWORKING ON', ...sessions.map(sessionLine)]
      : ['No sessions found.']);
    return;
  }

  if (command === 'send' || command === 'reply') {
    const { values, positionals } = parse(args, {
      kind: string, 'reply-to': string, 'idempotency-key': string, to: string, stdin: { type: 'boolean' }, json,
    });
    if (command === 'reply' && values['reply-to']) throw new UsageError('Use comms reply <message-id> <body>.');
    const replyTo = command === 'reply' ? positionals.shift() : values['reply-to'];
    if ((command === 'reply' || replyTo !== undefined) && !/^m_[\w-]+$/.test(replyTo ?? '')) {
      throw new UsageError('A reply needs a message ID beginning with m_.');
    }
    const to = values.to ?? (replyTo ? undefined : positionals.shift());
    if (!to && !replyTo) throw new UsageError('Usage: comms send <to> <body>');
    const kind = values.kind ?? (replyTo ? 'reply' : 'note');
    if (!MessageKindSchema.safeParse(kind).success || (kind === 'reply' && !replyTo)) {
      throw new UsageError('Use --kind note, question or request. Replies need --reply-to <message-id>.');
    }
    if (values.stdin) noExtra(positionals);
    const body = values.stdin || (positionals.length === 1 && positionals[0] === '-')
      ? (await io.stdin('body')).replace(/\r?\n$/, '') : positionals.join(' ');
    if (!body.trim()) throw new UsageError('Supply a message body or use --stdin.');
    const request = SendMessageRequestSchema.safeParse({
      from: 's_pending', to, body, replyTo, kind, idempotencyKey: values['idempotency-key'],
    });
    if (!request.success) throw new UsageError(request.error.issues[0]?.message ?? 'Invalid message.');
    const client = clientFromConfig();
    const sender = await human(client);
    const result = await client.send({ ...request.data, from: sender.id });
    output(values.json, result, ['Sent ' + result.message.id + ' from ' + sender.name + ' to ' +
      result.recipients.map((r) => r.name + ' (' + r.status + ')').join(', ') + '.']);
    return;
  }

  if (command === 'inbox') {
    const normalized = args.map((arg, i) => arg === '--wait' && (args[i + 1] === undefined || args[i + 1]!.startsWith('-'))
      ? '--wait=' + LIMITS.waitSeconds : arg);
    const { values, positionals } = parse(normalized, {
      wait: string, after: string, limit: string, all: { type: 'boolean', short: 'a' }, peek: { type: 'boolean' }, json,
    });
    noExtra(positionals);
    const query = {
      unread: !values.all, after: integer(values.after, 'after', 0), limit: integer(values.limit, 'limit', 1, LIMITS.inboxPage),
      wait: integer(values.wait, 'wait', 0, LIMITS.waitSeconds),
    };
    const client = clientFromConfig();
    const session = await human(client);
    const result = await client.inbox(session.id, query);
    output(values.json, { session, ...result }, result.messages.length
      ? result.messages.map((message) => renderPeerMessage(message) + '\n')
      : ['No ' + (values.all ? '' : 'unread ') + 'messages for ' + session.name + '.']);
    const ids = result.messages.filter((m) => !m.readAt).map((m) => m.id);
    if (!values.peek && ids.length) await client.ack(session.id, { ids });
    return;
  }

  if (command === 'log') {
    const { values, positionals } = parse(args, { limit: string, json });
    noExtra(positionals);
    const limit = integer(values.limit, 'limit', 1, LIMITS.inboxPage);
    const messages = await clientFromConfig().myMessages(limit);
    output(values.json, { messages }, messages.length ? messages.map((message) =>
      'To ' + message.to + ' · ' + message.kind + ' · thread ' + message.thread + '\n' + renderPeerMessage(message) + '\n') : ['No messages yet.']);
    return;
  }

  if (command === 'thread') {
    const { values, positionals } = parse(args, { json });
    const [messageId] = positionals;
    if (positionals.length !== 1 || !messageId || !/^m_[\w-]+$/.test(messageId)) throw new UsageError('Usage: comms thread <message-id>');
    const messages = await clientFromConfig().thread(messageId);
    output(values.json, { messages }, messages.map((message) => renderPeerMessage(message) + '\n'));
    return;
  }
  throw new UsageError('Unknown command "' + command + '". Run comms --help.');
}
