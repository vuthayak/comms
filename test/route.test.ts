import { describe, expect, it } from 'vitest';
import { chooseRoute, resolvePerson, type RouteInput } from '../src/hub/route.ts';
import type { Session, User } from '../src/protocol.ts';

const now = Date.parse('2026-12-10T08:00:00Z');
const at = new Date(now).toISOString();
const user = (name: string, displayName: string | null): User => ({ name, displayName, createdAt: at });
function session(label: string, options: Partial<Session> = {}): Session {
  return {
    id: 's_' + label, name: 'adam/' + label, user: 'adam', agent: 'codex', status: 'online',
    dir: null, host: null, branch: null, summary: null, repo: null, work: null, createdAt: at, lastSeenAt: at,
    ...options,
  };
}
const sender = session('from', { name: 'amy/from', user: 'amy' });
const a = session('one');
const b = session('two');
function pick(body: string, extra: Partial<RouteInput> = {}) {
  return chooseRoute({ body, sender, candidates: [a, b], now, ...extra });
}

describe('resolving a person', () => {
  it('requires an exact handle when a name could mean two different people', () => {
    const users = [user('adam', 'Adam Jay'), user('al', 'Adam Lee'), user('zoe', 'Zoë Shaw')];
    expect(resolvePerson('Adam', users)).toBe('ambiguous');
    expect(resolvePerson('Adam', [users[0]!, user('other', 'Ad\u200bam Jones')])).toBe('ambiguous');
    expect(resolvePerson('@Adam', users)).toBe(users[0]);
    expect(resolvePerson('  Adam  Lee  ', users)).toBe(users[1]);
    expect(resolvePerson('Zoe\u0308', users)).toBe(users[2]);
    expect(resolvePerson('adam', [users[1]!])).toBe(users[1]);
    expect(resolvePerson('@adam', [users[1]!])).toBeNull();
    for (const name of ['*', '!hub', '@!hub', '', 'ad', 'ad\u200bam', '\nadam', 'adam/label', '@adam/label']) {
      expect(resolvePerson(name, [...users, user('!hub', null)])).toBeNull();
    }
  });
});

describe('choosing a session', () => {
  it('keeps the recipient fixed and excludes people, chat-only, offline and sending sessions', () => {
    const ineligible = [sender, session('offline', {status:'offline'}), ...['human', 'comms-hub', 'claude-desktop'].map(agent => session(agent, { agent }))];
    expect(pick('any', { candidates: ineligible }).session).toBeNull();
    expect(pick('any', { candidates: [...ineligible, a] }).session).toBe(a);
    expect(pick('any', { candidates: [a, session('other', { user: 'other' })] }).session).toBeNull();
  });

  it('prefers current work to a fallback across projects, including related terms and code labels', () => {
    const auth = session('alpha', { repo: 'acme/platform', summary: 'Fix authentication redirect' });
    const orders = session('beta', { repo: 'acme/store', branch: 'fix/orderPagination' });
    const args = { candidates: [orders, auth], defaultSessionId: orders.id };
    expect(pick('Can you check the sign-in flow?', args).session).toBe(auth);
    expect(pick('orders pagination', { ...args, defaultSessionId: auth.id }).session).toBe(orders);
    expect(pick('customer receipts', { candidates: [a, session('receipts')] }).session?.name).toBe('adam/receipts');
    expect(pick('auth', { candidates: [a, session('author')] }).session).toBeNull();
  });

  it('does not decide ties by order, repetition, generic words or most recent heartbeat', () => {
    const x = { ...a, summary: 'payments' };
    const y = { ...b, summary: 'payment payment', lastSeenAt: new Date(now - 30_000).toISOString() };
    for (const candidates of [[x, y], [y, x]]) {
      expect(pick('payments', { candidates }).session).toBeNull();
      expect(pick('payments', { candidates, defaultSessionId: y.id }).session).toBe(y);
      expect(pick('hey', { candidates, defaultSessionId: 's_stale' }).session).toBeNull();
    }
    expect(pick('Does this work?', { history: [{ sessionId: a.id, body: 'Does the profile photo open the settings?', at }], defaultSessionId: b.id }).session).toBe(b);
    expect(pick('Does the dashboard compile?', { candidates: [a, { ...b, summary: 'Dashboard styles' }],
      history: [{ sessionId: a.id, body: 'Does the API compile?', at }] }).session?.id).toBe(b.id);
  });

  it('uses bounded, topical direct history and never quotes it into a reason', () => {
    const exchange = { sessionId: a.id, body: 'The callback redirect went to private.example', at };
    const match = pick('Redirect?', { history: [exchange] });
    expect(match.session).toBe(a);
    expect(match.reason).not.toContain('private');
    for (const old of [{ ...exchange, at: '2026-10-01' }, { ...exchange, at: 'invalid' },
      { ...exchange, body: ' '.repeat(501) + exchange.body }]) {
      expect(pick('Redirect?', { history: [old] }).session).toBeNull();
    }
  });

  it('uses exact paths in context, without mistaking another repository or a shared manifest for the same task', () => {
    const work = { files: ['src/api/orders.ts'], commits: [] };
    const same = { ...a, repo: 'acme/billing', work };
    const other = { ...b, repo: 'acme/accounts', work };
    const from = { ...sender, repo: same.repo };
    expect(pick('See ./src/api/orders.ts.', { sender: from, candidates: [same, other] }).session).toBe(same);
    expect(pick('See src/api/orders.ts', { sender: from, candidates: [{ ...same, work: null }, other] }).session).toBeNull();
    const manifest = { files: ['package.json'], commits: [] };
    expect(pick('Thanks', { sender: { ...from, work: manifest },
      candidates: [{ ...same, work: manifest }, other], defaultSessionId: b.id }).session).toBe(other);
    expect(pick('Thanks', { sender: { ...from, work }, candidates: [same, other] }).session).toBe(same);
    expect(pick('Thanks', { sender: { ...from, status: 'offline', work }, candidates: [same, other] }).session).toBeNull();
  });

  it('requires evidence to release old mail to a newly single candidate', () => {
    const retry = { requireMatch: true, candidates: [a] };
    expect(pick('Redis', retry).session).toBeNull();
    const directory = { ...retry, candidates: [{ ...a, dir: '/Users/Adam/code/invoices' }], recipientName: 'Adam Shaw' };
    expect(pick('Hi Adam, can we sync?', directory).session).toBeNull();
    expect(pick('Hi Shaw', { ...directory, candidates: [{ ...a, summary: 'Shaw' }] }).session).toBeNull();
    expect(pick('Invoices', directory).session?.id).toBe(a.id);
    const switched = { repo: 'acme/store', branch: 'feat-orders', work: { files: ['orders.ts'], commits: [] } };
    expect(pick('Redis', { ...retry, sender: { ...sender, ...switched },
      candidates: [{ ...a, ...switched }] }).session).toBeNull();
    expect(pick('Redis', { ...retry, defaultSessionId: a.id }).session).toBe(a);
    expect(pick('Redis', { ...retry, candidates: [{ ...a, summary: 'Upgrading Redis' }] }).session?.id).toBe(a.id);
  });
});
