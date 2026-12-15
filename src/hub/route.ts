import type { Session, User } from '../protocol.ts';
import { ROUTING_LIMITS } from '../routing-limits.ts';

/** Identify the person before considering sessions, activity or permissions.
 * An explicit @handle disambiguates a handle that is also someone's name. */
export function resolvePerson(person: string, users: User[]): User | 'ambiguous' | null {
  const clean = (text: string) => text.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
  if (/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u.test(person)) return null;
  const name = clean(person);
  if (!name || name.includes('/') || name.includes('*')) return null;
  const explicit = name.startsWith('@');
  const matches = users.filter(user => {
    if (user.name === '!hub') return false;
    if (explicit) return user.name === name.slice(1);
    const display = clean((user.displayName ?? '').replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, ''));
    return user.name === name || display === name || display.split(' ', 1)[0] === name;
  });
  return matches.length > 1 ? 'ambiguous' : matches[0] ?? null;
}

export interface RouteInput {
  sender: Session;
  /** Only the resolved person's sessions that may receive this kind. */
  candidates: Session[];
  body: string;
  defaultSessionId?: string | null;
  recipientName?: string | null;
  /** Retrying a queued item requires evidence even if only one session is online. */
  requireMatch?: boolean;
  /** Bounded direct exchanges for this sender, newest first, never broadcasts. */
  history?: { sessionId: string; body: string; at: string }[];
  now?: number;
}
export interface RouteChoice { session: Session | null; reason: string }

const noise = new Set((
  'the and for are you your our any from into this that with have has had was were will would could should about ' +
  'can what when how why who where there their they them she his her out now new just next need needs please ' +
  'tell ask send agent agents team work working update updates updated change changed changes changing check ' +
  'look fix fixing fixed use using thanks thank know help session sessions message review today done ready ' +
  'users home projects repos workspace workspaces desktop documents github hey hello did does doing been isn ' +
  'got get getting still also might more some here all these those latest same again ' +
  'make made run running compile compiling open issue issues error errors problem failing failed broken pass passed ' +
  'src lib test tests index main feature feat branch files file code docs build task project repo git json tsx package lock'
).split(' '));

// Small, auditable vocabulary for common engineering shorthand. Everything
// else uses exact whole tokens. No network service sees message content.
const concepts = new Map<string, string>();
for (const group of [
  'auth authentication authenticate authenticated login signin oauth sso',
  'db database databases', 'payments payment', 'refund refunds', 'orders order',
  'frontend frontends clientside', 'backend backends serverside',
  'api apis endpoint endpoints', 'migrate migration migrations', 'deploy deploying deployment deployments',
  'notifications notification alerts alert', 'webhook webhooks', 'pagination paginate paginated',
]) {
  const terms = group.split(' ');
  for (const term of terms) concepts.set(term, terms[0]!);
}

function terms(text: string): Set<string> {
  const tokens = text.normalize('NFC').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
    .replace(/\b(sign|log)[ -]in\b/g, 'login').replace(/\b(front|back)[ -]end\b/g, '$1end')
    .split(/[^\p{L}\p{N}]+/u);
  const result = new Set<string>();
  for (const token of tokens) {
    if (noise.has(token) || token.length > 64 || (token.length < 3 && token !== 'db' && token !== 'ui') || !/\p{L}/u.test(token)) continue;
    result.add(concepts.get(token) ?? token);
    if (result.size === 128) break;
  }
  return result;
}

function overlap(a: Set<string>, b: Set<string>): number {
  let count = 0;
  for (const word of a) if (b.has(word)) count++;
  return count;
}

const day = 86_400_000;
const generic = new Set('api frontend backend server client data app service'.split(' '));
const commonFile = /(?:^|\/)(?:package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|README\.md|\.gitignore)$/i;

/** Score only public session fields and customer-authorized direct history.
 * Each signal is capped. Repeated words cannot win by repetition, age never
 * breaks a tie, and the explanation never quotes a peer's content. */
export function chooseRoute(input: RouteInput): RouteChoice {
  const { sender, body, history = [], now = Date.now() } = input;
  const candidates = input.candidates.filter(s => s.id !== sender.id && s.status === 'online' &&
    s.agent !== 'human' && s.agent !== 'claude-desktop' && s.agent !== 'comms-hub' && s.user !== '!hub');
  if (!candidates.length) return { session: null, reason: 'No eligible session is online' };
  if (candidates.some(s => s.user !== candidates[0]!.user)) return { session: null, reason: 'Multiple people matched' };
  if (candidates.length === 1 && !input.requireMatch) return { session: candidates[0]!, reason: 'Only available session' };

  const wanted = terms(body);
  for (const word of terms([candidates[0]!.user, input.recipientName, sender.user].join(' '))) wanted.delete(word);
  const paths = new Set(body.match(/[\p{L}\p{N}_.@/-]+/gu)?.map(p => p.replace(/^\.?\//, '').replace(/\.$/, '')) ?? []);
  const specific = new Set([...wanted].filter(token => !generic.has(token)));
  const recent = new Map<string, number>();
  for (const entry of history.slice(0, ROUTING_LIMITS.history)) {
    const age = now - Date.parse(entry.at);
    if (!(age >= 0 && age <= 7 * day)) continue;
    const hits = overlap(specific, terms(entry.body.slice(0, ROUTING_LIMITS.historyChars)));
    if (hits) recent.set(entry.sessionId, Math.max(recent.get(entry.sessionId) ?? 0,
      (age < day ? 4 : 2) + Math.min(2, hits - 1) * 2));
  }
  const senderFiles = new Set(sender.status === 'online' ? sender.work?.files : []);
  const ranked = candidates.map(session => {
    const files = session.work?.files ?? [];
    const sameRepo = !!sender.repo && sender.repo === session.repo;
    const differentRepo = sender.repo && session.repo && !sameRepo;
    const path = !differentRepo && files.some(f => f.includes('/') && paths.has(f));
    const sharedFile = sameRepo && files.some(f => !commonFile.test(f) && senderFiles.has(f));
    const sameBranch = sameRepo && !!sender.branch && sender.branch === session.branch &&
      !['main', 'master', 'develop'].includes(sender.branch);
    const summary = terms(session.summary ?? '');
    const work = terms([session.name.split('/')[1], session.repo?.split('/').at(-1), session.dir?.split(/[/\\]/).at(-1),
      session.branch, ...(differentRepo ? [] : files), ...(session.work?.commits ?? [])].join(' '));
    let topic = 0;
    for (const word of wanted) {
      // Generic engineering terms are weak evidence on their own.
      const weight = generic.has(word) ? 1 : 2;
      topic += weight * (summary.has(word) ? 3 : work.has(word) ? 2 : 0);
    }
    const conversation = recent.get(session.id) ?? 0;
    // The sender may have switched projects since queueing. Its current
    // branch and pending edits are only evidence at the time of sending.
    const context = input.requireMatch || sender.status === 'offline' ? 0 : sharedFile ? 7 : sameBranch ? 5 : sameRepo ? 1 : 0;
    const score = (path ? 18 : 0) + conversation + Math.min(topic, 18) + context;
    const reason = path ? 'Matching file path' : conversation ? 'Recent conversation on this topic' :
      context && sharedFile ? 'Working on the same files' :
      context && sameBranch ? 'Working on the same branch' : 'Matching work topic';
    return { session, score, reason };
  }).sort((a, b) => b.score - a.score);

  const [best, second] = ranked;
  if (best && best.score >= 4 && best.score - (second?.score ?? 0) >= 3) {
    return { session: best.session, reason: best.reason };
  }
  const fallback = candidates.find(s => s.id === input.defaultSessionId);
  if (fallback) return { session: fallback, reason: 'Preferred session' };
  return { session: null, reason: best && best.score >= 4 ? 'Several sessions fit' : 'No clear match' };
}
