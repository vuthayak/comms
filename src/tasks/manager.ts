/**
 * Execution authority lives in this process. An "approved" row on a remote
 * hub is never sufficient. The owner explicitly selects text snapshots in
 * the local UI or terminal, either for one run or a short, bounded series of drafts.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { HubClient, HubRequestError } from '../client.ts';
import { type ClientConfig } from '../config.ts';
import { ClaimTaskResponseSchema, OwnerTaskSchema, TaskSchema, type OwnerTask, type Session } from '../protocol.ts';
import type { TaskAction, TaskBoard, TaskGrant } from './controls.ts';
import { enableTasks, taskOwner } from './owner.ts';
import { generate, type Draft, type Generate } from './runner.ts';

type Consent = Pick<Draft, 'files' | 'engine'> & { session: string; binding: string };
type Grant = { info: TaskGrant; consent: Consent; after: number };
type Guard = () => Promise<void>;
const changed = 'The task or session changed. Refresh and review it again.';

export class TaskManager {
  private salt = randomBytes(32);
  private keyTag?: string;
  private readonly grants = new Map<string, Grant>();
  private running?: { id: string; stop: AbortController; grant?: Grant };
  private completion = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private disposed = false;
  private checking = false;
  private readonly client: HubClient;
  private readonly login: ClientConfig;
  private readonly guard: Guard;
  private readonly run: Generate;

  constructor(login: ClientConfig, guard: Guard, runner: Generate = generate) {
    this.login = login;
    this.client = new HubClient(login);
    this.guard = guard;
    this.run = runner;
  }

  private invalidate() {
    this.salt = randomBytes(32);
    clearInterval(this.timer);
    this.timer = undefined;
    this.grants.clear();
    this.running?.stop.abort();
  }

  close() {
    this.disposed = true;
    this.invalidate();
  }

  /** The one-shot terminal client stays alive until this draft is stored. */
  waitForDraft() {
    return this.completion;
  }

  private owner() {
    const owner = taskOwner(this.login);
    if (this.keyTag !== owner?.keyTag) {
      this.invalidate();
      this.keyTag = owner?.keyTag;
    }
    return owner;
  }

  private async check() {
    if (this.disposed) throw new Error('Manager closed.');
    try { await this.guard(); }
    catch (err) {
      // A grant must not silently resume after the login changed or a hosted
      // hub stopped, even when the switch happened outside this process.
      if (this.grants.size || this.running) this.invalidate();
      throw err;
    }
    if (this.disposed) throw new Error('Manager closed.');
  }

  private sign(data: unknown) {
    return createHmac('sha256', this.salt).update(JSON.stringify(data)).digest('hex');
  }

  private binding(s: Session) {
    return this.sign([s.id, s.user, s.name, s.agent, s.repo, s.branch, s.host, s.dir, s.createdAt]);
  }

  private trim() {
    for (const [id, grant] of this.grants) {
      if ((grant.info.remaining <= 0 && this.running?.grant !== grant) || Date.parse(grant.info.expires) <= Date.now()) this.grants.delete(id);
    }
    if (!this.grants.size) { clearInterval(this.timer); this.timer = undefined; }
  }

  permissions() {
    this.trim();
    return [...this.grants.values()].map(g => ({ ...g.info }));
  }

  async board(): Promise<TaskBoard> {
    await this.check();
    this.trim();
    let owner = this.owner();
    let keyReplaced = false;
    const [sent, incoming, user] = await Promise.all([
      this.client.tasks(50), owner?.ownerTasks({ includeLater: true, limit: 200 }).catch(err => {
        if (!(err instanceof HubRequestError && err.status === 401)) throw err;
        this.invalidate();
        owner = null;
        keyReplaced = true;
        return [];
      }) ?? [], this.client.me(),
    ]);
    const sessions = owner ? (await this.client.listSessions({ user: user.name })).filter(s =>
      s.user === user.name && s.status === 'online' && !['human', 'claude-desktop', 'comms-hub'].includes(s.agent)) : [];
    const received = incoming.map(t => OwnerTaskSchema.parse(t));
    await this.check();
    return {
      enabled: !!owner, keyReplaced, sent: sent.map(t => TaskSchema.parse(t)), incoming: received,
      sessions: sessions.map(s => ({ id: s.id, name: s.name, agent: s.agent, branch: s.branch, repo: s.repo, binding: this.binding(s) })),
      proofs: Object.fromEntries(received.map(t => [t.id, this.sign(t)])),
      grants: this.permissions(),
    };
  }

  async act(action: Exclude<TaskAction, { type: 'propose' } | { type: 'tasks' }>) {
    if (action.type === 'revokeTaskGrant') {
      const grant = this.grants.get(action.grant);
      if (grant && this.running?.grant === grant) this.running.stop.abort();
      this.grants.delete(action.grant);
      this.trim();
      return;
    }
    await this.check();
    if (action.type === 'enableTasks') {
      await enableTasks(this.login);
      this.owner();
      return;
    }
    if (action.type === 'cancelTask') {
      const task = await this.client.getTask(action.id);
      await this.check();
      return this.client.cancelTask(action.id, { from: task.from.id, expectedRevision: action.expectedRevision });
    }
    const reviewedKey = this.keyTag;
    const owner = this.owner();
    if (!owner) throw new Error('Enable approvals on this device first.');
    if (reviewedKey !== undefined && reviewedKey !== owner.keyTag) {
      throw new Error('The approval key changed. Review the task again.');
    }
    const { id, expectedRevision } = action;
    switch (action.type) {
      case 'declineTask': {
        const task = await owner.declineTask(id, { expectedRevision, reason: action.reason });
        if (this.running?.id === id) this.running.stop.abort();
        return task;
      }
      case 'laterTask':
        return owner.laterTask(id, { expectedRevision, until: new Date(Date.now() + 3600_000).toISOString() });
      case 'releaseTask':
        return owner.releaseTask(id, { expectedRevision, resultHash: action.resultHash });
      case 'runTask': {
        const task = OwnerTaskSchema.parse(await owner.ownerTask(id));
        if (this.sign(task) !== action.proof || task.id !== id || task.revision !== expectedRevision) throw new Error(changed);
        return this.start(owner, task, action, action.instructions, action.remember);
      }
    }
  }

  private remember(consent: Consent, task: OwnerTask, name: string) {
    const { session, binding, engine, files } = consent;
    for (const [key, { info }] of this.grants) {
      if (info.session === session && info.sender === task.from.user && info.kind === task.kind) this.grants.delete(key);
    }
    const id = randomUUID();
    this.grants.set(id, {
      info: { id, sender: task.from.user, session, name, kind: task.kind, files: files.map(f => f.name),
        engine, expires: new Date(Date.now() + 3600_000).toISOString(), remaining: 3 },
      consent: { session, binding, files, engine }, after: Date.parse(task.updatedAt),
    });
    this.timer ??= setInterval(() => void this.tick().catch(() => {}), 15_000).unref();
  }

  /** Only new proposals matching a local permission are eligible. There is
   * no scan of "approved" jobs, no stored filesystem access and no retry loop. */
  async tick() {
    this.trim();
    if (this.checking || this.disposed || this.running || !this.grants.size) return;
    this.checking = true;
    try {
      await this.check();
      const owner = this.owner();
      if (!owner || !this.grants.size) return;
      const proposed = await owner.ownerTasks({ status: 'proposed', limit: 100 });
      for (const row of proposed.reverse()) {
        const task = OwnerTaskSchema.parse(row);
        if (!task.body || task.status !== 'proposed' || task.kind === 'patch' || task.laterUntil || !/^k_[\w-]+$/.test(task.id)) continue;
        const grant = [...this.grants.values()].find(({ info, after }) => info.session === task.to.session?.id &&
          info.sender === task.from.user && info.kind === task.kind && Date.parse(task.createdAt) > after);
        if (grant) return await this.start(owner, task, grant.consent, task.body, false, grant);
      }
    } finally { this.checking = false; }
  }

  private async start(owner: HubClient, task: OwnerTask, consent: Consent, instructions: string, remember: boolean, grant?: Grant) {
    if (this.running) throw new Error('One draft is running on this device. Try again when it finishes.');
    this.trim();
    if (remember && (task.kind === 'patch' || this.grants.size >= 12 || task.status !== 'proposed')) {
      throw new Error('Only new reviews or tests can use a standing permission. Limit 12 on this device.');
    }
    const { session, engine, files, binding } = consent;
    const { id, revision: expectedRevision } = task;
    const stop = new AbortController();
    this.running = { id, stop, grant };
    const ensure = async () => {
      await this.check();
      this.owner();
      stop.signal.throwIfAborted();
      if (grant && (this.grants.get(grant.info.id) !== grant || Date.parse(grant.info.expires) <= Date.now())) throw new Error('Permission ended.');
    };
    let launched = false;
    try {
      const current = await this.client.getSession(session);
      if (current.status !== 'online' || task.to.user !== current.user || binding !== this.binding(current)) {
        if (grant) this.grants.delete(grant.info.id);
        throw new Error(changed);
      }
      await ensure();
      let approval: OwnerTask;
      if (task.status === 'proposed') {
        if (grant) grant.info.remaining--;
        approval = await owner.approveTask(id, { session, expectedRevision, instructions, standing: !!grant });
      } else {
        if (grant || task.to.session?.id !== session || instructions !== (task.instructions ?? task.body) ||
          !['approved', 'failed'].includes(task.status)) throw new Error(changed);
        approval = task.status === 'failed' ? await owner.retryTask(id, { expectedRevision }) : task;
      }
      await ensure();
      const claimed = ClaimTaskResponseSchema.parse(await owner.claimTask(id, {
        expectedRevision: approval.revision, session, runner: engine,
      }));
      const { task: job, runId } = claimed;
      if (job.id !== id || job.kind !== task.kind || job.status !== 'running' || job.run?.id !== runId ||
        job.to.session?.id !== session || job.to.user !== task.to.user || job.from.user !== task.from.user ||
        job.from.id !== task.from.id || (job.instructions ?? job.body) !== instructions) throw new Error(changed);
      await ensure();
      if (remember) this.remember(consent, job, current.name);
      launched = true;
      this.completion = this.finish(owner, id, runId, { kind: task.kind, instructions, engine, files }, stop, ensure)
        .finally(() => { this.running = undefined; });
    } finally {
      if (!launched) this.running = undefined;
    }
  }

  private async finish(owner: HubClient, id: string, runId: string, draft: Draft, stop: AbortController, ensure: Guard) {
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(180_000)]);
    // A cancellation or key change stops the subprocess at the next check.
    let checking = false;
    const check = async () => {
      if (checking || signal.aborted) return;
      checking = true;
      try {
        await ensure();
        await owner.renewTask(id, { runId });
      } catch { stop.abort(); } finally { checking = false; }
    };
    const timer = setInterval(() => void check(), 5000).unref();
    try {
      const result = await this.run(draft, signal);
      await ensure();
      signal.throwIfAborted();
      await owner.completeTask(id, { runId, result });
    } catch {
      // Never expose model errors, local paths or partial output in failure messages.
      await this.check().then(() => owner.failTask(id, {
        runId, reason: stop.signal.aborted ? 'cancelled' : 'runner_error',
      })).catch(() => {});
    } finally { clearInterval(timer); }
  }
}
