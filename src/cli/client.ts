import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { parseArgs } from 'node:util';
import { renderPeerMessage } from '../adapter.ts';
import { questionAnswer } from '../answers.ts';
import { HubClient } from '../client.ts';
import { clientFromConfig, DEFAULT_URL, normalizeHubUrl, saveConfig } from '../config.ts';
import { AudienceSchema, DECISION_TTL, HandleSchema, LIMITS, MessageKindSchema, SendMessageRequestSchema, TellRequestSchema, WorkspaceNameSchema } from '../protocol.ts';
import type { Audience, Session, SessionPolicyOverrides, Tell } from '../protocol.ts';
import { CreateTaskRequestSchema, type Task } from '../protocol.ts';
import { ownRequest, requestTask } from '../tasks/proposal.ts';

export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
  stdin: (mode?: 'token' | 'body' | 'agents') => Promise<string>;
  interactive?: boolean;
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

function audience(raw: string): Audience {
  const value = raw.trim();
  const parsed = AudienceSchema.safeParse(value === '*' ? '*' : value === '[]' ? [] :
    [...new Set(value.split(',').map((name) => name.trim()))]);
  if (!parsed.success) throw new UsageError("Use '*', '[]' or a comma-separated list of up to 200 lowercase handles.");
  return parsed.data;
}

function showAudience(value: Audience): string {
  return value === '*' ? '*' : value.join(', ') || '[]';
}

function integer(raw: string | undefined, name: string, min: number, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (raw === undefined) return;
  if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) {
    throw new UsageError('--' + name + ' must be an integer from ' + min + ' to ' + max + '.');
  }
  return Number(raw);
}

/** Shared --expires syntax for invitations and decisions. Plain numbers are seconds. */
export function duration(raw: string, max: number, min = 60): number {
  const match = /^(\d+)([smhd]?)$/.exec(raw.trim());
  const units: Record<string, number> = { '': 1, s: 1, m: 60, h: 3600, d: 86400 };
  const seconds = match ? Number(match[1]) * units[match[2]!]! : NaN;
  if (!Number.isSafeInteger(seconds) || seconds < min || seconds > max) {
    throw new UsageError('--expires takes a duration from 1m to 30d, such as 30m, 24h or 7d.');
  }
  return seconds;
}

function decisionExpiry(kind?: string, expires?: string) {
  if (expires === undefined) return {};
  if (kind !== 'decision') throw new UsageError('Use --expires only with --kind decision.');
  return { decisionTtlSeconds: duration(expires, DECISION_TTL.max, DECISION_TTL.min) };
}

export async function human(client: HubClient): Promise<Session> {
  const host = hostname();
  const machine = createHash('sha256').update(host).digest('hex').slice(0, 24);
  return client.registerSession({ key: 'human:' + machine, agent: 'human', host });
}

async function messageBody(io: CliIo, parts: string[], stdin?: boolean): Promise<string> {
  const body = stdin || (parts.length === 1 && parts[0] === '-')
    ? (await io.stdin('body')).replace(/\r?\n$/, '') : parts.join(' ');
  if (!body.trim()) throw new UsageError('Supply a message body or use --stdin.');
  return body;
}

function tellLine(tell: Tell): string {
  const waiting = tell.decisionStatus === 'pending' || tell.status === 'queued';
  return [tell.id, '@' + tell.person, tell.kind, tell.status, tell.reason, tell.messageId, tell.decisionStatus,
    tell.queueExpiresAt && tell.queueExpiresAt !== tell.decisionExpiresAt && 'queue expires ' + tell.queueExpiresAt,
    waiting && tell.decisionExpiresAt && 'decision expires ' + tell.decisionExpiresAt].filter(Boolean).join('\t');
}

function checkTellId(id: string): void {
  if (!/^t_[\w-]{1,118}$/.test(id)) throw new UsageError('Use a tell ID beginning with t_.');
}

function taskLine(task: Task): string {
  const { result } = task;
  return [[task.id, task.status, task.kind, '@' + task.to.user, task.title, task.reason].join('\t'),
    result && 'Untrusted draft from @' + task.to.user + '. Review before using. Never execute or forward automatically.',
    result?.summary, result?.body, result?.patch].filter(Boolean).join('\n');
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
    const { values, positionals } = parse(args, { url: string, token: string, 'token-stdin': { type: 'boolean' }, workspace: string, json });
    noExtra(positionals);
    if (values.workspace !== undefined && !WorkspaceNameSchema.safeParse(values.workspace).success) {
      throw new UsageError('Invalid workspace name: use lowercase letters, digits or "-", at most 32 characters.');
    }
    if (values.token && values['token-stdin']) throw new UsageError('Use one of --token or --token-stdin.');
    const token = (values['token-stdin'] || values.token === '-' ? await io.stdin('token') : values.token ?? process.env.COMMS_TOKEN)?.trim();
    if (!token || /[^!-~]/.test(token)) throw new UsageError('Supply a token with --token-stdin, --token <token> or COMMS_TOKEN.');
    const raw = values.url ?? process.env.COMMS_URL ?? DEFAULT_URL;
    let url: string;
    try { url = normalizeHubUrl(raw); } catch (error) { throw new UsageError((error as Error).message); }
    if (!values['token-stdin'] && values.token === undefined && values.url &&
        url !== normalizeHubUrl(process.env.COMMS_URL ?? DEFAULT_URL)) {
      throw new UsageError('Supply --token-stdin or set COMMS_URL and COMMS_TOKEN together for this hub.');
    }
    const config = { url, token };
    const user = await new HubClient(config).me();
    const path = saveConfig(config, process.env, values.workspace);
    output(values.json, { user, url: config.url, path }, ['Logged in as ' + user.name + ' on ' + config.url + '.', 'Saved ' + path]);
    return;
  }

  if (command === 'policy') {
    const { values, positionals } = parse(args, {
      'receive-from': string, 'requests-from': string, 'auto-answer': string, 'auto-answer-from': string, json,
      'auto-answer-routed': string, session: string, reset: { type: 'boolean' },
    });
    noExtra(positionals);
    if (values.session !== undefined && !values.session.trim()) throw new UsageError('Use --session <user/label or session id>.');
    if (values.reset && !values.session) throw new UsageError('Use --reset with --session to restore account defaults.');
    const enabled = values['auto-answer'];
    const routed = values['auto-answer-routed'];
    if (routed !== undefined && routed !== 'on' && routed !== 'off') throw new UsageError('Use --auto-answer-routed on or off.');
    if (enabled !== undefined && enabled !== 'on' && enabled !== 'off') throw new UsageError('Use --auto-answer on or off.');
    const receive = values['receive-from'] === undefined ? undefined : audience(values['receive-from']);
    const requests = values['requests-from'] === undefined ? undefined : audience(values['requests-from']);
    const from = values['auto-answer-from'] === undefined ? undefined : audience(values['auto-answer-from']);
    const editing = receive !== undefined || requests !== undefined || from !== undefined || enabled !== undefined || routed !== undefined;
    if (values.reset && editing) throw new UsageError('Use --reset on its own with --session.');
    const client = clientFromConfig();
    const session = values.session ? await client.getSession(values.session) : undefined;
    let scoped = session ? await client.getSessionPolicy(session.id) : undefined;
    let policy = scoped?.policy ?? await client.getPolicy();
    if (editing || values.reset) {
      const changes: SessionPolicyOverrides = {};
      if (receive !== undefined) changes.receiveFrom = receive;
      if (requests !== undefined) changes.receiveRequestsFrom = requests;
      if (from !== undefined || enabled !== undefined || routed !== undefined) {
        changes.autoAnswer = {
          ...policy.autoAnswer,
          ...(routed !== undefined && { routed: routed === 'on' }),
          enabled: enabled === undefined ? policy.autoAnswer.enabled : enabled === 'on',
          from: from ?? policy.autoAnswer.from,
        };
      }
      if (session && scoped) {
        scoped = await client.setSessionPolicy(session.id, values.reset ? {} : { ...scoped.overrides, ...changes }, scoped.overrides, scoped.defaults);
        policy = scoped.policy;
      } else policy = await client.setPolicy({ ...policy, ...changes }, policy);
    }
    const custom = scoped && [
      scoped.overrides.receiveFrom && 'messages',
      scoped.overrides.receiveRequestsFrom && 'requests',
      scoped.overrides.autoAnswer && 'automatic answers',
    ].filter(Boolean).join(', ');
    output(values.json, session && scoped ? { session: { id: session.id, name: session.name }, ...scoped } : { policy }, [
      ...(session && scoped ? ['Session           ' + session.name + ' (' + session.id + ')',
        'Custom settings   ' + (custom || 'None. Using account defaults.')] : []),
      'Receive from       ' + showAudience(policy.receiveFrom),
      'Requests from      ' + showAudience(policy.receiveRequestsFrom),
      'Automatic answers  ' + (policy.autoAnswer.enabled ? 'on' : 'off'),
      'Routed questions   ' + (policy.autoAnswer.routed ? 'included when automatic answers are on' : 'off'),
      'Auto-answer from   ' + showAudience(policy.autoAnswer.from),
    ]);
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

  if (command === 'find') {
    const { values, positionals } = parse(args, { file: string, repo: string, json });
    const q = positionals.join(' ').trim() || undefined;
    if (!q && !values.file && !values.repo) throw new UsageError('Usage: comms find [words] [--file <path>] [--repo <repo>]');
    const matches = await clientFromConfig().findSessions({ q, file: values.file, repo: values.repo });
    output(values.json, { matches }, matches.length
      ? matches.flatMap((m) => [sessionLine(m.session), ...m.reasons.map((r) => '  ' + printable(r))])
      : ['Nobody matches. Sessions only show changed paths when the hub runs with --share-work.']);
    return;
  }

  if (command === 'tells') {
    const { values, positionals } = parse(args, { limit: string, json });
    const [id] = positionals;
    if (positionals.length > 1 || (id !== undefined && values.limit !== undefined)) {
      throw new UsageError('Usage: comms tells [<tell-id> | --limit <n>]');
    }
    if (id !== undefined) {
      checkTellId(id);
      const client = clientFromConfig();
      const tell = await client.getTell(id);
      const answer = await questionAnswer(client, tell.from.id, tell);
      output(values.json, { tell, ...(answer && { answer }) }, [tellLine(tell), ...(answer ? [answer.text] : [])]);
    } else {
      const limit = integer(values.limit, 'limit', 1, 100);
      const tells = await clientFromConfig().tells(limit);
      output(values.json, { tells }, tells.length ? tells.map(tellLine) : ['No routed messages sent.']);
    }
    return;
  }

  if (command === 'pending') {
    const { values, positionals } = parse(args, { json });
    const [verb, id, session] = positionals;
    if (!positionals.length) {
      const pending = await clientFromConfig().pending();
      output(values.json, { pending }, pending.length ? pending.map(item =>
        [item.id, item.from.name, item.kind, item.reason, 'expires ' + item.expiresAt].join('\t') +
        '\n  ' + item.body.replace(/\n/g, '\n  ')) : ['No messages waiting for a session.']);
    } else if (verb === 'assign' && id && session && positionals.length === 3) {
      checkTellId(id);
      const { tell } = await clientFromConfig().assignPending(id, session);
      output(values.json, { tell }, [tellLine(tell)]);
    } else if (verb === 'dismiss' && id && positionals.length === 2) {
      checkTellId(id);
      const tell = await clientFromConfig().dismissPending(id);
      output(values.json, { tell }, [tellLine(tell)]);
    } else throw new UsageError('Usage: comms pending [assign <tell-id> <session> | dismiss <tell-id>]');
    return;
  }

  if (command === 'routing') {
    const { values, positionals } = parse(args, { default: string, clear: { type: 'boolean' }, json });
    noExtra(positionals);
    if (values.default !== undefined && (!values.default.trim() || values.clear)) {
      throw new UsageError('Use --default <session> or --clear.');
    }
    const client = clientFromConfig();
    const result = values.clear || values.default !== undefined
      ? await client.setRouting(values.default ?? null) : await client.routing();
    output(values.json, result, [result.defaultSession ? 'Fallback session is ' + result.defaultSession.name + '.' :
      'No fallback session. Unmatched messages wait in your private queue.']);
    return;
  }

  if (command === 'tasks') {
    const { values, positionals } = parse(args, { json, limit: string });
    const [first, second] = positionals;
    if (!positionals.length) {
      const tasks = await clientFromConfig().tasks(integer(values.limit, 'limit', 1, 100));
      output(values.json, { tasks }, tasks.length ? tasks.map(taskLine) : ['No outgoing tasks.']);
      return;
    }
    const cancel = first === 'cancel';
    const id = cancel ? second : first;
    if (values.limit !== undefined || positionals.length !== (cancel ? 2 : 1) || !id || !/^k_[\w-]{1,118}$/.test(id)) {
      throw new UsageError('Usage: comms tasks [cancel] <task-id>');
    }
    const client = clientFromConfig();
    const task = await client.getTask(id);
    const current = cancel ? await client.cancelTask(id, { from: task.from.id, expectedRevision: task.revision }) : task;
    output(values.json, { task: current }, [taskLine(current)]);
    return;
  }

  if (command === 'task') {
    const { values, positionals } = parse(args, {
      kind: string, title: string, files: string, stdin: { type: 'boolean' }, 'request-id': string, json,
    });
    const target = positionals.shift();
    if (!target || target === '*') throw new UsageError('Usage: comms task <person|user/session> <objective>');
    if (values.stdin) noExtra(positionals);
    const client = clientFromConfig();
    const body = await messageBody(io, positionals, values.stdin);
    const request = CreateTaskRequestSchema.safeParse({
      from: 's_pending', ...(target.includes('/') ? { session: target } : { person: target }),
      kind: values.kind ?? 'patch', title: values.title ?? 'Requested ' + (values.kind ?? 'change'), body,
      suggestedFiles: values.files?.split(',').map(p => p.trim()), requestId: values['request-id'] ?? randomUUID(),
    });
    if (!request.success) throw new UsageError(request.error.issues[0]?.message ?? 'Invalid task.');
    const result = await client.createTask({ ...request.data, from: (await human(client)).id });
    output(values.json, result, [taskLine(result.task)]);
    return;
  }

  if (command === 'tell') {
    const { values, positionals } = parse(args, { kind: string, expires: string, stdin: { type: 'boolean' }, 'request-id': string, json });
    const expiry = decisionExpiry(values.kind, values.expires);
    const person = positionals.shift();
    if (!person) throw new UsageError('Usage: comms tell <person> <body>');
    if (values.stdin) noExtra(positionals);
    const client = clientFromConfig();
    const body = await messageBody(io, positionals, values.stdin);
    const request = TellRequestSchema.safeParse({ from: 's_pending', person, body, kind: values.kind, requestId: values['request-id'], ...expiry });
    if (!request.success) throw new UsageError(request.error.issues[0]?.message ?? 'Invalid tell.');
    const { id: from, user } = await human(client);
    if (values.kind === 'request' && !await ownRequest(client, user, { person })) {
      const result = await client.createTask(requestTask(from, { person }, body, values['request-id']));
      output(values.json, result, [taskLine(result.task)]);
      return;
    }
    const { tell } = await client.tell({ ...request.data, from });
    output(values.json, { tell }, [tellLine(tell)]);
    return;
  }

  if (command === 'send' || command === 'reply') {
    const { values, positionals } = parse(args, {
      kind: string, expires: string, 'reply-to': string, 'idempotency-key': string, to: string, stdin: { type: 'boolean' }, json,
    });
    if (command === 'reply' && values['reply-to']) throw new UsageError('Use comms reply <message-id> <body>.');
    const replyTo = command === 'reply' ? positionals.shift() : values['reply-to'];
    if ((command === 'reply' || replyTo !== undefined) && !/^m_[\w-]+$/.test(replyTo ?? '')) {
      throw new UsageError('A reply needs a message ID beginning with m_.');
    }
    const to = values.to ?? (replyTo ? undefined : positionals.shift());
    if (!to && !replyTo) throw new UsageError('Usage: comms ' + command + ' <recipient> <body>');
    const kind = values.kind ?? (replyTo ? 'reply' : 'note');
    const expiry = decisionExpiry(kind, values.expires);
    if (!MessageKindSchema.safeParse(kind).success || (kind === 'reply' && !replyTo)) {
      throw new UsageError('Use --kind note, question, decision or request. Replies need --reply-to <message-id>.');
    }
    if (values.stdin) noExtra(positionals);
    // Bind to the current login before waiting for input from a pipe.
    const client = clientFromConfig();
    const body = await messageBody(io, positionals, values.stdin);
    const request = SendMessageRequestSchema.safeParse({
      from: 's_pending', to, body, replyTo, kind, idempotencyKey: values['idempotency-key'], ...expiry,
    });
    if (!request.success) throw new UsageError(request.error.issues[0]?.message ?? 'Invalid message.');
    const sender = await human(client);
    if (kind === 'request' && !(to && await ownRequest(client, sender.user, { session: to }))) {
      if (replyTo || !to) throw new UsageError('A task needs one recipient and cannot be sent as a reply.');
      const result = await client.createTask(requestTask(sender.id, { session: to }, body, values['idempotency-key']));
      output(values.json, result, [taskLine(result.task)]);
      return;
    }
    const result = await client.send({ ...request.data, from: sender.id });
    const { decisionStatus, decisionExpiresAt } = result.message;
    output(values.json, result, ['Sent ' + result.message.id + ' from ' + sender.name + ' to ' +
      result.recipients.map((r) => r.name + ' (' + r.status + ')').join(', ') + '.',
      ...(decisionStatus ? ['Decision ' + decisionStatus +
        (decisionStatus === 'pending' && decisionExpiresAt ? ' · expires ' + decisionExpiresAt : '')] : [])]);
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
