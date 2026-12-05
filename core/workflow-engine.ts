import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createAiProvider } from './ai/index.ts'
import { AGENT_STAGES, AI_EFFORTS } from './ai/types.ts'
import type { AgentStage, AiEffort, AiProviderConfig, ProviderKindId } from './ai/types.ts'
import { resolveStageAgent } from './agent-selection.ts'
import type { ProviderOverride, RunOverride } from './agent-selection.ts'
import type { GithubService } from './github-service.ts'
import { ensureClone, checkoutBranch, hasChanges, commitAndPush } from './git-workspace.ts'

/**
 * Re-export of AgentStage for backward compatibility. The canonical definition lives in
 * core/ai/types.ts alongside AiProviderConfig (to avoid circular imports).
 */
export type WorkflowStageName = AgentStage

const STAGE_ORDER = AGENT_STAGES

/** Runtime list paired with the persisted task-status union, for untyped store validation. */
export const WORKFLOW_TASK_STATUSES = ['pending', 'running', 'done', 'error', 'paused'] as const
export type WorkflowTaskStatus = (typeof WORKFLOW_TASK_STATUSES)[number]

/**
 * Re-exported from core/agent-selection.ts, where the maker-checker rules now live as pure functions
 * the Electron renderer can call too (a card has to show which agent a stage *will* use, and offer
 * only the agents it may legally use, before that stage runs). Kept exported from here so existing
 * importers — core/assignment.ts, the shells — don't have to care where the rules moved.
 */
export type {
  PreviousStep,
  ProviderOverride,
  RunOverride,
  WorkflowRole,
  WorkflowRoleAssignment,
} from './agent-selection.ts'

/** Cap on finished (done/error) tasks kept around, so the persisted queue doesn't grow forever. */
const MAX_FINISHED_TASKS = 50

/** Applied to every issue that enters the workflow, so the auto-trigger poller never processes it twice. */
export const WORKFLOW_ACTIVE_LABEL = 'workflow-active'

/**
 * Fixed, value-free refusal once queue persistence has an unknown postcondition.
 *
 * The original backend error is deliberately not reused: an injected backend may include stored values
 * or credentials in its message. This text is shared by public mutations and auto-trigger so neither can
 * widen the uncertain state before the operator verifies it.
 */
export const QUEUE_PERSISTENCE_BROKEN =
  'Workflow queue persistence has an unresolved write outcome. No further queue mutation or repository ' +
  'polling is allowed. Verify the stored queue and GitHub state, clear the persistence-broken marker ' +
  'only after that check, then restart MAO.'

/** The repository identity a queued task needs after registry-only polling settings are left behind. */
export interface RepoIdentity {
  owner: string
  repo: string
}

export interface RepoRef extends RepoIdentity {
  /** Whether auto-trigger should poll this repo for new issues. Defaults to true when unset. */
  autoTrigger?: boolean
  /** Auto-trigger poll interval for this repo, in milliseconds. Defaults to the global auto-trigger interval. */
  pollIntervalMs?: number
}

export interface WorkflowStepResult {
  stage: WorkflowStageName
  agentId: string
  agentName: string
  /**
   * The AI tool the agent actually ran on, snapshotted at selection time. A provider's name is
   * operator-chosen and needn't identify its tool, so the UI pairs the two — but the provider list is
   * mutable while a stage runs (`ai:save` replaces it wholesale), so looking the kind up later can
   * describe a run by a configuration it never used, or lose it entirely if the provider was deleted.
   */
  providerKindId?: ProviderKindId
  model?: string
  effort?: AiEffort
  prompt: string
  output: string
}

export interface QueuedTask {
  id: string
  title: string
  /** Snapshot of repository identity only; polling settings belong to the registry, not durable task state. */
  repo: RepoIdentity
  stage: WorkflowStageName
  history: WorkflowStepResult[]
  status: WorkflowTaskStatus
  error?: string
  /** When false, a finished stage parks the task in 'paused' instead of auto-continuing to the next stage. */
  autoAdvance: boolean
  /** Optional task-level provider/model/effort preference — always subordinate to maker-checker. */
  providerOverride?: ProviderOverride
  /**
   * A one-shot tool/model/effort choice for the *next* stage execution only — what the Run/Retry
   * dropdowns on a board or queue card send through `retry()`/`advance()`. `runStage()` consumes and
   * clears it before doing any work, so it can never carry into the following stage or into the
   * provider's saved configuration. Persisted alongside the rest of the task on purpose: a crash
   * between the click and the run should still honour the operator's choice on resume.
   */
  nextRunOverride?: RunOverride
  /** Set while status === 'running' so the UI can show which agent/prompt is currently in flight. */
  active?: {
    agentId: string
    agentName: string
    /** Snapshotted at selection time, for the same reason as `WorkflowStepResult.providerKindId`. */
    providerKindId?: ProviderKindId
    model?: string
    effort?: AiEffort
    prompt: string
  }
  github: {
    issueNumber?: number
    issueUrl?: string
    prNumber?: number
    prUrl?: string
    branch?: string
  }
}

function buildPromptForStage(task: QueuedTask): string {
  switch (task.stage) {
    case 'issue':
      return `Draft a concise GitHub issue description for: ${task.title}`
    case 'pr':
      return `Implementation notes for a pull request that resolves this issue: ${task.title}`
    case 'review':
      return `Review the following pull request for correctness and quality: ${task.title}`
    case 'merge':
      return `Confirm this pull request is ready to merge and summarize why: ${task.title}`
  }
}

/**
 * Drops blank/absent fields so an untouched dropdown row (which posts empty strings) never counts as
 * an override, and an all-empty one collapses to `undefined` — i.e. a plain, unmodified run.
 */
function normalizeRunOverride(runOverride?: RunOverride): RunOverride | undefined {
  if (!runOverride) return undefined
  const providerId = runOverride.providerId || undefined
  const model = runOverride.model || undefined
  const effort = runOverride.effort || undefined
  if (providerId === undefined && model === undefined && effort === undefined) return undefined
  return { providerId, model, effort }
}

/**
 * The one effort check every operator-supplied override passes: `enqueue()`/`enqueueFromIssue()`'s
 * durable `ProviderOverride` and `retry()`/`advance()`'s one-shot `RunOverride` (via
 * `armRunOverride()`). Throws *before* any task mutation, so an unknown level (a typo such as
 * `mao workflow enqueue --effort turbo`) rejects the command instead of being persisted in
 * `providerOverride.effort` and later `history[].effort`, flowing into a CLI provider's argv, and
 * failing the store's `workflowTasks` read guard on a later boot. The message lists `AI_EFFORTS` so
 * every shell reports the accepted values without keeping its own copy of the list.
 *
 * Provider ids are deliberately not checked here: an enqueued pin may name a provider registered
 * later, and `resolveStageAgent()` reports an unknown one as the task's retryable error at run time.
 */
export function assertKnownEffort(effort: string | undefined): void {
  if (effort === undefined || (AI_EFFORTS as readonly string[]).includes(effort)) return
  throw new Error(`Unknown reasoning effort: ${effort} (expected one of: ${AI_EFFORTS.join(', ')})`)
}

function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 40) || 'task'
}

/**
 * Emits a `'change'` event (with the current task list) after every queue mutation. Both the
 * Electron main process and the headless CLI subscribe independently — one to persist state via a
 * MaoStore, the other to stream stage transitions to stdout — without either needing to know the
 * other exists.
 */
/**
 * What `createMaoApp`'s `confirmQueueRecovery()` actually did, decided in `core/` so both shells render one
 * answer instead of each re-deriving "did that work?" for themselves.
 *
 * Seven kinds, because each says something different about what was actually established:
 *
 * - `'replaced'` — the stored value was still unusable, the conditional write confirmed it had not moved
 *   since it was observed, and the write did not throw.
 * - `'already-readable'` — the stored queue reads normally again, so **nothing was written**. The latch
 *   is monotone, so something healed the value out of band (a hand-edit, or another process's recovery)
 *   while this process stayed halted; this process's in-memory queue is only the validated,
 *   restart-normalized subset, so persisting it would overwrite that repair with the very loss the
 *   latch exists to prevent. The operator has to restart to load it.
 * - `'restart-required'` — this process observed a whole-file read failure. Even if the file is readable
 *   now, a snapshot-backed store cannot safely write one field without serializing every startup setting
 *   over the repair. Nothing is written and this process cannot release the halt.
 * - `'superseded'` — the stored value changed between the observation and the write, so the conditional
 *   write refused and **nothing was written**. This is the kind that makes the previous one mean anything:
 *   observing immediately before an *unconditional* write still destroys a repair landing in between,
 *   which is what review of this design found.
 * - `'unverified'` — the requested action could not establish a safe replacement (for example, trying
 *   the live-session re-save while a field-only recovery halt stands). Nothing is written rather than
 *   written on a guess.
 * - `'invalid-replacement'` — the proposed replacement failed shape validation before the stored value
 *   was compared or the backend write was attempted. Nothing was written, and any queue-recovery halt
 *   stands until the replacement itself is corrected.
 * - `'write-failed'` — the write was attempted and threw, so what reached the file is unknown. The
 *   engine records the independent persistence-broken marker, all queue work stays halted, and the
 *   operator must reconcile the stored queue and GitHub state before clearing that marker and restarting.
 *
 * No kind asserts a file state the code did not establish, and none interpolates the backend's error
 * text: an I/O or parse error is free to quote the file's own bytes and `config.json` holds
 * `githubToken` in plaintext, so the reason is picked from a closed set of sentences.
 */
/**
 * Whether unattended work is halted, and the store's report saying why — what the GUI polls.
 *
 * Carries the reason rather than only a flag so the card shows the same text the CLI prints; `reason` is
 * `undefined` exactly when `required` is false.
 */
export interface QueueRecoveryState {
  required: boolean
  reason: string | undefined
  /** True when this process observed a whole-file read failure and only a restart can safely reload it. */
  restartRequired: boolean
  /** True when queue persistence has an unresolved write outcome that requires operator reconciliation. */
  persistenceBroken: boolean
}

export type QueueRecoveryOutcome =
  | { kind: 'replaced' }
  | { kind: 'already-readable' }
  | { kind: 'restart-required' }
  | { kind: 'superseded' }
  | { kind: 'unverified'; reason: string }
  | { kind: 'invalid-replacement' }
  | { kind: 'write-failed' }

/**
 * Value-free signal from the composition root that the queue persistence listener, specifically, failed.
 * Public mutators use the nominal type to roll back memory without mistaking an unrelated observer's
 * exception for a failed durable write.
 */
export class QueuePersistenceError extends Error {
  readonly writeState: 'not-written' | 'unknown'

  constructor(message: string, writeState: 'not-written' | 'unknown') {
    super(message)
    this.name = 'QueuePersistenceError'
    this.writeState = writeState
  }
}

/**
 * Checks a complete candidate queue before the engine adopts or announces it.
 *
 * The composition root supplies the store's shared write-shape check. A rejection throws synchronously,
 * before the task enters the in-memory queue and before the `'change'` persistence listener runs, so an
 * invalid candidate cannot leave behind a task that every later queue write rejects. Whole-file
 * readiness is the separate `QueueWriteReadinessProbe` below. Optional because the engine's isolated
 * unit tests and non-persisting consumers do not own a store.
 */
export type ProspectiveQueueValidator = (tasks: QueuedTask[]) => void

/**
 * Fresh preflight for public queue mutations that are about to emit a persistence write.
 *
 * `undefined` means the whole settings file was readable. A string is a value-free operator report for
 * a whole-file failure; the engine latches it before any in-memory mutation, because continuing after a
 * later repair would let a snapshot-backed store overwrite that repair with its startup state.
 */
export type QueueWriteReadinessProbe = () => string | undefined

function repoIdentity(repo: RepoIdentity): RepoIdentity {
  return { owner: repo.owner, repo: repo.repo }
}

export class WorkflowEngine extends EventEmitter {
  private queue: QueuedTask[] = []
  private providers: AiProviderConfig[] = []
  private processing = false
  private github: GithubService
  private validateProspectiveQueue: ProspectiveQueueValidator | undefined
  private queueWriteReadinessProbe: QueueWriteReadinessProbe | undefined
  private githubToken = ''
  private workspaceRoot = ''
  /**
   * Set when a `'change'` listener cannot durably record queue state, or rehydrated from the independent
   * marker a prior process wrote for that condition. At that point memory, disk and GitHub
   * may disagree, and continuing would only widen the gap — most dangerously, a restart could reload
   * stale state and re-run GitHub work that already happened. Queue mutation, polling and
   * `processQueue()` all refuse once this is set; callers should surface `isPersistenceBroken()` /
   * `getPersistenceError()` to an operator rather than silently retrying.
   */
  private persistenceBroken: Error | undefined
  /**
   * The store's own operator-facing report for an unreadable `workflowTasks`, held verbatim — not a
   * boolean, so every refused mutation, `mao run`'s refusal and the GUI's card say the same words.
   *
   * A field-level queue problem is set by `createMaoApp()` before it subscribes the persistence listener
   * and before `restore()`. A late whole-file failure is set by auto-trigger or by the fresh readiness
   * probe every public queue mutator runs before changing memory. Both are monotone for this process.
   * Boot recovery may clear the first only after its conditional replacement lands. The second requires
   * restart: a snapshot-backed FileStore cannot safely write after an external repair because it would
   * restore every other setting from its startup snapshot too.
   *
   * The stage loop and `'change'` backstop still read this field only. An in-flight task that meets a
   * whole-file failure at its entry notification reaches `notifyAfterStage`, which records the separate
   * persistence-broken state; probing again inside notify would misclassify recovery writes and add a
   * whole-config parse to every stage transition.
   */
  private queueRecoveryReason: string | undefined
  /**
   * Monotone companion to `queueRecoveryReason` for a whole-file read failure.
   *
   * A snapshot-backed store cannot safely write again after an external repair: even a field-scoped
   * write serializes the process's complete startup snapshot over the repaired settings. Remembering
   * the origin separately matters when the repaired file is readable but its queue field is still
   * malformed — the current store problem alone would otherwise make recovery look safe again.
   */
  private queueRecoveryRestartRequired = false

  constructor(
    github: GithubService,
    validateProspectiveQueue?: ProspectiveQueueValidator,
    queueWriteReadinessProbe?: QueueWriteReadinessProbe,
  ) {
    super()
    this.github = github
    this.validateProspectiveQueue = validateProspectiveQueue
    this.queueWriteReadinessProbe = queueWriteReadinessProbe
  }

  setProviders(providers: AiProviderConfig[]) {
    this.providers = providers
  }

  /** Needed (alongside setWorkspaceRoot) to clone/push over authenticated HTTPS for real code-edit PRs. */
  setGithubToken(token: string) {
    this.githubToken = token
  }

  /** Local directory where repos get cloned so CLI agents can make real file edits. Unset = notes-only PRs. */
  setWorkspaceRoot(root: string) {
    this.workspaceRoot = root
  }

  private notify() {
    this.emit('change', this.queue)
  }

  /**
   * Roll back only a persistence refusal known to precede the backend write. An arbitrary backend throw
   * has an unknown postcondition: it may have durably written and then failed, so retain memory and set
   * the persistence-broken marker instead of choosing either side as truth.
   */
  private notifyPublicMutation(rollback: () => void) {
    try {
      this.notify()
    } catch (error) {
      if (error instanceof QueuePersistenceError) {
        if (error.writeState === 'not-written') rollback()
        else this.recordPersistenceBroken(error)
      }
      throw error
    }
  }

  private recordPersistenceBroken(error: Error) {
    this.persistenceBroken = error
    try {
      this.emit('persistence-broken', error)
    } catch {
      // The in-memory flag above is authoritative for this process even if the independent marker write
      // also fails or another listener throws.
    }
  }

  getTasks(): QueuedTask[] {
    return this.queue
  }

  /** True while current or prior-process queue persistence needs operator reconciliation. */
  isPersistenceBroken(): boolean {
    return this.persistenceBroken !== undefined
  }

  /** The safe current-process failure or fixed prior-marker diagnostic behind the block, if any. */
  getPersistenceError(): Error | undefined {
    return this.persistenceBroken
  }

  /**
   * Carries a prior process's durable marker into this engine without emitting the marker event again.
   * The block is monotone for this process: clearing the file in another process is followed by a fresh
   * MAO start, which is the only way to reload and reconcile the durable queue safely.
   */
  requirePersistenceRecovery() {
    if (this.persistenceBroken === undefined) {
      this.persistenceBroken = new QueuePersistenceError(QUEUE_PERSISTENCE_BROKEN, 'unknown')
    }
  }

  /**
   * Records a newly discovered queue write with an unknown postcondition.
   *
   * Unlike `requirePersistenceRecovery()`, which rehydrates a marker that already exists, this emits
   * `'persistence-broken'` so the composition root can create that marker. Recovery's conditional write
   * goes through `MaoStore` directly rather than the normal `'change'` listener, so its catch has to use
   * this explicit bridge or a successful-looking restart could resume from an indeterminate queue.
   */
  markPersistenceBroken() {
    if (this.persistenceBroken === undefined) {
      this.recordPersistenceBroken(new QueuePersistenceError(QUEUE_PERSISTENCE_BROKEN, 'unknown'))
    }
  }

  /**
   * Latches the queue as unreadable. Reasons are stable within one severity; a first whole-file outage
   * upgrades both the flag and the operator guidance so a stale field-only recovery instruction cannot
   * survive after restart becomes mandatory.
   */
  requireQueueRecovery(reason: string, { restartRequired = false }: { restartRequired?: boolean } = {}) {
    if (restartRequired && !this.queueRecoveryRestartRequired) {
      this.queueRecoveryReason = reason
      this.queueRecoveryRestartRequired = true
      return
    }
    if (this.queueRecoveryReason === undefined) this.queueRecoveryReason = reason
  }

  /**
   * Whether unattended work is halted, read from the field alone and **never** by probing the store.
   *
   * The field-only contract here is load-bearing, not a micro-optimisation: this query is used by the
   * processing loop and the persistence backstop, where observing the store would either add a full-file
   * parse to every stage or deadlock the recovery write. Public mutators do their one fresh preflight in
   * `assertQueueWritable()` instead, immediately before the persistence write they already imply.
   */
  isQueueRecoveryLatched(): boolean {
    return this.queueRecoveryReason !== undefined
  }

  /** The operator-facing reason unattended work is halted, or `undefined` when it is not. */
  getQueueRecoveryReason(): string | undefined {
    return this.queueRecoveryReason
  }

  /** True once this process has observed a whole-file read failure; monotone until process restart. */
  isQueueRecoveryRestartRequired(): boolean {
    return this.queueRecoveryRestartRequired
  }

  /**
   * Refuses a queue mutation while the stored queue is unreadable.
   *
   * Called at the top of every public mutator — before any queue change and before `notify()` — rather
   * than inside `notify()` itself. Gating `notify()` would be the tidier chokepoint and is wrong:
   * `notifyAfterStage()` reads a throwing `'change'` listener as a *persistence* failure and would
   * escalate this read-shape halt into a bogus `persistenceBroken`, which is precisely the
   * misdiagnosis this latch is kept separate from the persistence-broken marker to avoid.
   */
  private assertQueueWritable() {
    // An unknown write result may already have adopted this very mutation in memory or on disk. Any
    // later mutation can persist it a second time (auto-trigger is especially dangerous because its
    // best-effort label was skipped when the first enqueue threw). Stop before probing or changing
    // anything; recovery requires operator reconciliation and a fresh process.
    if (this.persistenceBroken !== undefined) throw new Error(QUEUE_PERSISTENCE_BROKEN)

    // Probe before returning an existing field-only latch. A process can boot with a recoverable queue
    // field problem and later lose the whole file; that later failure must upgrade the latch to
    // restart-only or a repaired-but-still-malformed queue could reopen the stale-snapshot write path.
    if (!this.queueRecoveryRestartRequired) {
      const newlyBlocked = this.queueWriteReadinessProbe?.()
      if (newlyBlocked !== undefined) {
        // Monotone for this process. A FileStore still holds its constructor snapshot; letting the
        // process continue after an external repair would rewrite that complete snapshot over the
        // repaired file. Only a restart can load the complete repaired settings and queue together.
        this.requireQueueRecovery(newlyBlocked, { restartRequired: true })
      }
    }
    if (this.queueRecoveryReason !== undefined) throw new Error(this.queueRecoveryReason)
  }

  /**
   * Releases a field-only halt. Called by `createMaoApp`'s `confirmQueueRecovery()` and **only** after
   * it has confirmed the replacing write actually landed. A whole-file-origin halt cannot be cleared.
   *
   * Deliberately not a method that writes: the write must be conditional on the stored value not having
   * moved since it was observed, which needs the store, and the engine holds none (architecture rule 3).
   * Clearing is therefore the *last* step of that sequence — clearing first and writing after would leave
   * a released engine over a queue that was never replaced.
   */
  clearQueueRecovery(): boolean {
    if (this.queueRecoveryRestartRequired) return false
    this.queueRecoveryReason = undefined
    return true
  }

  /** Removes all finished (done/error) tasks immediately. */
  clearCompleted() {
    // Gated even though the in-memory queue is harmless: it emits `'change'`, so leaving it open would
    // let a GUI "Clear completed" click replace the unreadable stored value with no confirmation at all.
    this.assertQueueWritable()
    const previous = this.queue
    this.queue = this.queue.filter((t) => t.status !== 'done' && t.status !== 'error')
    this.notifyPublicMutation(() => {
      this.queue = previous
    })
  }

  /** Keeps only the most recent MAX_FINISHED_TASKS done/error tasks, dropping older ones. */
  private pruneFinishedTasks() {
    const finishedIds = this.queue
      .filter((t) => t.status === 'done' || t.status === 'error')
      .map((t) => t.id)
    const excess = finishedIds.length - MAX_FINISHED_TASKS
    if (excess <= 0) return
    const toDrop = new Set(finishedIds.slice(0, excess))
    this.queue = this.queue.filter((t) => !toDrop.has(t.id))
  }

  /**
   * Loads previously-persisted tasks (e.g. after an app restart). Does NOT resume processing on its
   * own — callers that are only inspecting or reconfiguring state (e.g. a one-shot CLI command like
   * `mao config show`) must not have that trigger real GitHub/AI-provider calls as a side effect.
   * Pass resume: true (or call resumeProcessing() once ready) for long-lived processes that should
   * pick back up where they left off, such as the Electron main process or `mao run`.
   *
   * This method normalizes migrations but does not validate task shapes. Production callers must pass
   * the already-filtered subset returned by the store read guard.
   */
  restore(tasks: QueuedTask[], options: { resume?: boolean } = {}) {
    this.queue = tasks.map((task) => ({
      ...task,
      repo: repoIdentity(task.repo),
      autoAdvance: task.autoAdvance ?? true,
      active: undefined,
      status: task.status === 'running' ? 'pending' : task.status,
    }))
    this.pruneFinishedTasks()
    if (options.resume) this.resumeProcessing()
  }

  /** Kicks off processing of any 'pending' tasks currently in the queue. Safe to call when already processing. */
  resumeProcessing() {
    void this.processQueue()
  }

  /**
   * Validates a one-shot run override and arms it for exactly the next stage execution. Deliberately
   * runs *before* any task mutation: a bad choice (unknown provider, an effort level this build
   * doesn't know, a pick maker-checker forbids) rejects the `retry()`/`advance()` call outright, so
   * the operator sees why on the card they just clicked instead of the task quietly landing in
   * 'error'. Passing no override clears any previously armed one — a plain run stays a plain run.
   */
  private armRunOverride(task: QueuedTask, runOverride?: RunOverride) {
    const normalized = normalizeRunOverride(runOverride)
    assertKnownEffort(normalized?.effort)
    // Dry-run the real selection so an impossible choice fails here rather than mid-stage. Only when
    // an override is actually present: an unmodified retry must stay retryable even with no provider
    // registered, which runStage() already reports as the task's error exactly as it does today.
    if (normalized) {
      resolveStageAgent(this.providers, {
        stage: task.stage,
        previous: task.history[task.history.length - 1],
        override: task.providerOverride,
        oneShot: normalized,
      })
    }
    task.nextRunOverride = normalized
  }

  /**
   * Re-attempts the current stage of a failed task, optionally with a one-shot tool/model/effort
   * override applied to that single execution and nothing after it (see `RunOverride`).
   */
  retry(taskId: string, runOverride?: RunOverride): QueuedTask {
    this.assertQueueWritable()
    const task = this.queue.find((t) => t.id === taskId)
    if (!task) throw new Error(`Unknown task: ${taskId}`)
    if (task.status !== 'error') throw new Error(`Task is not in an error state: ${task.status}`)

    const previous = {
      status: task.status,
      error: task.error,
      nextRunOverride: task.nextRunOverride,
    }
    this.armRunOverride(task, runOverride)
    task.status = 'pending'
    task.error = undefined
    this.notifyPublicMutation(() => {
      task.status = previous.status
      task.error = previous.error
      task.nextRunOverride = previous.nextRunOverride
    })
    void this.processQueue()
    return task
  }

  /**
   * Manually runs the current stage of a task that is parked in 'paused' (autoAdvance === false),
   * optionally with a one-shot tool/model/effort override for that single execution.
   */
  advance(taskId: string, runOverride?: RunOverride): QueuedTask {
    this.assertQueueWritable()
    const task = this.queue.find((t) => t.id === taskId)
    if (!task) throw new Error(`Unknown task: ${taskId}`)
    if (task.status !== 'paused') throw new Error(`Task is not paused: ${task.status}`)

    const previous = {
      status: task.status,
      nextRunOverride: task.nextRunOverride,
    }
    this.armRunOverride(task, runOverride)
    task.status = 'pending'
    this.notifyPublicMutation(() => {
      task.status = previous.status
      task.nextRunOverride = previous.nextRunOverride
    })
    void this.processQueue()
    return task
  }

  /** Toggles whether a task auto-continues to the next stage on its own, or waits for a manual advance(). */
  setAutoAdvance(taskId: string, autoAdvance: boolean): QueuedTask {
    this.assertQueueWritable()
    const task = this.queue.find((t) => t.id === taskId)
    if (!task) throw new Error(`Unknown task: ${taskId}`)
    const previous = task.autoAdvance
    task.autoAdvance = autoAdvance
    this.notifyPublicMutation(() => {
      task.autoAdvance = previous
    })
    return task
  }

  /**
   * Validates and adopts a new task before emitting the change that persists it.
   *
   * Later queue mutators rely on new tasks passing this check and restored tasks already having passed
   * the store read guard. `restore()` normalizes but does not validate. A new mutator that can introduce
   * another shape must validate before it changes the live queue too.
   */
  private appendTask(task: QueuedTask): QueuedTask {
    const prospective = [...this.queue, task]
    // The validator is deliberately before the assignment and notify. If it rejects, both the live queue
    // and every listener remain untouched; there is therefore nothing for processQueue() to run or for a
    // later notifyAfterStage() to misdiagnose as a durable persistence failure.
    this.validateProspectiveQueue?.(prospective)
    const previous = this.queue
    this.queue = prospective
    this.notifyPublicMutation(() => {
      this.queue = previous
    })
    void this.processQueue()
    return task
  }

  /**
   * Queues a new task at the 'issue' stage. An unknown `providerOverride.effort` throws before the
   * queue changes (see `assertKnownEffort()`).
   */
  enqueue(title: string, repo: RepoRef, autoAdvance = true, providerOverride?: ProviderOverride): QueuedTask {
    this.assertQueueWritable()
    assertKnownEffort(providerOverride?.effort)
    const task: QueuedTask = {
      id: randomUUID(),
      title,
      repo: repoIdentity(repo),
      stage: STAGE_ORDER[0],
      history: [],
      status: 'pending',
      autoAdvance,
      providerOverride,
      github: {},
    }
    return this.appendTask(task)
  }

  /**
   * Starts the pipeline at the 'pr' stage for an issue that already exists on GitHub (e.g. human-filed).
   * `autoAdvance` defaults to true to preserve auto-trigger's existing unattended behavior — pass false
   * to pause after each stage (see `advance()`/`setAutoAdvance()`) instead of running straight through
   * to an unattended merge.
   */
  enqueueFromIssue(
    issueNumber: number,
    issueUrl: string,
    title: string,
    repo: RepoRef,
    autoAdvance = true,
    providerOverride?: ProviderOverride,
  ): QueuedTask {
    // The exact call review of PR #69 reproduced: auto-trigger ticks immediately after boot, and without
    // this the first poll's notify() would overwrite the unreadable queue AND start a real pipeline.
    this.assertQueueWritable()
    assertKnownEffort(providerOverride?.effort)
    const task: QueuedTask = {
      id: randomUUID(),
      title,
      repo: repoIdentity(repo),
      stage: 'pr',
      history: [],
      status: 'pending',
      autoAdvance,
      providerOverride,
      github: { issueNumber, issueUrl },
    }
    return this.appendTask(task)
  }

  /**
   * Resolves which agent runs this task's current stage, with `model`/`effort` applied on a copy so
   * the stored provider config is never mutated. The rules themselves — maker-checker, per-role
   * pins, `allowedStages`, and the stricter handling of a one-shot pick — live in
   * core/agent-selection.ts so the renderer can preview and filter with the same code the engine
   * runs; see `resolveStageAgent()` there for the full contract.
   *
   * `oneShot` is the override armed by `retry()`/`advance()` for this single execution.
   */
  private selectAgent(task: QueuedTask, oneShot?: RunOverride): AiProviderConfig {
    return resolveStageAgent(this.providers, {
      stage: task.stage,
      previous: task.history[task.history.length - 1],
      override: task.providerOverride,
      oneShot,
    })
  }

  private async processQueue() {
    if (this.processing) return
    // Persistence is confirmed broken (see `persistenceBroken`) — refuse to run more stages until
    // the process restarts. Continuing would only produce more in-memory state the store can't
    // durably reflect.
    if (this.persistenceBroken) return
    // The stored queue is unreadable, so this process cannot tell what was already in flight. Refuse to
    // run any stage — this is the chokepoint `mao run` reaches through its unconditional
    // resumeProcessing(), and every GitHub write in the repo is reachable only from here.
    if (this.queueRecoveryReason !== undefined) return
    this.processing = true
    try {
      let advanced = true
      while (advanced) {
        advanced = false
        for (const task of this.queue) {
          if (this.persistenceBroken) return
          if (this.queueRecoveryReason !== undefined) return
          if (task.status !== 'pending') continue
          await this.runStage(task)
          advanced = true
        }
      }
    } finally {
      this.processing = false
    }
  }

  private async runStage(task: QueuedTask) {
    task.status = 'running'
    // A one-shot override belongs to exactly this execution. Read it out and clear it from the task
    // up front — before the entry notify() persists anything, and before any await — so that neither
    // a failure in this stage nor the next stage auto-advancing can silently reuse a choice the
    // operator made for a single run. That includes a rejection from the permission preflight below:
    // keeping it armed for the retry would only look like it survived, because retry()/advance()
    // re-arm from their own argument, so the plain retry an operator actually clicks would discard it
    // anyway (see armRunOverride) while the card kept advertising an agent that run would not use.
    const oneShot = task.nextRunOverride
    task.nextRunOverride = undefined
    try {
      // Entry notify lives inside the try: a throwing 'change' listener (e.g. createMaoApp's
      // synchronous store.set) must land the task in 'error' via the catch below instead of
      // leaving it stuck at 'running' forever with no path back to retry().
      this.notify()

      // Preflight before anything external happens — no AI provider call, no git clone or push, no
      // GitHub write. This is the single chokepoint every execution path funnels through (direct
      // enqueue, auto-trigger's enqueueFromIssue, restore/resume, retry(), advance()), so a repo whose
      // access was revoked after registration, or one enqueued around the registration check, still
      // cannot reach a write. A failure throws into the catch below: status 'error' at the *same*
      // stage, so retry() re-runs it unchanged once the grant is restored. Transient lookup failures
      // (rate limit, 5xx, the 60s request deadline) surface the same way rather than hanging.
      await this.github.assertRepoWorkflowWritable(task.repo.owner, task.repo.repo)
      this.assertQueueWritable()

      const agentConfig = this.selectAgent(task, oneShot)
      const usesCodeEdits = task.stage === 'pr' && agentConfig.kind === 'cli' && !!this.workspaceRoot
      task.active = {
        agentId: agentConfig.id,
        agentName: agentConfig.name,
        providerKindId: agentConfig.providerKindId,
        model: agentConfig.model,
        effort: agentConfig.effort,
        prompt: usesCodeEdits ? 'Preparing local checkout…' : buildPromptForStage(task),
      }
      this.notify()

      let output: string
      let prompt = task.active.prompt

      if (usesCodeEdits) {
        const result = await this.runPrWithCodeEdits(task, agentConfig)
        output = result.output
        prompt = result.prompt
      } else {
        prompt = buildPromptForStage(task)
        const provider = createAiProvider(agentConfig)
        output = await provider.run(prompt, { model: agentConfig.model, effort: agentConfig.effort })
        this.assertQueueWritable()
        await this.applyGithubAction(task, output)
      }

      task.history.push({
        stage: task.stage,
        agentId: agentConfig.id,
        agentName: agentConfig.name,
        providerKindId: agentConfig.providerKindId,
        model: agentConfig.model,
        effort: agentConfig.effort,
        prompt,
        output,
      })

      const nextStage = STAGE_ORDER[STAGE_ORDER.indexOf(task.stage) + 1]
      if (nextStage) {
        task.stage = nextStage
        task.status = task.autoAdvance ? 'pending' : 'paused'
      } else {
        task.status = 'done'
      }
    } catch (err) {
      task.status = 'error'
      task.error = err instanceof Error ? err.message : String(err)
    }
    task.active = undefined
    this.pruneFinishedTasks()
    this.notifyAfterStage(task)
  }

  /**
   * Persists the just-finished stage's outcome, guarding against a throwing `'change'` listener.
   * A single failure (whether from the entry notify inside `runStage`'s try, or this exit notify)
   * degrades the task to `'error'` and retries once — `task.active` is already cleared by this
   * point, so a failure caused by transiently-unserializable in-flight data (e.g. a large prompt)
   * won't repeat. If the retry *also* throws, persistence is confirmed broken: the on-disk store
   * can no longer be trusted to reflect this task's real status, and pretending otherwise risks a
   * restart-with-resume replaying GitHub work that already happened. Record it via
   * `persistenceBroken` (surfaced through `isPersistenceBroken()`/`getPersistenceError()`) so
   * `processQueue()` stops running further stages instead of silently continuing — and emit
   * `'persistence-broken'` so a host can record that fact in independent durable storage
   * (`createMaoApp` writes a marker file outside `MaoStore`) even though the *normal* queue-persisting
   * write path is the one that just failed twice.
   */
  private notifyAfterStage(task: QueuedTask) {
    try {
      this.notify()
      return
    } catch (err) {
      task.status = 'error'
      task.error = err instanceof Error ? err.message : String(err)
    }
    try {
      this.notify()
    } catch (err) {
      const persistErr = err instanceof Error ? err : new Error(String(err))
      this.recordPersistenceBroken(persistErr)
    }
  }

  /** Lets a CLI agent make real file edits in a local clone, then pushes them as the PR branch. */
  private async runPrWithCodeEdits(
    task: QueuedTask,
    agentConfig: AiProviderConfig,
  ): Promise<{ output: string; prompt: string }> {
    if (!this.githubToken) throw new Error('GitHub token is not configured')
    const { owner, repo } = task.repo

    const branch = `workflow/${task.github.issueNumber ?? task.id.slice(0, 8)}-${slugify(task.title)}`
    this.assertQueueWritable()
    const dir = await ensureClone(this.workspaceRoot, owner, repo, this.githubToken)
    this.assertQueueWritable()
    const base = await this.github.getDefaultBranch(owner, repo)
    this.assertQueueWritable()
    await checkoutBranch(dir, base, branch)
    this.assertQueueWritable()

    const prompt =
      `You are working inside a real local git checkout of ${owner}/${repo}, currently on a ` +
      `fresh branch off ${base}. Implement the following issue by editing the actual project files in ` +
      `this directory. Do not commit or push — that is handled separately.\n\nIssue: ${task.title}` +
      (task.github.issueUrl ? `\n${task.github.issueUrl}` : '')
    if (task.active) task.active.prompt = prompt
    this.notify()

    const output = await createAiProvider(agentConfig).run(prompt, {
      cwd: dir,
      allowToolUse: true,
      model: agentConfig.model,
      effort: agentConfig.effort,
    })
    this.assertQueueWritable()

    const changed = await hasChanges(dir)
    this.assertQueueWritable()
    if (changed) {
      await commitAndPush(
        dir,
        branch,
        `feat(workflow): ${task.title}`,
        () => this.assertQueueWritable(),
      )
      this.assertQueueWritable()
      const body = task.github.issueNumber ? `${output}\n\nCloses #${task.github.issueNumber}` : output
      const pr = await this.github.createPullRequest(owner, repo, branch, base, task.title, body)
      task.github.branch = branch
      task.github.prNumber = pr.number
      task.github.prUrl = pr.html_url
      this.assertQueueWritable()
    } else {
      // Agent made no real edits (declined, or nothing to change) — fall back to a notes-only PR.
      await this.applyGithubAction(task, output)
    }

    return { output, prompt }
  }

  private async applyGithubAction(task: QueuedTask, output: string) {
    const { owner, repo } = task.repo
    this.assertQueueWritable()

    switch (task.stage) {
      case 'issue': {
        const issue = await this.github.createIssue(owner, repo, task.title, output)
        task.github.issueNumber = issue.number
        task.github.issueUrl = issue.html_url
        this.assertQueueWritable()
        await this.github.addLabel(owner, repo, issue.number, WORKFLOW_ACTIVE_LABEL).catch(() => {})
        this.assertQueueWritable()
        break
      }
      case 'pr': {
        const branch = `workflow/${task.github.issueNumber ?? task.id.slice(0, 8)}-${slugify(task.title)}`
        const { base } = await this.github.createBranch(
          owner,
          repo,
          branch,
          () => this.assertQueueWritable(),
        )
        this.assertQueueWritable()
        await this.github.commitFile(
          owner,
          repo,
          branch,
          `workflow-notes/${task.github.issueNumber ?? task.id}.md`,
          output,
          `docs(workflow): Add implementation notes for ${task.title}`,
          () => this.assertQueueWritable(),
        )
        this.assertQueueWritable()
        const body = task.github.issueNumber ? `${output}\n\nCloses #${task.github.issueNumber}` : output
        const pr = await this.github.createPullRequest(owner, repo, branch, base, task.title, body)
        task.github.branch = branch
        task.github.prNumber = pr.number
        task.github.prUrl = pr.html_url
        this.assertQueueWritable()
        break
      }
      case 'review': {
        if (!task.github.prNumber) throw new Error('No pull request to review')
        await this.github.reviewPullRequest(owner, repo, task.github.prNumber, output)
        this.assertQueueWritable()
        break
      }
      case 'merge': {
        if (!task.github.prNumber) throw new Error('No pull request to merge')

        const checksStatus = await this.github.getChecksStatus(owner, repo, task.github.prNumber)
        this.assertQueueWritable()
        if (checksStatus === 'pending') throw new Error('CI checks are still running — retry once they complete')
        if (checksStatus === 'failure') throw new Error('CI checks failed — merge blocked')

        await this.github.mergePullRequest(owner, repo, task.github.prNumber, `Merge: ${task.title}`)
        this.assertQueueWritable()
        await this.github.commentOnIssue(owner, repo, task.github.prNumber, output).catch(() => {})
        this.assertQueueWritable()
        break
      }
    }
  }
}
