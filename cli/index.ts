#!/usr/bin/env node
import path from 'node:path'
import { Command } from 'commander'
import { createMaoApp, type MaoApp } from '../core/app.ts'
import { startAutoTrigger } from '../core/auto-trigger.ts'
import {
  describeHealedStoredValue,
  DESIGN_IDS,
  FileStore,
  isDesignId,
  type DesignId,
  type StoredValueProblem,
  type ThemePreference,
} from '../core/store.ts'
import { defaultDataDir } from '../core/paths.ts'
import { clearPersistenceBrokenMarker, hasPersistenceBrokenMarker } from '../core/persistence-guard.ts'
import { runSwarm, SwarmRepositoryPathError } from '../core/swarm-runner.ts'
import { describeUnverifiedGrants } from '../core/repo-capabilities.ts'
import { sameRepoRef } from '../core/repo-registry.ts'
import { importProvidersFromFile } from '../core/provider-import.ts'
import { AI_EFFORTS, type AiEffort } from '../core/ai/types.ts'
import {
  createModelCatalogMaintainer,
  describeModelCatalog,
  describeModelCatalogRefresh,
  readModelCatalog,
  startModelCatalogRefresher,
} from '../core/model-catalog.ts'
import {
  DISCOVERABLE_PROVIDER_KINDS,
  parseDiscoverableKind,
  providerOptionsWithCatalog,
} from '../core/ai/provider-options.ts'
import {
  QUEUE_PERSISTENCE_BROKEN,
  type QueuedTask,
  type RepoRef,
  type RunOverride,
} from '../core/workflow-engine.ts'
import { LANGUAGE_PREFERENCES, isLanguagePreference } from '../core/ui-language.ts'

function log(...args: unknown[]) {
  console.log('[mao]', ...args)
}

function logErr(...args: unknown[]) {
  console.error('[mao]', ...args)
}

function printJson(value: unknown) {
  console.log(JSON.stringify(value, null, 2))
}

/**
 * Builds the one-shot override for `workflow retry` / `workflow advance` — the CLI equivalent of the
 * Tool/Model/Effort dropdowns on a board card. It applies to that single stage execution only and
 * never touches the task's stored `providerOverride` pin. The engine validates the values (unknown
 * provider id, unknown effort, or a pick maker-checker forbids all reject the command outright), so
 * this only has to shape them.
 */
/** `--effort` help text, derived from `AI_EFFORTS` so it cannot drift from what the engine accepts. */
const EFFORT_CHOICES = AI_EFFORTS.map((effort) => `"${effort}"`).join(', ')

function buildRunOverride(opts: { provider?: string; model?: string; effort?: string }): RunOverride | undefined {
  if (opts.provider === undefined && opts.model === undefined && opts.effort === undefined) return undefined
  return { providerId: opts.provider, model: opts.model, effort: opts.effort as AiEffort | undefined }
}

/** Resolves the same per-user data directory `loadApp()` boots against, for commands that need it directly (e.g. the persistence-broken marker). */
function resolveDataDir(): string {
  return process.env.MAO_DATA_DIR || defaultDataDir()
}

/**
 * Every command boots a fresh app instance against the on-disk store — the CLI is stateless between
 * invocations. `resume` defaults to false so that inspecting or reconfiguring state (e.g. `mao config
 * show`) never has the side effect of resuming real GitHub/AI-provider calls left over from a
 * previous `mao run`. `run` passes false too: it resumes by itself, after attaching its stdout listener.
 */
function loadApp(resume = false): MaoApp {
  const dataDir = resolveDataDir()
  const store = new FileStore(path.join(dataDir, 'config.json'))
  const workspaceRoot = path.join(dataDir, 'workspaces')
  return createMaoApp({ store, workspaceRoot, dataDir, resume })
}

const program = new Command()
program
  .name('mao')
  .description('Headless CLI for the mao GitHub/AI workflow engine — same core logic as the Electron app.')
  .version('0.1.0')

// --- config ---------------------------------------------------------------

const config = program.command('config').description('Manage stored credentials and settings')

config
  .command('set-token <token>')
  .description('Set the GitHub token used for API calls and authenticated git operations')
  .action((token: string) => {
    const { store, githubService, workflowEngine } = loadApp()
    store.set('githubToken', token)
    githubService.setToken(token)
    workflowEngine.setGithubToken(token)
    log('GitHub token saved')
  })

config
  .command('import-providers <file>')
  .description('Load AI provider configs from a JSON file (array of AiProviderConfig)')
  .action((file: string) => {
    const { store } = loadApp()
    importProvidersFromFile(file, store, (message) => log(message))
  })

config
  .command('set-theme <theme>')
  .description('Set the UI color scheme preference (light, dark, or system) — read by the Electron GUI')
  .action((theme: string) => {
    if (theme !== 'light' && theme !== 'dark' && theme !== 'system') {
      throw new Error(`Invalid theme "${theme}" — expected one of: light, dark, system`)
    }
    const { store } = loadApp()
    store.set('theme', theme as ThemePreference)
    log(`Theme preference set to ${theme}`)
  })

config
  .command('set-design <design>')
  .description(`Set the UI design preset (${DESIGN_IDS.join(', ')}) — read by the Electron GUI`)
  .action((design: string) => {
    if (!isDesignId(design)) {
      throw new Error(`Invalid design "${design}" — expected one of: ${DESIGN_IDS.join(', ')}`)
    }
    const { store } = loadApp()
    const priorProblem = store.problems().find((problem) => problem.field === 'design')
    store.set('design', design as DesignId)
    log(`Design preset set to ${design}`)
    if (priorProblem !== undefined) log(describeHealedStoredValue(priorProblem))
  })

config
  .command('set-language <language>')
  .description(
    `Set the UI language preference (${LANGUAGE_PREFERENCES.join(', ')}) — read by the Electron GUI. ` +
      "'system' follows the OS's preferred languages; CLI output itself stays in English",
  )
  .action((language: string) => {
    if (!isLanguagePreference(language)) {
      throw new Error(`Invalid language "${language}" — expected one of: ${LANGUAGE_PREFERENCES.join(', ')}`)
    }
    const { store } = loadApp()
    const priorProblem = store.problems().find((problem) => problem.field === 'language')
    store.set('language', language)
    log(`Language preference set to ${language}`)
    if (priorProblem !== undefined) log(describeHealedStoredValue(priorProblem))
  })

config
  .command('show')
  .description('Print the current stored config (secrets redacted)')
  .action(() => {
    const { store, workflowEngine } = loadApp()
    printJson({
      githubToken: store.get('githubToken') ? '[set]' : '[unset]',
      githubRepos: store.get('githubRepos'),
      aiProviders: store.get('aiProviders').map((p) => ({ ...p, apiKey: p.apiKey ? '[set]' : undefined })),
      theme: store.get('theme'),
      design: store.get('design'),
      language: store.get('language'),
      workflowPersistenceBroken: hasPersistenceBrokenMarker(resolveDataDir()),
      // A separate fact from the line above, never folded into it: that one means a prior process could
      // no longer *write* the queue, this one that this process cannot *read* it. Reporting a read-shape
      // problem as a write failure would send the operator to `clear-persistence-broken`, which cannot
      // describe or fix it.
      workflowQueueRecoveryRequired: workflowEngine.isQueueRecoveryLatched(),
      workflowQueueRestartRequired: workflowEngine.isQueueRecoveryRestartRequired(),
      // Otherwise this command reports a value that is not in the file: a `githubRepos` the schema
      // cannot use is answered as `[]` above, and the guard's own warning goes to stderr, which
      // `config show 2>/dev/null` discards. Same list the GUI polls over `app:storeProblems`.
      storeProblems: store.problems(),
    })
  })

config
  .command('clear-persistence-broken')
  .description(
    'Clear the marker that blocks queue mutation, polling and resume after a confirmed queue ' +
      'persistence failure (see ' +
      'AGENTS.md). Only run this after verifying by hand — via `mao workflow list` and the target ' +
      "repo's actual GitHub state — that no queued task will duplicate work if resumed.",
  )
  .action(() => {
    const dataDir = resolveDataDir()
    if (!hasPersistenceBrokenMarker(dataDir)) {
      log('workflowPersistenceBroken is already false — nothing to clear.')
      return
    }
    // clearPersistenceBrokenMarker() reports the actual postcondition (is the marker confirmed
    // gone?), not just whether the removal call happened to avoid throwing — a permission or I/O
    // failure leaving the marker in place must surface as a real failure here, never a false
    // "cleared" that would let the operator believe auto-resume is safe again when it isn't.
    if (!clearPersistenceBrokenMarker(dataDir)) {
      throw new Error(
        `Failed to clear workflowPersistenceBroken — the marker file is still present at ${dataDir}. ` +
          'Queue mutation, polling and resume remain blocked. Check filesystem permissions and try again.',
      )
    }
    log('Cleared workflowPersistenceBroken. Restart MAO to reload and resume the verified queue.')
  })

/**
 * Says what a repository-list write healed, for the two commands that perform one.
 *
 * `mao repos remove` against an unusable stored value matches nothing, so `No tracked repo matches …`
 * was all it said — while the write it had just performed was the recovery the store's own report told
 * the operator to run. Left there, the one command that always heals reads like a no-op.
 *
 * What it healed comes from core (`describeHealedStoredValue`) rather than being spelled here, because
 * the kinds are not the same event: a wrong container was *replaced*, while an array's unusable entries
 * were *dropped* and its readable repositories kept. Calling the second a replacement describes a
 * destructive write that did not happen, to an operator who has no other way to find out.
 *
 * Scoped to the one field these commands write. Walking every prior problem credited this command with
 * an `aiProviders` or `workflowTasks` value that another process repaired during its `await`.
 *
 * It reports only a wrong-shaped *field* in a file that LOADED. When the file itself could not be read,
 * the write is refused before it happens (issue #67), the command exits non-zero with that report, and
 * nothing here runs — which is the point, because the write would have destroyed the token along with
 * the list. Such a problem is also carried on the queue field, so the scoping above skips it anyway.
 */
function reportHealedFields(store: MaoApp['store'], before: StoredValueProblem[]): void {
  const remaining = store.problems()
  for (const problem of before.filter((candidate) => candidate.field === 'githubRepos')) {
    if (!remaining.some((still) => still.field === problem.field)) log(describeHealedStoredValue(problem))
  }
}

// --- providers ----------------------------------------------------------------

const providers = program
  .command('providers')
  .description('Inspect and refresh the model lists MAO offers for each AI CLI (agy, claude, codex)')

providers
  .command('models')
  .description('Print each AI CLI\'s model list: the built-in catalog merged with the last refresh')
  .option('--json', 'print the cached catalog and the merged model options as JSON')
  .action((opts: { json?: boolean }) => {
    // A read of the separate cache file (core/model-catalog.ts) — no store, no network, no CLI run.
    const catalog = readModelCatalog(resolveDataDir())
    if (opts.json) {
      const options = providerOptionsWithCatalog(catalog)
      printJson({ catalog, models: Object.fromEntries(DISCOVERABLE_PROVIDER_KINDS.map((kind) => [kind, options[kind]])) })
      return
    }
    for (const line of describeModelCatalog(catalog)) console.log(line)
  })

providers
  .command('refresh-models')
  .description(
    'Ask agy (`agy models`), codex (`codex debug models`) and Claude (the Anthropic Models API with a saved ' +
      'API key, else Claude Code\'s model settings) for their current model lists and cache them. Read-only ' +
      'and billing-free; a provider that cannot answer keeps its cached or built-in list.',
  )
  .option('--provider <kind>', 'refresh only this provider (agy or antigravity, claude, codex); repeatable',
    (value: string, previous: string[] = []) => [...previous, value])
  .action(async (opts: { provider?: string[] }) => {
    // Checked before booting the app: a typo must not run a partial refresh, or none, and exit 0.
    const requested = (opts.provider ?? []).map((name) => {
      const kind = parseDiscoverableKind(name)
      if (!kind) throw new Error(`Unknown provider "${name}" — expected one of: agy (antigravity), claude, codex`)
      return kind
    })
    const { store } = loadApp()
    const report = await createModelCatalogMaintainer({
      dataDir: resolveDataDir(),
      // An Anthropic-format API provider's saved key is what lists Claude models; the store's read guard
      // already filters entries it cannot use.
      listProviders: () => store.get('aiProviders'),
    }).refreshNow(requested)
    for (const line of describeModelCatalogRefresh(report)) log(line)
    // Scriptable: non-zero when any requested provider could not be refreshed or the cache was not saved.
    if (!report.persisted || report.results.some((result) => result.outcome === 'failed')) process.exitCode = 1
  })

// --- repos ------------------------------------------------------------------

const repos = program.command('repos').description('Manage GitHub repositories tracked by auto-trigger')

repos
  .command('add <owner> <repo>')
  .description(
    'Start tracking a repo (adds or replaces its entry). A first-time add is preflighted for ' +
      'issue/PR write access; re-adding an already-tracked repo to change its settings is not.',
  )
  .option('--no-auto-trigger', 'do not auto-poll this repo for new issues')
  .option('--poll-interval-ms <ms>', 'override the default poll interval', (v) => parseInt(v, 10))
  .action(async (owner: string, repo: string, opts: { autoTrigger: boolean; pollIntervalMs?: number }) => {
    const { store, updateRepos } = loadApp()
    const ref: RepoRef = { owner, repo, autoTrigger: opts.autoTrigger, pollIntervalMs: opts.pollIntervalMs }
    // Read before the write, like `repos remove` below and for the same reason: this is a repository-list
    // write, so it drops whatever the stored list held that cannot name a repository. An add that healed
    // the file while saying only `Tracking …` leaves the operator to notice the loss on their own.
    const problemsBefore = store.problems()
    // Same serialized core path the GUI's github:setRepos uses, so the two shells agree on what counts
    // as a new registration and on read/preflight/write being one unit. `repos add` doubles as this
    // CLI's only settings editor, so re-adding an already-tracked repo to flip --no-auto-trigger stays
    // possible after its access is revoked — exactly as toggling it in the GUI does. A failure throws
    // before the write, leaving the stored list untouched.
    //
    // The entry this add replaces is matched with core's `sameRepoRef`, which is case-insensitive as
    // GitHub is: `repos add DragonCowKarma MAO` updates a tracked dragoncowkarma/mao rather than
    // registering the same repository a second time for auto-trigger to poll twice.
    const checked = await updateRepos((previous) => [...previous.filter((r) => !sameRepoRef(r, ref)), ref])
    // Report the spelling that is actually tracked: core keeps the one the repository was registered
    // (and preflighted) under, which for a re-add is not necessarily the one just typed.
    const tracked = store.get('githubRepos').find((r) => sameRepoRef(r, ref)) ?? ref
    log(`Tracking ${tracked.owner}/${tracked.repo}`)
    // A passing preflight is not a proof of write access — say so rather than let `Tracking …` imply it.
    for (const capability of checked) {
      const caveat = describeUnverifiedGrants(capability)
      if (caveat) log(caveat)
    }
    reportHealedFields(store, problemsBefore)
  })

repos
  .command('remove <owner> <repo>')
  .description('Stop tracking a repo (owner/repo match GitHub\'s own case-insensitive resolution)')
  .action(async (owner: string, repo: string) => {
    const { store, updateRepos } = loadApp()
    // Through the same serialized core path as `add`, so `githubRepos` has exactly one writer. A
    // removal introduces no new entry, so it never preflights — removing a repo whose access was
    // revoked (or removing one with no token configured at all) keeps working.
    const target: RepoRef = { owner, repo }
    // Report the spelling that was actually tracked, and say so plainly when nothing matched — `add`
    // echoes the stored spelling, so `remove` claiming to have removed a name the store never held
    // would be the one place the two commands disagree about what a repository is called.
    const tracked = store.get('githubRepos').filter((r) => sameRepoRef(r, target))
    const problemsBefore = store.problems()
    await updateRepos((previous) => previous.filter((r) => !sameRepoRef(r, target)))
    if (tracked.length === 0) log(`No tracked repo matches ${owner}/${repo}`)
    else for (const r of tracked) log(`Stopped tracking ${r.owner}/${r.repo}`)
    reportHealedFields(store, problemsBefore)
  })

repos
  .command('list')
  .description('List tracked repos')
  .action(() => {
    const { store } = loadApp()
    printJson(store.get('githubRepos'))
  })

// --- github -----------------------------------------------------------------

const github = program.command('github').description('Direct GitHub read operations')

github
  .command('check <owner> <repo>')
  .description('List open issues/PRs for a repo')
  .action(async (owner: string, repo: string) => {
    const { githubService } = loadApp()
    printJson(await githubService.fetchTasks(owner, repo))
  })

github
  .command('view <owner> <repo> <number>')
  .description('Show the full body + comment thread for one issue or PR')
  .action(async (owner: string, repo: string, number: string) => {
    const { githubService } = loadApp()
    printJson(await githubService.fetchTaskDetail(owner, repo, parseInt(number, 10)))
  })

github
  .command('graph <owner> <repo>')
  .description(
    'Show recent commit history across branches as JSON (read-only, bounded — the GUI Graph tab\'s data)',
  )
  .action(async (owner: string, repo: string) => {
    const { githubService } = loadApp()
    printJson(await githubService.fetchCommitGraph(owner, repo))
  })

// --- workflow -----------------------------------------------------------------

const workflow = program.command('workflow').description('Drive the issue -> PR -> review -> merge pipeline')

workflow
  .command('enqueue <title>')
  .description('Queue a new task starting at the issue stage')
  .requiredOption('--owner <owner>')
  .requiredOption('--repo <repo>')
  .option('--no-auto-advance', 'pause after each stage instead of running the pipeline unattended')
  .option(
    '--provider <id>',
    'preferred provider id for this task — still subject to maker-checker, so a stage never reuses ' +
      'the provider that handled the one before it',
  )
  .option('--model <model>', 'model override applied to whichever provider is selected for each stage')
  .option(
    '--effort <effort>',
    `reasoning-effort override applied to each selected provider; one of ${EFFORT_CHOICES} ` +
      '(an unknown value rejects the command)',
  )
  .option('--worker <id>', 'provider id for the issue+pr stages — takes priority over --provider for those stages')
  .option('--reviewer <id>', 'provider id for the review stage — takes priority over --provider for that stage')
  .option('--maintainer <id>', 'provider id for the merge stage — takes priority over --provider for that stage')
  .action(
    (
      title: string,
      opts: {
        owner: string
        repo: string
        autoAdvance: boolean
        provider?: string
        model?: string
        effort?: string
        worker?: string
        reviewer?: string
        maintainer?: string
      },
    ) => {
      const { workflowEngine } = loadApp()
      const hasRoles = opts.worker !== undefined || opts.reviewer !== undefined || opts.maintainer !== undefined
      const hasOverride = hasRoles || opts.provider !== undefined || opts.model !== undefined || opts.effort !== undefined
      const providerOverride = hasOverride
        ? {
            providerId: opts.provider,
            model: opts.model,
            // Shaped only: WorkflowEngine.enqueue() rejects an effort outside AI_EFFORTS before queuing.
            effort: opts.effort as AiEffort | undefined,
            roles: hasRoles ? { worker: opts.worker, reviewer: opts.reviewer, maintainer: opts.maintainer } : undefined,
          }
        : undefined
      const task = workflowEngine.enqueue(
        title,
        { owner: opts.owner, repo: opts.repo },
        opts.autoAdvance,
        providerOverride,
      )
      log(`Enqueued task ${task.id} (stage=${task.stage})`)
    },
  )

workflow
  .command('enqueue-existing <issueNumber>')
  .description('Start the pr -> review -> merge pipeline for an issue that already exists on GitHub')
  .requiredOption('--owner <owner>')
  .requiredOption('--repo <repo>')
  .option('--no-auto-advance', 'pause after each stage instead of running the pipeline unattended')
  .action(async (issueNumber: string, opts: { owner: string; repo: string; autoAdvance: boolean }) => {
    const { githubService, workflowEngine } = loadApp()
    const issue = await githubService.getIssue(opts.owner, opts.repo, parseInt(issueNumber, 10))
    const task = workflowEngine.enqueueFromIssue(
      issue.number,
      issue.url,
      issue.title,
      { owner: opts.owner, repo: opts.repo },
      opts.autoAdvance,
    )
    log(`Enqueued task ${task.id} from issue #${issue.number} (stage=${task.stage})`)
  })

workflow
  .command('list')
  .description('List all queued tasks')
  .action(() => {
    const { workflowEngine } = loadApp()
    printJson(workflowEngine.getTasks())
  })

workflow
  .command('retry <taskId>')
  .description('Re-attempt the current stage of a failed task')
  .option(
    '--provider <id>',
    'run this stage with this provider id, for this run only — still subject to maker-checker, so ' +
      'it cannot be the agent that ran the preceding stage',
  )
  .option('--model <model>', 'model override applied to this run only')
  .option('--effort <effort>', `reasoning-effort override applied to this run only; one of ${EFFORT_CHOICES}`)
  .action((taskId: string, opts: { provider?: string; model?: string; effort?: string }) => {
    const { workflowEngine } = loadApp()
    const task = workflowEngine.retry(taskId, buildRunOverride(opts))
    log(`Retrying task ${task.id} (stage=${task.stage})`)
  })

workflow
  .command('advance <taskId>')
  .description('Run the current stage of a paused task')
  .option(
    '--provider <id>',
    'run this stage with this provider id, for this run only — still subject to maker-checker, so ' +
      'it cannot be the agent that ran the preceding stage',
  )
  .option('--model <model>', 'model override applied to this run only')
  .option('--effort <effort>', `reasoning-effort override applied to this run only; one of ${EFFORT_CHOICES}`)
  .action((taskId: string, opts: { provider?: string; model?: string; effort?: string }) => {
    const { workflowEngine } = loadApp()
    const task = workflowEngine.advance(taskId, buildRunOverride(opts))
    log(`Advancing task ${task.id} (stage=${task.stage})`)
  })

workflow
  .command('clear-completed')
  .description('Remove all finished (done/error) tasks')
  .action(() => {
    const { workflowEngine } = loadApp()
    workflowEngine.clearCompleted()
    log('Cleared completed tasks')
  })

workflow
  .command('confirm-queue-recovery')
  .description(
    'Discard invalid entries from an unusable stored workflow queue, retain readable tasks and release ' +
      'the engine. Only run this after copying anything you still need out of the config file and ' +
      'checking the target repo for an issue still labelled workflow-active whose branch or PR is ' +
      'half-finished — confirming permanently removes anything the store could not validate.',
  )
  .action(() => {
    // resume: false, so booting this command cannot start the pipeline it is about to release.
    const { confirmQueueRecovery } = loadApp(false)
    // The outcome is decided in core (see QueueRecoveryOutcome) rather than re-derived here, so this
    // command and the GUI button cannot disagree about whether confirmation succeeded.
    const outcome = confirmQueueRecovery()
    if (outcome.kind === 'already-readable') {
      log('The stored workflow queue reads normally — nothing was written. Restart MAO to load it.')
      return
    }
    // Failure branches say only what was established and never carry backend error text: an I/O or
    // parse failure can quote the file, which holds the GitHub token in plaintext.
    if (outcome.kind === 'unverified') {
      throw new Error(`Nothing was written. ${outcome.reason}`)
    }
    if (outcome.kind === 'restart-required') {
      throw new Error(
        'Nothing was written. This process observed a whole-file read failure and cannot safely write ' +
          'its startup snapshot over the repaired settings. Repair the file if needed, then restart MAO.',
      )
    }
    if (outcome.kind === 'superseded') {
      throw new Error(
        'The stored queue changed while confirming, so nothing was written and automation stays halted. ' +
          'Re-check the config file — something else is writing it — and retry.',
      )
    }
    if (outcome.kind === 'write-failed') {
      throw new Error(
        'The replacement write failed, so what reached the config file is unknown and automation stays ' +
          'halted. MAO recorded the persistence-broken marker; reconcile the stored queue with GitHub, ' +
          'run `mao config clear-persistence-broken`, then start a fresh MAO process.',
      )
    }
    if (outcome.kind === 'invalid-replacement') {
      throw new Error(
        'MAO rejected the readable task subset before writing because it contains an invalid task. ' +
          'Nothing was written and automation remains halted. Inspect the retained tasks, then retry.',
      )
    }
    log(
      'Recovered the stored workflow queue: readable tasks were retained and invalid entries were ' +
        'discarded. Restart MAO or run `mao run` to resume retained tasks; polling and queue writes are released.',
    )
  })

// --- run ----------------------------------------------------------------------

program
  .command('run')
  .description(
    'Run the engine in the foreground: restores the queue, polls tracked repos for new issues, and ' +
      'streams stage transitions to stdout/stderr until interrupted (Ctrl+C). Intended for unattended ' +
      'shell/cron invocation.',
  )
  .action(() => {
    // resume: false here — the queue is only resumed below, after the stdout log listener is
    // attached, so `mao run` never misses a stage transition that happens synchronously on resume.
    const { store, githubService, workflowEngine } = loadApp(false)

    // Before startAutoTrigger (which ticks immediately) and before resumeProcessing() below. A queue
    // read halt can otherwise overwrite the only salvageable value; a persistence marker can otherwise
    // replay stale durable work as soon as polling enqueues something. Non-zero exit rather than idling:
    // `mao run` is meant for cron, and a caller that sees success while nothing polls is worse than a
    // failure it can act on.
    if (workflowEngine.isPersistenceBroken()) {
      logErr(QUEUE_PERSISTENCE_BROKEN)
      logErr('Nothing was started.')
      process.exitCode = 1
      return
    }
    const queueBlocked = workflowEngine.getQueueRecoveryReason()
    if (queueBlocked !== undefined) {
      logErr(queueBlocked)
      logErr(
        workflowEngine.isQueueRecoveryRestartRequired()
          ? 'Nothing was started. Repair the config file if needed, then restart MAO.'
          : 'Nothing was started. Run `mao workflow confirm-queue-recovery` once you have salvaged anything you need.',
      )
      process.exitCode = 1
      return
    }

    const autoTrigger = startAutoTrigger(githubService, workflowEngine, () => store.inspect('githubRepos'))
    // Long-running host, so it keeps the model catalog fresh too (architecture rule 5: never createMaoApp()).
    // A fresh observation, not the boot snapshot, so an API key saved while this runs is used.
    const modelCatalog = startModelCatalogRefresher({
      dataDir: resolveDataDir(),
      listProviders: () => store.inspect('aiProviders').value,
      log: (message) => log(`model catalog: ${message}`),
    })
    log('engine started — press Ctrl+C to stop')

    workflowEngine.on('change', (tasks: QueuedTask[]) => {
      const counts: Record<string, number> = {}
      for (const task of tasks) counts[task.status] = (counts[task.status] ?? 0) + 1
      const summary = Object.entries(counts)
        .map(([status, count]) => `${status}=${count}`)
        .join(' ')
      log(`queue: ${tasks.length} task(s)${summary ? ` [${summary}]` : ''}`)

      for (const task of tasks) {
        if (task.status === 'error' && task.error) {
          logErr(`task ${task.id.slice(0, 8)} "${task.title}" failed at stage=${task.stage}: ${task.error}`)
        }
      }
    })

    // The one way this engine stops on its own, so it must not stop silently. A queue write that keeps
    // failing — most often another MAO host writing the same queue (issue #73), which the store now
    // refuses rather than overwrites — trips persistenceBroken, and the `'change'` log above never sees
    // that change: the persisting listener that threw runs first. The message is the store's own,
    // value-free report.
    workflowEngine.on('persistence-broken', (err: Error) => {
      logErr(`queue persistence failed — this process will run no further stages: ${err.message}`)
      logErr('Recorded as workflowPersistenceBroken (see `mao config show` and `mao config clear-persistence-broken`).')
    })

    workflowEngine.resumeProcessing()

    process.on('SIGINT', () => {
      clearInterval(autoTrigger.handle)
      modelCatalog.stop()
      log('shutting down')
      process.exit(0)
    })
  })

// --- swarm --------------------------------------------------------------------

program
  .command('swarm')
  .description(
    'Run the autonomous Worker/Reviewer/Maintainer orchestrator for a Git repository. This may ' +
      'create worktrees, dispatch AI CLIs, and write to GitHub unless --dry-run or --status is used.',
  )
  .option('--repo-root <path>', 'path inside target Git checkout (default: current directory)')
  .option('--interval <seconds>', 'GitHub polling interval in seconds', (value) => Number(value))
  .option('--dry-run', 'log planned work without dispatching agents or changing Git/GitHub state')
  .option('--once', 'run one polling cycle and exit')
  .option('--status', 'print the persisted process registry and exit')
  .option('--reset', 'clear persisted dispatch history before starting')
  .action(
    async (opts: {
      repoRoot?: string
      interval?: number
      dryRun?: boolean
      once?: boolean
      status?: boolean
      reset?: boolean
    }) => {
      try {
        // The CLI's own data directory: dispatch merges its refreshed model catalog over the built-in tables.
        const exitCode = await runSwarm({ ...opts, modelCatalogDir: resolveDataDir() })
        process.exitCode = exitCode
      } catch (error) {
        if (error instanceof SwarmRepositoryPathError) {
          const hint =
            error.code === 'missing'
              ? 'Check that the --repo-root path exists and names a directory.'
              : 'Run from a Git checkout or pass --repo-root <path> explicitly.'
          throw new Error(
            `${error.message}. ${hint}`,
            { cause: error },
          )
        }
        throw error
      }
    },
  )

program.parseAsync(process.argv).catch((err) => {
  logErr(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
})
