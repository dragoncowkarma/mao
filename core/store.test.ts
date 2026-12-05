import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  FileStore,
  MAO_STORE_DEFAULTS,
  createStoredReadGuard,
  describeStoredProblems,
  describeUnusableDesign,
  describeUnusableLanguage,
  describeUnusableRepoList,
  describeUnusableProviderList,
  describeUnusableTaskQueue,
  describeUninspectableStore,
  describeHealedStoredValue,
  findStoredQueueProblem,
  createGuardedStore,
  describeRefusedStoredWrite,
  storedValueWitness,
  classifyStoreReadFailure,
  UnreadableStoreError,
  openGuardedStoreFile,
  loadStoredFileStrict,
  parseStoredSettings,
  createStoredFileParser,
  operatorSafeStoreMessage,
  storeWriteRequiresRestart,
  type MaoStoreSchema,
  type StoredValueBackend,
} from './store.ts'
import { StoreLockError, createStoreWriteLock } from './store-file.ts'
import { canonicalRepoList } from './repo-registry.ts'
import { importProvidersFromFile } from './provider-import.ts'
import type { AiProviderConfig } from './ai/types.ts'
import type { QueuedTask, RepoRef } from './workflow-engine.ts'

const tmpDirs: string[] = []

afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true })
  vi.restoreAllMocks()
})

const widgets: RepoRef = { owner: 'acme', repo: 'widgets' }
const gadgets: RepoRef = { owner: 'acme', repo: 'gadgets' }

const claude: AiProviderConfig = { id: 'claude', name: 'Claude', kind: 'cli', command: 'claude' }

const pendingTask: QueuedTask = {
  id: 'task-1',
  title: 'Pending task',
  repo: widgets,
  stage: 'issue',
  history: [],
  status: 'pending',
  autoAdvance: false,
  github: {},
}

/**
 * The shapes a hand-edit can leave behind, and the phrase each must produce.
 *
 * Shared by all three fields' tables so none can end up covered for fewer shapes than its neighbours.
 * The object is issue #60's own repro; the rest are what `typeof` collapses or an editor produces.
 */
const DISCARDED_SHAPES: Array<[unknown, string]> = [
  [{ 'acme/widgets': { owner: 'acme', repo: 'widgets' } }, 'is an object'],
  ['acme/widgets', 'is a string'],
  [42, 'is a number'],
  [true, 'is a boolean'],
  [null, 'is null'],
]

/**
 * A real `config.json` holding exactly `contents`, opened through a real `FileStore`.
 *
 * Written as raw JSON rather than through `store.set`, which cannot produce a value the schema forbids
 * — a hand-edited file, or one an older build wrote, can, and that is the whole subject here.
 */
function storeHolding(contents: unknown): { store: FileStore; filePath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-store-test-'))
  tmpDirs.push(dir)
  const filePath = path.join(dir, 'config.json')
  fs.writeFileSync(filePath, JSON.stringify(contents, null, 2))
  return { store: new FileStore(filePath), filePath }
}

/** Captures the guard's report instead of letting it print, and keeps test output readable. */
function captureWarnings() {
  return vi.spyOn(console, 'warn').mockImplementation(() => {})
}

describe('FileStore githubRepos read guard', () => {
  it('reads a stored list back unchanged, and says nothing about it', () => {
    const warn = captureWarnings()
    const { store } = storeHolding({ githubRepos: [widgets, gadgets] })

    expect(store.get('githubRepos')).toEqual([widgets, gadgets])
    expect(warn).not.toHaveBeenCalled()
  })

  it('reports every shape it discards, not only the keyed object', () => {
    // A shared spy would see only the first report (the guard dedups per field), so a regression that
    // made null, strings, numbers or booleans discard *silently* would pass a loop that only checked the
    // returned value. Requirement 3 of issue #60 is that nothing is dropped without saying so, and it has
    // to be pinned for every shape a hand-edit can leave behind — the first is the issue's own repro.
    const shapes: Array<[unknown, string]> = [
      [{ 'acme/widgets': { owner: 'acme', repo: 'widgets' } }, 'is an object'],
      ['acme/widgets', 'is a string'],
      [42, 'is a number'],
      [true, 'is a boolean'],
      [null, 'is null'],
    ]

    for (const [githubRepos, expectedPhrase] of shapes) {
      const warn = captureWarnings()
      const { store, filePath } = storeHolding({ githubRepos })

      expect(store.get('githubRepos')).toEqual([])
      expect(warn).toHaveBeenCalledTimes(1)
      const message = warn.mock.calls[0]![0] as string
      expect(message).toContain(expectedPhrase)
      expect(message).toContain(filePath)

      warn.mockRestore()
    }
  })

  it('names the field, what the file actually holds, and the file itself', () => {
    // The message the operator used to get was `store.get(...).filter is not a function`, from which
    // neither the field, the file, nor the way out was recoverable. Requirement 2 of issue #60 is that
    // all three are.
    const warn = captureWarnings()
    const { store, filePath } = storeHolding({ githubRepos: { 'acme/widgets': widgets } })

    store.get('githubRepos')

    expect(warn).toHaveBeenCalledTimes(1)
    const message = warn.mock.calls[0]![0] as string
    expect(message).toContain('"githubRepos"')
    expect(message).toContain('is an object')
    expect(message).toContain(filePath)
    // The unconditional recovery is named first: neither a removal nor the GUI's Reset registers
    // anything, so neither is preflighted, while `repos add` needs a working token — and a missing token
    // is a likely reason the operator was editing config.json in the first place.
    expect(message).toContain('mao repos remove')
    expect(message.indexOf('mao repos remove')).toBeLessThan(message.indexOf('mao repos add'))
    // Names the sidebar control that exists when the list is unusable. Remove lives in a project's
    // Settings tab, which needs a selected project — and an unusable list leaves no row to select.
    expect(message).toContain('Reset stored list')
  })

  it('reports once, however many times the list is read', () => {
    // Auto-trigger re-reads the list on every 5s tick and `mao run` runs for days, so a per-read report
    // would bury every other line of output. Once per process is what makes it non-silent without that.
    const warn = captureWarnings()
    const { store } = storeHolding({ githubRepos: { 'acme/widgets': widgets } })

    store.get('githubRepos')
    store.get('githubRepos')
    store.get('githubRepos')

    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('leaves every other field readable', () => {
    // A guard that disturbed the fields around it would trade one wedged app for another: `loadApp()`
    // reads githubToken, aiProviders and workflowTasks on the way to every command.
    captureWarnings()
    const { store } = storeHolding({ githubToken: 'ghp_x', theme: 'dark', githubRepos: 'nonsense' })

    expect(store.get('githubToken')).toBe('ghp_x')
    expect(store.get('theme')).toBe('dark')
    expect(store.get('githubRepos')).toEqual([])
  })

  it('does not repair the file — only a write does', () => {
    // Deliberately not a repair: a command that merely reads must leave the file as it found it, so the
    // operator keeps the chance to salvage what the unusable value named (issue #60 requirement 3).
    const warn = captureWarnings()
    const { store, filePath } = storeHolding({ githubRepos: { 'acme/widgets': widgets } })

    store.get('githubRepos')
    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).githubRepos).toEqual({ 'acme/widgets': widgets })

    store.set('githubRepos', [widgets])

    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).githubRepos).toEqual([widgets])
    // Reopened, because the recovery has to survive the process that performed it.
    const reopened = new FileStore(filePath)
    expect(reopened.get('githubRepos')).toEqual([widgets])
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('survives a write to an unrelated field', () => {
    // What makes the report's "copy any repositories you still need out of <file> first" advice truthful.
    // `persist()` rewrites the whole blob on every `set`, so an unrelated field's write is the likeliest
    // way the unusable value would have been destroyed before the operator ever read the message.
    captureWarnings()
    const corrupt = { 'acme/widgets': widgets }
    const { store, filePath } = storeHolding({ githubRepos: corrupt })

    store.get('githubRepos')
    store.set('githubToken', 'ghp_x')

    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).githubRepos).toEqual(corrupt)
  })

  it('hands back a fresh array for an absent field too, not the shared default', () => {
    // The other half of the same property, and the one that bites without any corruption at all: a
    // shallow spread of MAO_STORE_DEFAULTS copies each default's reference, so a caller that pushed into
    // the empty list it read leaked a phantom entry into the module default — which the next FileStore
    // in that process read back as a tracked repository, for auto-trigger to poll.
    const { store } = storeHolding({ githubToken: 'ghp_x' })

    store.get('githubRepos').push(widgets)

    expect(MAO_STORE_DEFAULTS.githubRepos).toEqual([])
    expect(storeHolding({}).store.get('githubRepos')).toEqual([])
  })

  it('hands back a fresh array rather than the shared default', () => {
    // `MAO_STORE_DEFAULTS.githubRepos` is one array instance for the whole process. Returning it would
    // let a single caller that pushes into what it read poison every later read of every field's default.
    captureWarnings()
    const { store } = storeHolding({ githubRepos: 7 })

    store.get('githubRepos').push(widgets)

    expect(store.get('githubRepos')).toEqual([])
    expect(MAO_STORE_DEFAULTS.githubRepos).toEqual([])
  })

  it('hands a mixed list through untouched, and reports what the next write will drop', () => {
    // The boundary PR #57 drew, with the half issue #72 moved. `isRepoRef`/`canonicalRepoList` still own
    // which *entries* are usable and still need to see the junk to drop it — so the read corrects
    // nothing here. What changed is that it is no longer silent: the drop was safe and invisible, and an
    // operator learned about it only by noticing a repository had vanished.
    const warn = captureWarnings()
    const { store } = storeHolding({ githubRepos: [null, widgets] })

    expect(store.get('githubRepos')).toEqual([null, widgets])
    expect(canonicalRepoList(store.get('githubRepos'), store.get('githubRepos'))).toEqual([widgets])
    expect(store.problems().map((problem) => problem.field)).toEqual(['githubRepos'])
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('reports an array in which no entry can name a repository', () => {
    // The state that read as a plain "No projects yet": every entry dropped, nothing to show, nothing
    // said. Both halves of the count are asserted because only the total tells the operator whether one
    // entry or twelve are about to be overwritten.
    const warn = captureWarnings()
    const { store, filePath } = storeHolding({ githubRepos: [null, 'acme/widgets'] })

    expect(store.get('githubRepos')).toEqual([null, 'acme/widgets'])
    expect(warn).toHaveBeenCalledTimes(1)
    const message = warn.mock.calls[0]![0] as string
    expect(message).toContain('"githubRepos"')
    expect(message).toContain('2 entries of 2 do not name a repository')
    expect(message).toContain('null, a string')
    expect(message).toContain(filePath)
    // Nothing is usable, so the whole-list recovery loses nothing and is named.
    expect(message).toContain('Reset stored list')
    expect(store.problems()).toHaveLength(1)
    expect(store.problems()[0]!.defect).toBe('every-entry')
    expect(store.problems()[0]!.nothingUsable).toBe(true)
  })

  it('reports a mixed list by count and type, and does not offer to replace it', () => {
    // The opposite recovery, for the same field, decided by whether anything survived: with rows on
    // screen a whole-list write deletes repositories the operator can see working, so neither the
    // message nor (see Sidebar.test.tsx) the button offers one.
    const warn = captureWarnings()
    const { store, filePath } = storeHolding({ githubRepos: [widgets, null, { owner: 'acme' }] })

    expect(store.get('githubRepos')).toEqual([widgets, null, { owner: 'acme' }])
    const message = warn.mock.calls[0]![0] as string
    expect(message).toContain('2 entries of 3 do not name a repository')
    // Deduplicated: two unusable entries, two distinct types.
    expect(message).toContain('null, an object')
    expect(message).toContain('tracking the 1 readable repository normally')
    expect(message).toContain(filePath)
    expect(message).not.toContain('Reset stored list')
    expect(store.problems()[0]!.defect).toBe('some-entries')
    expect(store.problems()[0]!.nothingUsable).toBe(false)
  })

  it('counts a half-written entry by what it cannot do, not by its type', () => {
    // `{ owner: '', repo: 'widgets' }` is an object with both declared keys, so a `typeof`-level check
    // would call it usable — and `startAutoTrigger` cannot poll it, `repos remove` cannot name it, and
    // `canonicalRepoList` drops it. The report has to agree with the predicate that actually drops.
    const warn = captureWarnings()
    const { store } = storeHolding({ githubRepos: [{ owner: '', repo: 'widgets' }] })

    store.get('githubRepos')
    const message = warn.mock.calls[0]![0] as string
    expect(message).toContain('1 entry of 1 does not name a repository')
    expect(message).toContain('an object')
    expect(message).not.toContain('widgets')
    expect(store.problems()[0]!.defect).toBe('every-entry')
  })

  it('counts a sparse hole as an entry that cannot name a repository', () => {
    // A hole cannot reach the guard from the *file* — JSON has no hole, so a parsed list carries a real
    // `null` — but it can reach a report before the file is read back. `store.set` takes a `githubRepos`
    // list verbatim (that write is deliberately unvalidated; see below) and `problems()` answers from the
    // same snapshot, while `persist()` turns the hole into `null` on the way to disk. So a counter with
    // hole-skipping `filter`/`every` semantics would report a healthy list and then hand the next reader
    // a `null` it never mentioned.
    captureWarnings()
    const { store } = storeHolding({ githubRepos: [widgets] })

    store.set('githubRepos', [widgets, , gadgets] as unknown as RepoRef[])

    const problems = store.problems()
    expect(problems).toHaveLength(1)
    expect(problems[0]!.message).toContain('1 entry of 3 does not name a repository')
    expect(problems[0]!.defect).toBe('some-entries')
  })

  it('accepts an invalid entry on write, unlike the two fields that reject one', () => {
    // Deliberate asymmetry, and the reason `describeInvalidStoredWrite` is keyed on its own two fields
    // rather than on the read table's predicates. `createRepoRegistrar` is the only writer and it writes
    // `canonicalRepoList`'s output, so rejecting entries here would buy nothing — while making a store
    // an older build wrote unrecoverable through the one API that can replace it.
    captureWarnings()
    const { store } = storeHolding({ githubRepos: [widgets] })

    expect(() => store.set('githubRepos', [null] as unknown as RepoRef[])).not.toThrow()
    expect(store.validateWrite('githubRepos', [null] as unknown as RepoRef[])).toBeUndefined()
  })

  it('returns a value the expression auto-trigger runs per tick can consume', () => {
    // Deliberately named for what it checks and no more: it copies core/auto-trigger.ts's
    // `canonicalRepoList(repos, repos)` rather than driving the scheduler, so it would stay green if
    // auto-trigger stopped calling that. It is still the legible pin for issue #60's fourth symptom —
    // that expression threw `previous is not iterable` and, because `tick()` is called bare, took `mao
    // run` down as an unhandled rejection. Driving the real scheduler fails only through vitest's
    // unhandled-rejection reporter, which reads as a passing suite with a non-zero exit.
    captureWarnings()
    const { store } = storeHolding({ githubRepos: { 'acme/widgets': widgets } })

    const repos = store.get('githubRepos')

    expect(() => canonicalRepoList(repos, repos)).not.toThrow()
    expect(canonicalRepoList(repos, repos)).toEqual([])
  })
})

describe('FileStore aiProviders read guard', () => {
  it('reads a stored list back unchanged, and says nothing about it', () => {
    const warn = captureWarnings()
    const { store } = storeHolding({ aiProviders: [claude] })

    expect(store.get('aiProviders')).toEqual([claude])
    expect(warn).not.toHaveBeenCalled()
  })

  it('keeps valid providers from a mixed list and reports only the invalid count', () => {
    const warn = captureWarnings()
    const leakedId = 'must-not-print-provider-id'
    const leakedKey = 'provider-key-must-not-print'
    const { store, filePath } = storeHolding({
      aiProviders: [
        claude,
        null,
        { id: leakedId, name: 'Broken', apiKey: leakedKey },
      ],
    })

    expect(store.get('aiProviders')).toEqual([claude])
    expect(store.problems().map((problem) => problem.field)).toEqual(['aiProviders'])
    expect(warn).toHaveBeenCalledTimes(1)
    const message = warn.mock.calls[0]![0] as string
    expect(message).toContain('2 invalid entries')
    expect(message).toContain('out of 3')
    expect(message).toContain(filePath)
    expect(message).toContain('maker-checker cannot select a distinct reviewer')
    expect(message).toContain('single-provider fallback may reuse that provider for review')
    expect(message).toContain('Global settings pane refuses to save its filtered view')
    expect(message).toContain('mao config import-providers')
    expect(message).not.toContain(leakedId)
    expect(message).not.toContain(leakedKey)
  })

  it('uses singular and plural grammar for invalid provider entries left on disk', () => {
    const single = describeUnusableProviderList([claude, null], '/tmp/config.json')!
    const multiple = describeUnusableProviderList([claude, null, null], '/tmp/config.json')!

    expect(single).toContain('The invalid entry is still in the file')
    expect(single).not.toContain('The invalid entries are')
    expect(single).not.toContain('those entries')
    expect(single).not.toContain('they contain')
    expect(multiple).toContain('The invalid entries are still in the file')
  })

  it('rejects the invalid list used by `config import-providers` before the durable value changes', () => {
    const { store, filePath } = storeHolding({ aiProviders: [claude] })

    expect(() => store.set('aiProviders', [null] as unknown as AiProviderConfig[])).toThrow(
      /1 invalid entry.*out of 1/,
    )

    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).aiProviders).toEqual([claude])
    expect(new FileStore(filePath).get('aiProviders')).toEqual([claude])
  })

  it('rejects a non-array prospective write before the durable provider list changes', () => {
    const { store, filePath } = storeHolding({ aiProviders: [claude] })

    expect(() => store.set('aiProviders', {} as unknown as AiProviderConfig[])).toThrow(
      /expected a JSON array, received an object.*Nothing was written/,
    )

    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).aiProviders).toEqual([claude])
  })

  it('rejects nested shape errors on write without printing provider contents', () => {
    const leakedModel = 'model-must-not-leak'
    const invalid = {
      ...claude,
      presets: [{ id: 'preset', model: leakedModel, effort: 'impossible' }],
    }
    const { store, filePath } = storeHolding({ aiProviders: [claude] })

    let message = ''
    try {
      store.set('aiProviders', [invalid] as unknown as AiProviderConfig[])
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }

    expect(message).toContain('1 invalid entry')
    expect(message).toContain(filePath)
    expect(message).not.toContain(leakedModel)
    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).aiProviders).toEqual([claude])
  })

  it('rejects sparse top-level and nested arrays before JSON turns their holes into null', () => {
    const sparseProviders = Array<AiProviderConfig>(1)
    const sparseArgs = Array<string>(1)
    const providerWithSparseArgs = { ...claude, args: sparseArgs }
    const { store, filePath } = storeHolding({ aiProviders: [claude] })

    expect(() => store.set('aiProviders', sparseProviders)).toThrow(/1 invalid entry.*out of 1/)
    expect(() => store.set('aiProviders', [providerWithSparseArgs])).toThrow(
      /1 invalid entry.*out of 1/,
    )
    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).aiProviders).toEqual([claude])
  })

  it('reports every shape it discards, not only the keyed object', () => {
    // A shared spy would see only the first report (the guard dedups per field), so a regression that
    // made null, strings, numbers or booleans discard *silently* would pass a loop checking only the
    // returned value.
    for (const [aiProviders, expectedPhrase] of DISCARDED_SHAPES) {
      const warn = captureWarnings()
      const { store, filePath } = storeHolding({ aiProviders })

      expect(store.get('aiProviders')).toEqual([])
      expect(warn).toHaveBeenCalledTimes(1)
      const message = warn.mock.calls[0]![0] as string
      expect(message).toContain('"aiProviders"')
      expect(message).toContain(expectedPhrase)
      expect(message).toContain(filePath)

      warn.mockRestore()
    }
  })

  it('returns a value the expression `mao config show` runs can consume', () => {
    // Copies cli/index.ts's redaction expression rather than driving commander. Before the rule this
    // threw `store.get(...).map is not a function`, so the one command an operator runs to find out what
    // state they are in was the command the broken state killed.
    captureWarnings()
    const { store } = storeHolding({ aiProviders: { claude } })

    const providers = store.get('aiProviders')

    expect(() =>
      providers.map((provider) => ({ ...provider, apiKey: provider.apiKey ? '[set]' : undefined })),
    ).not.toThrow()
    expect(providers).toEqual([])
  })

  it('names a recovery that needs no GitHub token, and does not claim automation is halted', () => {
    // The wording distinction from the queue's report, and it is a safety claim rather than style: an
    // empty provider list stops stages at selectAgent() before any GitHub write, so this field must not
    // tell the operator that unattended work has been halted — nothing halts for it.
    const message = describeUnusableProviderList({}, '/tmp/config.json')!

    expect(message).toContain('mao config import-providers')
    expect(message).toContain('apiKey')
    expect(message).not.toContain('halt')
    expect(message).not.toContain('confirm-queue-recovery')
  })
})

describe('FileStore workflowTasks read guard', () => {
  it('reads a stored queue back unchanged, and says nothing about it', () => {
    const warn = captureWarnings()
    const { store } = storeHolding({ workflowTasks: [pendingTask] })

    expect(store.get('workflowTasks')).toEqual([pendingTask])
    expect(warn).not.toHaveBeenCalled()
  })

  it('keeps valid tasks from a mixed list and reports only the invalid count', () => {
    const warn = captureWarnings()
    const leakedPrompt = 'prompt-must-not-print'
    const { store, filePath } = storeHolding({
      workflowTasks: [
        pendingTask,
        null,
        { ...pendingTask, id: 'broken', history: [{ prompt: leakedPrompt }] },
      ],
    })

    expect(store.get('workflowTasks')).toEqual([pendingTask])
    expect(store.problems().map((problem) => problem.field)).toEqual(['workflowTasks'])
    expect(warn).toHaveBeenCalledTimes(1)
    const message = warn.mock.calls[0]![0] as string
    expect(message).toContain('2 invalid queued tasks')
    expect(message).toContain('out of 3')
    expect(message).toContain(filePath)
    expect(message).not.toContain(leakedPrompt)
  })

  it('accepts the legacy missing-autoAdvance shape that restore migrates to true', () => {
    const warn = captureWarnings()
    const { autoAdvance: _oldField, ...legacyTask } = pendingTask
    const { store } = storeHolding({ workflowTasks: [legacyTask] })

    expect(store.get('workflowTasks')).toEqual([{ ...legacyTask, autoAdvance: true }])
    expect(store.problems()).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })

  it('validates task repository identity only and drops old registry settings on read', () => {
    const taskWithRegistrySettings = {
      ...pendingTask,
      repo: {
        owner: 'acme',
        repo: 'widgets',
        autoTrigger: 'not-task-state',
        pollIntervalMs: null,
      },
    }
    const { store } = storeHolding({ workflowTasks: [taskWithRegistrySettings] })

    expect(store.get('workflowTasks')).toEqual([
      { ...pendingTask, repo: { owner: 'acme', repo: 'widgets' } },
    ])
    expect(store.problems()).toEqual([])
  })

  it('rejects an empty repository identity even when every other task field is valid', () => {
    const invalid = { ...pendingTask, repo: { owner: '', repo: 'widgets' } }
    const { store, filePath } = storeHolding({ workflowTasks: [pendingTask] })

    expect(() => store.set('workflowTasks', [invalid] as QueuedTask[])).toThrow(/1 invalid entry.*out of 1/)
    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).workflowTasks).toEqual([pendingTask])
  })

  it('rejects an invalid task list before a queue write changes the durable value', () => {
    const { store, filePath } = storeHolding({ workflowTasks: [pendingTask] })

    expect(() => store.set('workflowTasks', [pendingTask, null] as unknown as QueuedTask[])).toThrow(
      /1 invalid entry.*out of 2/,
    )

    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).workflowTasks).toEqual([pendingTask])
  })

  it('counts a sparse task-list hole as an invalid entry', () => {
    const sparseTasks = Array<QueuedTask>(1)
    const { store, filePath } = storeHolding({ workflowTasks: [pendingTask] })

    expect(() => store.set('workflowTasks', sparseTasks)).toThrow(/1 invalid entry.*out of 1/)
    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).workflowTasks).toEqual([pendingTask])
  })

  it('migrates missing autoAdvance on read but requires the current shape on new writes', () => {
    const { autoAdvance: _oldField, ...legacyTask } = pendingTask
    const { store, filePath } = storeHolding({ workflowTasks: [legacyTask] })

    expect(store.get('workflowTasks')).toEqual([{ ...legacyTask, autoAdvance: true }])
    expect(() => store.set('workflowTasks', [legacyTask] as unknown as QueuedTask[])).toThrow(
      /1 invalid entry.*out of 1/,
    )
    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).workflowTasks).toEqual([legacyTask])
  })

  it('reports every shape it discards, not only the keyed object', () => {
    for (const [workflowTasks, expectedPhrase] of DISCARDED_SHAPES) {
      const warn = captureWarnings()
      const { store, filePath } = storeHolding({ workflowTasks })

      expect(store.get('workflowTasks')).toEqual([])
      expect(warn).toHaveBeenCalledTimes(1)
      const message = warn.mock.calls[0]![0] as string
      expect(message).toContain('"workflowTasks"')
      expect(message).toContain(expectedPhrase)
      expect(message).toContain(filePath)

      warn.mockRestore()
    }
  })

  it('says automation is halted and names the confirm command, not clear-completed', () => {
    // `mao workflow clear-completed` also emits `'change'`, so it is gated too — naming it would send
    // the operator at a command that now refuses. And it must point at the workflow-active label,
    // because the queue that recorded what was in flight is the thing that is gone.
    const message = describeUnusableTaskQueue([pendingTask, null], '/tmp/config.json')!

    expect(message).toContain('mao workflow confirm-queue-recovery')
    expect(message).toContain('workflow-active')
    expect(message).toContain('duplicate an issue, branch or PR')
    expect(message).toContain('half-finished')
    expect(message).toContain('refused')
    expect(message).not.toContain('clear-completed')
  })

  it('uses singular and plural grammar for invalid task entries left on disk', () => {
    const single = describeUnusableTaskQueue([pendingTask, null], '/tmp/config.json')!
    const multiple = describeUnusableTaskQueue([pendingTask, null, null], '/tmp/config.json')!

    expect(single).toContain('The invalid entry is still in /tmp/config.json')
    expect(single).not.toContain('The invalid entries are')
    expect(multiple).toContain('The invalid entries are still in /tmp/config.json')
  })

  it('prints no stored value, whatever the value was', () => {
    // config.json is one blob that also holds githubToken in plaintext, and a malformed field is exactly
    // the hand-edit that can leave a fragment of a neighbouring key inside it.
    const secretish = { token: 'ghp_liveSecretValue', nested: ['ghp_anotherSecret'] }

    for (const describe_ of [describeUnusableTaskQueue, describeUnusableProviderList, describeUnusableRepoList]) {
      const message = describe_(secretish, '/tmp/config.json')!
      expect(message).toContain('is an object')
      expect(message).not.toContain('ghp_liveSecretValue')
      expect(message).not.toContain('ghp_anotherSecret')
    }

    // And inside an array, which is where the temptation is: naming the half-written entry would
    // genuinely help, and is exactly what must not be printed. `githubRepos` is the only field whose
    // entry report is reachable this way — the other two already had theirs pinned above.
    for (const value of [[{ owner: 'ghp_liveSecretValue', repo: '' }], [{ token: 'ghp_anotherSecret' }, null]]) {
      const message = describeUnusableRepoList(value, '/tmp/config.json')!
      expect(message).toContain('an object')
      expect(message).not.toContain('ghp_liveSecretValue')
      expect(message).not.toContain('ghp_anotherSecret')
    }

    // A legitimate value is no less private than a secret-shaped one: this text reaches piped output,
    // agent logs, an IPC payload and a screen-shared window.
    const named = describeUnusableRepoList([widgets, null], '/tmp/config.json')!
    expect(named).not.toContain('acme')
    expect(named).not.toContain('widgets')
  })

  it('survives a write to an unrelated field, which is what lets the next boot latch again', () => {
    // The whole no-new-persisted-state premise: FileStore.persist() rewrites this.data, whose
    // workflowTasks the guard never repaired, so only a write to *this* field heals it.
    captureWarnings()
    const corrupt = { 'task-1': pendingTask }
    const { store, filePath } = storeHolding({ workflowTasks: corrupt })

    store.get('workflowTasks')
    store.set('theme', 'dark')

    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).workflowTasks).toEqual(corrupt)
    expect(new FileStore(filePath).problems().map((p) => p.field)).toContain('workflowTasks')
  })

  it('hands back a fresh array rather than the shared default', () => {
    captureWarnings()
    const { store } = storeHolding({ workflowTasks: 7 })

    store.get('workflowTasks').push(pendingTask)

    expect(store.get('workflowTasks')).toEqual([])
    expect(MAO_STORE_DEFAULTS.workflowTasks).toEqual([])
  })
})

describe('findStoredQueueProblem', () => {
  it('picks out the queue problem and ignores the other guarded fields', () => {
    // The single lookup core/app.ts's latch and confirmQueueRecovery's postcondition both use, so they
    // cannot disagree about what counts as "the queue is unreadable".
    captureWarnings()
    const { store } = storeHolding({ githubRepos: 'x', aiProviders: 'y', workflowTasks: 'z' })

    const problems = store.problems()

    expect(problems.map((p) => p.field).sort()).toEqual(['aiProviders', 'githubRepos', 'workflowTasks'])
    expect(findStoredQueueProblem(problems)?.field).toBe('workflowTasks')
    expect(findStoredQueueProblem(problems.filter((p) => p.field !== 'workflowTasks'))).toBeUndefined()
  })
})

describe('MaoStore.problems', () => {
  it('reports nothing for a healthy store', () => {
    const { store } = storeHolding({ githubRepos: [widgets] })

    expect(store.problems()).toEqual([])
  })

  it('answers without needing the field to have been read first', () => {
    // The property the GUI depends on. The guard only learns about a field when something reads it, so
    // a list recorded as reads happen would answer "no problems" until `github:getRepos` had run — and
    // the renderer polls this over a *different* channel, so the order of two IPC calls would decide
    // whether the operator was ever told.
    const warn = captureWarnings()
    const { store, filePath } = storeHolding({ githubRepos: { 'acme/widgets': widgets } })

    const problems = store.problems()

    expect(problems).toHaveLength(1)
    expect(problems[0]!.field).toBe('githubRepos')
    expect(problems[0]!.source).toBe(filePath)
    expect(problems[0]!.message).toContain('is an object')
    // A query, not a read: it must not consume the guard's one report, or polling it would decide
    // whether the CLI's own stderr line ever appeared.
    expect(warn).not.toHaveBeenCalled()
  })

  it('stops reporting once a list write has replaced the value, and repairs nothing itself', () => {
    captureWarnings()
    const { store, filePath } = storeHolding({ githubRepos: 'acme/widgets' })

    expect(store.problems()).toHaveLength(1)
    // Still on disk — querying is not a repair, so the operator can still salvage from the file.
    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).githubRepos).toBe('acme/widgets')

    store.set('githubRepos', [])

    expect(store.problems()).toEqual([])
    expect(new FileStore(filePath).problems()).toEqual([])
  })
})

/**
 * A backend that behaves the way electron-store's does — a key the file does not hold comes back
 * `undefined`, not a schema default. `FileStore`'s own snapshot never does that, which is exactly the
 * divergence `createGuardedStore` exists to iron out, so the fake has to model the harder one.
 */
function fakeBackend(contents: Partial<Record<keyof MaoStoreSchema, unknown>> = {}) {
  const data: Record<string, unknown> = { ...contents }
  const backend: StoredValueBackend = {
    get: <K extends keyof MaoStoreSchema>(key: K) => data[key] as MaoStoreSchema[K] | undefined,
    set: <K extends keyof MaoStoreSchema>(key: K, value: MaoStoreSchema[K]) => {
      data[key] = value
    },
  }
  return { backend, data }
}

describe('createGuardedStore', () => {
  it('reports from the raw stored value, not from what the guard already replaced', () => {
    // The whole GUI half of issue #60 rests on this distinction, and it is invisible to a source-text
    // check: hand `problems()` the *guarded* value and it sees the schema default the guard just
    // substituted, answers "nothing is wrong" for every corrupt store, and the packaged app goes blind
    // again with every other assertion still green.
    const { backend } = fakeBackend({ githubRepos: { 'acme/widgets': widgets } })
    const reports: string[] = []
    const store = createGuardedStore(backend, '/data/config.json', (message) => reports.push(message))

    expect(store.get('githubRepos')).toEqual([])
    expect(store.problems().map((problem) => problem.field)).toEqual(['githubRepos'])
    expect(store.problems()[0]!.source).toBe('/data/config.json')
    expect(reports).toHaveLength(1)
  })

  it('fills a key the backend does not have from the schema, and calls that no problem', () => {
    // conf merges `defaults` only when it first writes the file, so a key an operator deletes by hand
    // comes back `undefined` — which must read as "the default applies", not as a discarded value, or
    // the GUI shows a corruption card offering a destructive reset while the CLI reports clean.
    const { backend } = fakeBackend()
    const reports: string[] = []
    const store = createGuardedStore(backend, '/data/config.json', (message) => reports.push(message))

    expect(store.get('githubRepos')).toEqual([])
    expect(store.problems()).toEqual([])
    expect(reports).toEqual([])
    // And it is the caller's array, not the shared default.
    store.get('githubRepos').push(widgets)
    expect(MAO_STORE_DEFAULTS.githubRepos).toEqual([])
    expect(store.get('githubRepos')).toEqual([])
  })

  it('writes through, and a write is what clears the report', () => {
    const { backend, data } = fakeBackend({ githubRepos: 'acme/widgets' })
    const store = createGuardedStore(backend, '/data/config.json', () => {})

    expect(store.problems()).toHaveLength(1)
    store.set('githubRepos', [widgets])

    expect(data.githubRepos).toEqual([widgets])
    expect(store.get('githubRepos')).toEqual([widgets])
    expect(store.problems()).toEqual([])
  })
})

describe('describeStoredProblems', () => {
  it('reports the fields the schema cannot use, from whatever raw values it is handed', () => {
    // Driven by a raw reader rather than a store, because that is what lets the two backends share it:
    // FileStore hands it its in-memory snapshot, electron/store.ts hands it electron-store's live get.
    const raw = { ...structuredClone(MAO_STORE_DEFAULTS), githubRepos: 7 } as unknown as MaoStoreSchema

    const problems = describeStoredProblems((key) => raw[key], '/tmp/config.json')

    expect(problems.map((problem) => problem.field)).toEqual(['githubRepos'])
    expect(problems[0]!.source).toBe('/tmp/config.json')
    expect(describeStoredProblems((key) => structuredClone(MAO_STORE_DEFAULTS)[key], '/tmp/c.json')).toEqual([])
  })
})

/**
 * Every guarded field, with one usable and one unusable entry each, so the classification table below
 * can be driven over all three rather than over the one this change was about.
 */
const GUARDED_ENTRY_FIXTURES: Array<{
  field: 'githubRepos' | 'aiProviders' | 'workflowTasks'
  describe_: (value: unknown, source: string) => string | null
  valid: unknown
  invalid: unknown
}> = [
  { field: 'githubRepos', describe_: describeUnusableRepoList, valid: widgets, invalid: null },
  { field: 'aiProviders', describe_: describeUnusableProviderList, valid: claude, invalid: { id: 'x' } },
  { field: 'workflowTasks', describe_: describeUnusableTaskQueue, valid: pendingTask, invalid: { id: 'task-2' } },
]

describe('stored shape classification', () => {
  /** The raw reader `describeStoredProblems` takes, with one field overridden and the rest healthy. */
  function problemsFor(field: keyof MaoStoreSchema, raw: unknown, source = '/tmp/config.json') {
    const values = { ...structuredClone(MAO_STORE_DEFAULTS), [field]: raw } as unknown as MaoStoreSchema
    return describeStoredProblems((key) => values[key], source)
  }

  it('reports exactly when it classifies a defect, for every field and every shape', () => {
    // The invariant the flattened `nothingUsable` rests on, and the one thing nothing in the compiler
    // can check. `storedValueProblem()` derives the defect and the message from the same raw value by
    // the same predicate and treats a disagreement as "nothing to report" rather than throwing — so a
    // describer whose non-null range drifted from the classifier would go silent on both surfaces at
    // once, which is precisely the silence issue #72 is about. The mixed row is what makes this
    // non-vacuous: with only wrong containers and clean arrays it passes against a describer that
    // ignores entries entirely.
    for (const { field, describe_, valid, invalid } of GUARDED_ENTRY_FIXTURES) {
      const shapes: Array<[unknown, string | null]> = [
        [[], null],
        [[valid], null],
        [[invalid], 'every-entry'],
        [[valid, invalid], 'some-entries'],
        ...DISCARDED_SHAPES.map(([shape]) => [shape, 'value'] as [unknown, string | null]),
      ]

      for (const [raw, expectedDefect] of shapes) {
        const problems = problemsFor(field, raw)
        const message = describe_(raw, '/tmp/config.json')

        expect([field, raw, problems.length === 1]).toEqual([field, raw, message !== null])
        expect([field, raw, problems[0]?.defect ?? null]).toEqual([field, raw, expectedDefect])
      }
    }
  })

  it('answers nothingUsable false only for a list some of whose entries survive', () => {
    // What gates the sidebar's whole-list reset. True for a wrong container and for an array with
    // nothing usable in it — both leave no row, so replacing the value loses nothing a caller could have
    // used — and false the moment one entry names something, because a reset would then delete it.
    for (const { field, valid, invalid } of GUARDED_ENTRY_FIXTURES) {
      expect(problemsFor(field, { keyed: valid })[0]!.nothingUsable).toBe(true)
      expect(problemsFor(field, [invalid])[0]!.nothingUsable).toBe(true)
      expect(problemsFor(field, [valid, invalid])[0]!.nothingUsable).toBe(false)
      expect(problemsFor(field, [valid])).toEqual([])
    }
  })
})

describe('an unloadable file answers the permission question too', () => {
  it('names no defect and refuses a whole-value replacement', () => {
    // Issue #67's whole-file problem observed no value, so it has no shape to name — but it still has to
    // answer whether replacing a whole value is lossless, and the only safe answer for a state that
    // established nothing is "no". `StoredValueProblem.nothingUsable` is required for exactly that
    // reason; `defect` is not.
    captureWarnings()
    const { store, filePath } = storeHolding({ githubRepos: [widgets] })
    fs.writeFileSync(filePath, '{ not json')

    const problems = store.problems()

    expect(problems).toHaveLength(1)
    expect(problems[0]!.wholeFile).toBe(true)
    expect(problems[0]!.defect).toBeUndefined()
    expect(problems[0]!.nothingUsable).toBe(false)
  })
})

describe('describeHealedStoredValue', () => {
  it('says which kind of write happened, because the two are not the same event', () => {
    // `mao repos remove` prints this after a write that made a reported problem go away. Calling a
    // dropped-entries write a replacement tells an operator whose readable repositories were *kept*
    // that their stored value is gone.
    const problem = { field: 'githubRepos' as const, source: '/tmp/config.json', message: 'ignored' }

    expect(describeHealedStoredValue({ ...problem, defect: 'value', nothingUsable: true })).toBe(
      'Replaced the unusable "githubRepos" value in /tmp/config.json.',
    )
    expect(describeHealedStoredValue({ ...problem, defect: 'every-entry', nothingUsable: true })).toBe(
      'Dropped the unusable "githubRepos" entries from /tmp/config.json.',
    )
    expect(describeHealedStoredValue({ ...problem, defect: 'some-entries', nothingUsable: false })).toBe(
      'Dropped the unusable "githubRepos" entries from /tmp/config.json, keeping the readable ones.',
    )
  })

  it('names the field and the file and nothing else', () => {
    const healed = describeHealedStoredValue({
      field: 'githubRepos',
      source: '/tmp/config.json',
      message: describeUnusableRepoList([widgets, null], '/tmp/config.json')!,
      defect: 'some-entries',
      nothingUsable: false,
    })

    expect(healed).not.toContain('acme')
    expect(healed).not.toContain('widgets')
  })
})

describe('describeUnusableRepoList', () => {
  it('reports nothing for a list', () => {
    expect(describeUnusableRepoList([], '/tmp/config.json')).toBeNull()
    expect(describeUnusableRepoList([widgets], '/tmp/config.json')).toBeNull()
  })

  it('distinguishes null from an object', () => {
    // `typeof` prints `object` for both, and they are the two likeliest hand-edits — an operator told
    // "is an object" about a `null` would go looking for the wrong thing.
    expect(describeUnusableRepoList(null, '/tmp/config.json')).toContain('is null')
    expect(describeUnusableRepoList({}, '/tmp/config.json')).toContain('is an object')
    expect(describeUnusableRepoList('x', '/tmp/config.json')).toContain('is a string')
    expect(describeUnusableRepoList(undefined, '/tmp/config.json')).toContain('is absent')
  })
})

describe('createStoredReadGuard', () => {
  it('reports through the injected reporter', () => {
    const reports: string[] = []
    const guard = createStoredReadGuard('/tmp/config.json', (message) => reports.push(message))

    expect(guard('githubRepos', {} as unknown as RepoRef[])).toEqual([])
    expect(reports).toHaveLength(1)
    expect(reports[0]).toContain('/tmp/config.json')
  })

  it('touches no field without a rule', () => {
    const reports: string[] = []
    const guard = createStoredReadGuard('/tmp/config.json', (message) => reports.push(message))

    expect(guard('githubToken', 'ghp_x')).toBe('ghp_x')
    expect(guard('theme', 'dark')).toBe('dark')
    expect(reports).toEqual([])
  })
})

/**
 * The repository root, anchored to this file rather than to whatever directory vitest was started in —
 * a guard that fails with ENOENT because someone narrowed a run from a subdirectory is a guard people
 * learn to dismiss. Mirrors the anchoring in src/electron-api.test.ts.
 */
const REPO_ROOT = path.join((import.meta as unknown as { dirname?: string }).dirname ?? path.join(process.cwd(), 'core'), '..')

/** Comments may legitimately name the guard; only executable text should satisfy these assertions. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

/**
 * The guard's one weakness, turned into a checked invariant.
 *
 * `MaoStore.get<K>(key): MaoStoreSchema[K]` is an assertion over unvalidated JSON, so a backend that
 * reads straight from its own storage compiles cleanly and then hands every caller a value of the wrong
 * shape — which is the bug, not a style slip. tsc cannot catch it, and the coupling ("both shipped
 * backends apply the same guard") is maintained by hand, so this asserts it the way
 * src/electron-api.test.ts asserts rule 6 and core/node-environment.test.ts asserts rule 8: by reading
 * the source. `FileStore` is covered by the behavioural tests above; Electron's backend cannot be, since
 * importing it from `core/` would break architecture rule 1 and `electron-store` needs a live Electron
 * app — so it is checked here as text instead.
 */
describe("electron/store.ts, the other MaoStore backend", () => {
  const source = withoutComments(fs.readFileSync(path.join(REPO_ROOT, 'electron', 'store.ts'), 'utf-8'))

  it("is core's composition and nothing else", () => {
    // What is left to check once the behaviour lives in core (covered behaviourally against a conf-shaped
    // fake in the block below): that this file only composes. The electron-store instance is now built
    // inside the thunk `openGuardedStoreFile` calls, so it is never bound to a name at all — the bypass
    // this used to guard against (`backing.store[key]`, tsc-clean and naming no `get`) has nothing to
    // reach for.
    expect(source).toMatch(/openGuardedStoreFile\(/)
    expect([...source.matchAll(/openGuardedStoreFile\(/g)]).toHaveLength(1)
    expect([...source.matchAll(/new Store</g)]).toHaveLength(1)
    expect(source).not.toMatch(/const\s+\w+\s*=\s*new Store</)
    // Not `createGuardedStore` directly: that composes a backend which already exists, and conf's
    // constructor is exactly what must not run before the file is judged.
    expect(source).not.toMatch(/createGuardedStore\(/)
  })

  it('judges the file before electron-store is constructed, never after', () => {
    // The ordering is the whole fix for the GUI half of #67. conf writes merged defaults from its own
    // constructor for a valid-JSON non-object file, so a check placed after `new Store(...)` would run on
    // a file conf had already destroyed.
    const gate = source.indexOf('openGuardedStoreFile(')
    const construct = source.indexOf('new Store<')
    // Both anchors asserted present first: `indexOf` answers -1 for a call that is not there, and -1 is
    // less than any real offset — so comparing them alone passes vacuously for a file that dropped the
    // gate entirely, which is the regression this test exists to catch.
    expect(gate, 'electron/store.ts must call openGuardedStoreFile').toBeGreaterThanOrEqual(0)
    expect(construct, 'electron/store.ts must construct an electron-store instance').toBeGreaterThanOrEqual(0)
    expect(gate).toBeLessThan(construct)
  })

  it('pins the options that decide the config path, so the judged file is the one conf opens', () => {
    // `openGuardedStoreFile` needs the path before an instance exists, so it cannot read `backing.path`.
    // Leaving `cwd`/`name` to conf's defaults would make the two agree only by matching those defaults
    // from memory — and the gate would then judge a file conf does not open.
    // The VALUE, not merely the key: `/cwd:/` matched any value at all, so the one property this test is
    // named for went unchecked. If `cwd` drifts, `loadStoredFileStrict(configPath)` judges one file while
    // conf opens and writes another, and `createStoredFileParser(configPath)` is bound to the wrong
    // source — and architecture rule 1 keeps this file out of reach of a behavioural test, so this
    // assertion is the only thing holding it.
    expect(source).toMatch(/cwd: path\.dirname\(configPath\)/)
    expect(source).toMatch(/name: 'config'/)
    expect(source).toMatch(/openGuardedStoreFile\(configPath,/)
  })

  it("hands conf core's own deserializer, so no read of its own escapes the rule", () => {
    // The pre-check cannot cover conf's constructor-time read, nor the one its `set()` does to merge.
    // Both were measured destroying the file / leaking V8's quoted bytes before this option was passed.
    expect(source).toMatch(/deserialize:\s*createStoredFileParser\(configPath\)/)
  })

  it("never turns on electron-store's clearInvalidConfig recovery", () => {
    // conf's default is `false`, which is what makes an unparseable file rethrow instead of resetting.
    // Enabling it is the obvious-looking fix for "the GUI won't start" and is the bug: conf would answer
    // `{}` and then write the defaults over the file, inside the library where no gate can intercept it.
    // Asserted on comment-stripped source, so the option can still be named in a comment saying why.
    expect(source).not.toMatch(/clearInvalidConfig/)
  })

  it('exports only the guarded store, never the raw backend', () => {
    // Keeping the electron-store instance exported would leave the bypass one import away, and an
    // `ipcMain.handle` that reached for it would read past the guard with nothing to flag it.
    const exported = [...source.matchAll(/^export\s+(?:const|let|var|function|class)\s+(\w+)/gm)].map((m) => m[1])

    expect(exported).toEqual(['store'])
    expect(source).toMatch(/export const store: MaoStore\b/)
  })
})

/**
 * `openGuardedStoreFile` — the composition `electron/store.ts` is, tested behaviourally.
 *
 * The real backend cannot be imported from `core/` (architecture rule 1) and electron-store needs a live
 * Electron app, which is why that file could only ever be checked as text. The behaviour it delegates to
 * *is* reachable here, so the conf-shaped hazards are pinned against a fake that reproduces them: a
 * constructor that writes merged defaults over a file it could parse, and one that rethrows V8's own
 * parse error. Both are measured conf 14.0.0 behaviour, not hypotheticals.
 */
describe('openGuardedStoreFile', () => {
  /** What the file parses to, or `undefined` when it holds no usable settings object. */
  /**
   * conf's `store` getter, as measured: parse, then `Object.assign` onto a plain object.
   *
   * The load-bearing detail is what it does **not** do. A parse failure propagates (`clearInvalidConfig`
   * defaults to `false`), but a root it can still coerce does not fail at all — `[1,2,3]` becomes
   * `{0:1,1:2,2:3}` and `null` becomes `{}`, so every schema key simply reads as absent and the store
   * looks healthy. A fake that answered `undefined` for those would hide the whole P1 hazard.
   */
  function confLikeRead(filePath: string): Record<string, unknown> {
    let text: string
    try {
      text = fs.readFileSync(filePath, 'utf-8')
    } catch (error) {
      // conf's getter answers an empty store for a missing file and lets every other errno propagate.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw error
    }
    return Object.assign({}, JSON.parse(text)) as Record<string, unknown>
  }

  /**
   * conf 14.0.0's constructor and read model.
   *
   * Three behaviours matter and all three are reproduced: it reads and merges `defaults` **inside the
   * constructor** and writes them back when the result differs from the file — which is what destroys a
   * valid-JSON non-object file; it re-reads and re-parses on every `get`, so a key an operator deletes
   * comes back `undefined` and a file that turns bad mid-session starts throwing from reads; and it
   * rethrows a parse failure rather than resetting.
   */
  function confLikeConstruct(filePath: string, calls: string[]) {
    return () => {
      calls.push('constructed')
      const parsed = confLikeRead(filePath)
      const merged = { ...structuredClone(MAO_STORE_DEFAULTS), ...parsed }
      if (JSON.stringify(parsed) !== JSON.stringify(merged)) {
        fs.writeFileSync(filePath, JSON.stringify(merged, null, 2))
      }
      return {
        get: <K extends keyof MaoStoreSchema>(key: K) =>
          confLikeRead(filePath)[key] as MaoStoreSchema[K] | undefined,
        set: <K extends keyof MaoStoreSchema>(key: K, value: MaoStoreSchema[K]) => {
          fs.writeFileSync(filePath, JSON.stringify({ ...confLikeRead(filePath), [key]: value }, null, 2))
        },
      } satisfies StoredValueBackend
    }
  }

  it('does not construct the backend for a valid-JSON non-object file, so nothing rewrites it', () => {
    // The GUI half of issue #67, and the reason the check cannot live in `set()`: conf destroys the file
    // from its constructor, before any write exists to refuse. Measured for all four shapes.
    for (const bytes of ['null', '[]', '"ghp_x"', '42']) {
      const filePath = rawConfigFile(bytes)
      const calls: string[] = []

      expect(() => openGuardedStoreFile(filePath, confLikeConstruct(filePath, calls)), bytes).toThrow(
        UnreadableStoreError,
      )
      expect(calls, bytes).toEqual([])
      expect(fs.readFileSync(filePath, 'utf-8'), bytes).toBe(bytes)
    }
  })

  it('does not construct the backend for an unparseable file either', () => {
    const filePath = rawConfigFile('{ "githubToken": ')
    const calls: string[] = []

    const open = () => openGuardedStoreFile(filePath, confLikeConstruct(filePath, calls))

    expect(open).toThrow(UnreadableStoreError)
    expect(calls).toEqual([])
    expect(fs.readFileSync(filePath, 'utf-8')).toBe('{ "githubToken": ')
  })

  it('does construct for a missing file and for a usable one', () => {
    // The gate must not brick a fresh install, which is the only case where answering defaults is right.
    const missing = missingConfigFile()
    const missingCalls: string[] = []
    openGuardedStoreFile(missing, confLikeConstruct(missing, missingCalls))
    expect(missingCalls).toEqual(['constructed'])

    const usable = rawConfigFile(JSON.stringify({ theme: 'dark' }))
    const usableCalls: string[] = []
    openGuardedStoreFile(usable, confLikeConstruct(usable, usableCalls))
    expect(usableCalls).toEqual(['constructed'])
  })

  it('keeps the file bytes out of a construction failure, and attaches no cause', () => {
    // conf rethrows V8's parse error, and V8 puts the input's first ten characters into it — so for a
    // config.json clobbered down to a bare token, letting that escape publishes the credential into the
    // main process's logs. The file here is usable, so the gate passes and `construct` is reached: that is
    // the narrow window where conf can still fail, and the rewrap is what covers it.
    const filePath = rawConfigFile(JSON.stringify({ theme: 'dark' }))
    const short = 'ghp_SENTINEL_X'
    const long = 'ghp_SENTINEL_MUST_SURVIVE_INTACT'

    for (const secret of [short, long]) {
      let caught: unknown
      try {
        openGuardedStoreFile(filePath, () => {
          // Exactly what conf does: let `JSON.parse`'s own error out of the constructor.
          JSON.parse(secret)
          throw new Error('unreachable')
        })
      } catch (error) {
        caught = error
      }

      expect(caught, secret).toBeInstanceOf(UnreadableStoreError)
      const message = String((caught as Error).message)
      expect(message, secret).not.toContain(secret)
      expect(message, secret).not.toContain('ghp_')
      expect((caught as Error).cause, secret).toBeUndefined()
      expect((caught as UnreadableStoreError).failure, secret).toBe('unparseable')
    }
  })

  it('refuses writes after the file is replaced with a non-object, post-construction', () => {
    // conf does not fail for a root it can still coerce — `[1,2,3]` becomes `{0:1,1:2,2:3}` — so after a
    // clean boot every schema key read as absent and the store looked healthy. The write gate passed and
    // the next `set()` rewrote the file from defaults: issue #67 again, on the far side of boot. Judging
    // the file at construction cannot cover this, which is why the fresh read has to be strict too.
    for (const bytes of ['[1,2,3]', '"ghp_x"', 'null', '42']) {
      captureWarnings()
      const filePath = rawConfigFile(JSON.stringify({ githubToken: 'ghp_keep', theme: 'dark' }))
      const store = openGuardedStoreFile(filePath, confLikeConstruct(filePath, []))
      fs.writeFileSync(filePath, bytes)

      expect(() => store.set('theme', 'dark'), bytes).toThrow(/Refusing to write/)
      expect(fs.readFileSync(filePath, 'utf-8'), bytes).toBe(bytes)
    }
  })

  it('reports it, and refuses the conditional write too, once the file has turned non-object', () => {
    // The diagnostic and the recovery path have to agree with the gate: an observation taken while the
    // file was healthy must not stay usable as a witness after it is not.
    captureWarnings()
    const filePath = rawConfigFile(JSON.stringify({ theme: 'dark' }))
    const store = openGuardedStoreFile(filePath, confLikeConstruct(filePath, []))
    const healthy = store.inspect('workflowTasks')

    expect(healthy.readable).toBe(true)
    expect(store.problems()).toEqual([])

    fs.writeFileSync(filePath, '[1,2,3]')

    expect(store.inspect('workflowTasks').readable).toBe(false)
    expect(store.setIfUnchanged('workflowTasks', healthy.witness, [])).toBe('unverifiable')
    expect(store.problems()).toHaveLength(1)
    expect(fs.readFileSync(filePath, 'utf-8')).toBe('[1,2,3]')
  })

  it('returns a store that coerces and reports a wrong-shaped field, like the other backend', () => {
    // A file that LOADED with one field of the wrong shape is the other axis entirely, and must still
    // behave as it did: coerce on read, report through `problems()`, and let the next write heal it.
    captureWarnings()
    const filePath = rawConfigFile(JSON.stringify({ githubRepos: 'nonsense' }))
    const calls: string[] = []

    const store = openGuardedStoreFile(filePath, confLikeConstruct(filePath, calls))

    expect(calls).toEqual(['constructed'])
    expect(store.get('githubRepos')).toEqual([])
    expect(store.problems().map((problem) => problem.field)).toEqual(['githubRepos'])

    store.set('githubRepos', [widgets])

    expect(store.get('githubRepos')).toEqual([widgets])
    expect(store.problems()).toEqual([])
  })
})

describe('cli config import-providers', () => {
  function unreadableImportMessage(inputPath: string): string {
    const { store } = storeHolding({ aiProviders: [claude] })
    const log = vi.fn()
    let message = ''

    try {
      importProvidersFromFile(inputPath, store, log)
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }

    expect(log).not.toHaveBeenCalled()
    return message
  }

  it("forwards the store's own refusal report rather than replacing it", () => {
    // Before the write could be *refused*, this catch had nothing to swallow — an unreadable file was
    // destroyed silently. Now "the destination write failed" would be the only thing this one command
    // says, while `config set-theme`, `repos remove` and `workflow clear-completed` all print the
    // per-cause report in full. The store's messages are value-free by contract, which is why the
    // `validateWrite` branch above already forwards one verbatim.
    captureWarnings()
    const configPath = rawConfigFile('{ "aiProviders": ')
    const store = new FileStore(configPath)
    const providersPath = rawConfigFile(JSON.stringify([claude]))
    const log = vi.fn()

    let message = ''
    try {
      importProvidersFromFile(providersPath, store, log)
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }

    expect(log).not.toHaveBeenCalled()
    expect(message).toContain('Refusing to write "aiProviders"')
    expect(message).toContain('Nothing has been written')
    expect(message).toContain(configPath)
    expect(message).toContain('not valid JSON')
    // Still value-free: the report says so itself, and nothing from the file is interpolated.
    expect(message).not.toContain('ghp_')
    expect(fs.readFileSync(configPath, 'utf-8')).toBe('{ "aiProviders": ')
  })

  it('redacts an arbitrary backend error instead of trusting its message', () => {
    const secret = 'sk-provider-value-that-must-not-escape'
    const { store } = storeHolding({ aiProviders: [] })
    const inputPath = rawConfigFile(JSON.stringify([claude]))
    const log = vi.fn()
    vi.spyOn(store, 'set').mockImplementation(() => {
      throw new Error(`backend rejected apiKey=${secret}`)
    })

    let message = ''
    try {
      importProvidersFromFile(inputPath, store, log)
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }

    expect(message).toContain('the destination write failed')
    expect(message).not.toContain(secret)
    expect(message).not.toContain('backend rejected')
    expect(log).not.toHaveBeenCalled()
  })

  it('does not trust a publicly constructible store-read error as a safe backend report', () => {
    const secret = 'sk-forged-store-source-must-not-escape'
    const { store } = storeHolding({ aiProviders: [] })
    const inputPath = rawConfigFile(JSON.stringify([claude]))
    const log = vi.fn()
    vi.spyOn(store, 'set').mockImplementation(() => {
      throw new UnreadableStoreError(`apiKey=${secret}`, 'unparseable')
    })

    let message = ''
    try {
      importProvidersFromFile(inputPath, store, log)
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }

    expect(message).toContain('the destination write failed')
    expect(message).not.toContain(secret)
    expect(message).not.toContain('apiKey=')
    expect(log).not.toHaveBeenCalled()
  })

  it('keeps Windows path separators readable in a quoted rejection path', () => {
    const inputPath = String.raw`C:\Users\mao\missing-providers.json`
    const resolvedPath = path.resolve(inputPath)
    const message = unreadableImportMessage(inputPath)

    expect(message).toContain(`"${resolvedPath}"`)
    expect(message).not.toContain(JSON.stringify(resolvedPath))
  })

  it('keeps control characters, literal escapes and quoted backslashes distinct', () => {
    const newlinePath = path.resolve('providers\nlist.json')
    const literalEscapePath = path.resolve(String.raw`providers\nlist.json`)
    const percentEscapePath = path.resolve('providers%0Alist.json')
    const quotedBackslashPath = path.resolve(String.raw`providers\"draft.json`)

    const newlineMessage = unreadableImportMessage('providers\nlist.json')
    const literalEscapeMessage = unreadableImportMessage(String.raw`providers\nlist.json`)
    const percentEscapeMessage = unreadableImportMessage('providers%0Alist.json')
    const quotedBackslashMessage = unreadableImportMessage(String.raw`providers\"draft.json`)

    expect(newlineMessage).toContain(`"${newlinePath.replace('\n', '%0A')}"`)
    expect(newlineMessage).not.toContain('\n')
    expect(literalEscapeMessage).toContain(`"${literalEscapePath}"`)
    expect(newlineMessage).not.toBe(literalEscapeMessage)
    expect(percentEscapeMessage).toContain(`"${percentEscapePath.replace('%', '%25')}"`)
    expect(newlineMessage).not.toBe(percentEscapeMessage)
    expect(quotedBackslashMessage).toContain(`"${quotedBackslashPath.replace('"', '%22')}"`)
    expect(quotedBackslashMessage).not.toContain(`"${quotedBackslashPath}"`)
  })

  it('escapes the line separators that would split a one-line diagnostic', () => {
    // The only characters the escape set renders with the four-digit `%uXXXX` form, and the only ones
    // a terminal would treat as a line break inside what every other path keeps to a single line.
    for (const [separator, escape] of [
      ['\u2028', '%u2028'],
      ['\u2029', '%u2029'],
    ]) {
      const resolvedPath = path.resolve(`providers${separator}list.json`)
      const message = unreadableImportMessage(`providers${separator}list.json`)

      expect(message).toContain(`"${resolvedPath.replace(separator, escape)}"`)
      expect(message).not.toContain(separator)
    }
  })

  it('names the invalid input file, preserves the durable list and emits no success log', () => {
    const { store, filePath } = storeHolding({ aiProviders: [claude] })
    const inputPath = path.join(path.dirname(filePath), 'invalid-providers.json')
    fs.writeFileSync(inputPath, JSON.stringify([null]))
    const log = vi.fn()

    expect(() => importProvidersFromFile(inputPath, store, log)).toThrow(
      new RegExp(`Cannot import AI providers from .*${path.basename(inputPath)}.*1 invalid entry`),
    )

    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).aiProviders).toEqual([claude])
    expect(log).not.toHaveBeenCalled()
  })

  it('persists a valid list before logging its provider ids', () => {
    const { store, filePath } = storeHolding({ aiProviders: [] })
    const inputPath = path.join(path.dirname(filePath), 'valid-providers.json')
    fs.writeFileSync(inputPath, JSON.stringify([claude]))
    const log = vi.fn(() => {
      expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).aiProviders).toEqual([claude])
    })

    expect(importProvidersFromFile(inputPath, store, log)).toEqual([claude])
    expect(log).toHaveBeenCalledWith('Imported 1 AI provider(s): claude')
  })
})

/**
 * `MaoStore.inspect()` — one read answering both "what may I use" and "did the guard replace it".
 *
 * It exists because `get()` and `problems()` are two reads, and conf re-reads and re-parses the whole
 * config file on every `get`. `createMaoApp` decided the queue latch from one and restored from the
 * other, so a value changed between them left the host unlatched holding a coerced empty queue.
 */
describe('MaoStore.inspect', () => {
  it('answers value and problem from the same read, and says the read succeeded', () => {
    captureWarnings()
    const { store } = storeHolding({ workflowTasks: { 'task-1': pendingTask } })

    const observed = store.inspect('workflowTasks')

    expect(observed.readable).toBe(true)
    expect(observed.value).toEqual([])
    expect(observed.problem).toContain('"workflowTasks"')
  })

  it('reports no problem for a healthy value, and hands back what is stored', () => {
    const warn = captureWarnings()
    const { store } = storeHolding({ workflowTasks: [pendingTask] })

    const observed = store.inspect('workflowTasks')

    expect(observed.value).toEqual([pendingTask])
    expect(observed.problem).toBeUndefined()
    expect(observed.readable).toBe(true)
    // A witness is produced for a healthy value too — that is what makes a conditional write possible.
    expect(observed.witness).toBeTypeOf('string')
    expect(warn).not.toHaveBeenCalled()
  })

  it('filters a mixed queue but witnesses the complete raw value for conditional recovery', () => {
    captureWarnings()
    const raw = [pendingTask, null]
    const { store, filePath } = storeHolding({ workflowTasks: raw })

    const observed = store.inspect('workflowTasks')

    expect(observed.value).toEqual([pendingTask])
    expect(observed.problem).toContain('1 invalid queued task')
    // A different invalid entry is still a different raw durable value. If the witness came from the
    // filtered list, this external change would compare equal and recovery would overwrite it.
    fs.writeFileSync(filePath, JSON.stringify({ workflowTasks: [pendingTask, {}] }, null, 2))
    expect(store.setIfUnchanged('workflowTasks', observed.witness, [pendingTask])).toBe('superseded')
    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).workflowTasks).toEqual([pendingTask, {}])
  })

  it('cannot disagree with itself when the backend changes between two reads', () => {
    // The regression for the second window review found. This backend flips from a healthy array to a
    // non-array on its SECOND read, which models conf re-reading the file while another process edits
    // it. Two reads (problems() then get()) would see "healthy" and then a coerced `[]`; one inspect()
    // cannot, because there is no second read to disagree with.
    captureWarnings()
    let reads = 0
    const flipping = fakeBackend({ workflowTasks: [pendingTask] })
    const store = createGuardedStore(
      {
        get: <K extends keyof MaoStoreSchema>(key: K) => {
          if (key !== 'workflowTasks') return flipping.backend.get(key)
          reads += 1
          return (reads === 1 ? [pendingTask] : { 'task-1': pendingTask }) as unknown as MaoStoreSchema[K]
        },
        set: flipping.backend.set,
      },
      '/tmp/config.json',
    )

    const observed = store.inspect('workflowTasks')

    // Whichever read it got, the verdict and the value describe the SAME one: either a healthy array
    // with no problem, or a coerced empty list WITH a problem. Never healthy-verdict + coerced value.
    expect(reads).toBe(1)
    if (observed.problem === undefined) expect(observed.value).toEqual([pendingTask])
    else expect(observed.value).toEqual([])
  })

  it('fails closed when the backend read throws, without quoting the error', () => {
    // `readable: false` is a third answer, not a flavour of "unusable": a caller about to WRITE must
    // refuse rather than assume the value is still the corrupt one it last saw.
    const store = createGuardedStore(
      {
        get: () => {
          throw new Error("EACCES: permission denied, open '/tmp/ghp_secretish/config.json'")
        },
        set: () => {},
      },
      '/tmp/config.json',
    )

    const observed = store.inspect('workflowTasks')

    expect(observed.readable).toBe(false)
    expect(observed.value).toEqual([])
    expect(observed.problem).toContain('could not read')
    expect(observed.problem).not.toContain('EACCES')
    expect(observed.problem).not.toContain('ghp_secretish')
  })

  it('warns once, exactly as get() does, so an observation and a read cannot differ', () => {
    const warn = captureWarnings()
    const { store } = storeHolding({ workflowTasks: 'task-1' })

    store.inspect('workflowTasks')
    store.get('workflowTasks')
    store.inspect('workflowTasks')

    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('describeUninspectableStore', () => {
  it('names the field and the file and nothing else', () => {
    const message = describeUninspectableStore('workflowTasks', '/tmp/config.json')

    expect(message).toContain('"workflowTasks"')
    expect(message).toContain('/tmp/config.json')
    expect(message).toContain('unusable')
  })

  it('keeps its original wording when the failure kind is unknown', () => {
    // `core/app.ts`'s `observeStoredQueue` falls back to this with no error to classify, so the
    // kind-less form has to stay a complete, true sentence rather than a gap where a cause would go.
    const message = describeUninspectableStore('workflowTasks', '/tmp/config.json')

    expect(message).toContain('Check the file and the permissions on it')
    expect(message).not.toContain('  ')
  })

  it('names the cause and the matching remedy once the kind is known', () => {
    const parse = describeUninspectableStore('workflowTasks', '/tmp/config.json', 'unparseable')
    const shape = describeUninspectableStore('workflowTasks', '/tmp/config.json', 'not-an-object')
    const perms = describeUninspectableStore('workflowTasks', '/tmp/config.json', 'unreadable')

    expect(parse).toContain('not valid JSON')
    expect(parse).toContain('Repair the JSON')
    expect(shape).toContain('not a JSON object')
    expect(perms).toContain('filesystem refused to open it')
    expect(perms).toContain('permissions and owner')
  })
})

/**
 * `setIfUnchanged()` — the conditional write the recovery rests on, and `FileStore`'s freshness.
 *
 * Observing before writing is not the same as writing conditionally: a repair landing between the two is
 * destroyed by an unconditional `set` and reported as success. These pin the three parts that make the
 * difference — the comparison itself, refusing when it cannot be made, and reading what is on disk *now*
 * rather than what was there when the store was constructed.
 */
describe('MaoStore.setIfUnchanged', () => {
  it('writes when the stored value still matches the witness', () => {
    captureWarnings()
    const { store, filePath } = storeHolding({ workflowTasks: { 'task-1': pendingTask } })

    const observed = store.inspect('workflowTasks')
    expect(store.setIfUnchanged('workflowTasks', observed.witness, [])).toBe('written')

    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).workflowTasks).toEqual([])
  })

  it('rejects an invalid replacement before comparing or writing', () => {
    captureWarnings()
    const raw = [pendingTask, null]
    const { store, filePath } = storeHolding({ workflowTasks: raw })
    const observed = store.inspect('workflowTasks')

    expect(store.setIfUnchanged('workflowTasks', observed.witness, [null] as unknown as QueuedTask[])).toBe(
      'invalid',
    )
    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).workflowTasks).toEqual(raw)
  })

  it('returns invalid before reading fresh state or calling the backend write', () => {
    let freshReads = 0
    let writes = 0
    const store = createGuardedStore(
      {
        get: () => [pendingTask] as never,
        getFresh: <K extends keyof MaoStoreSchema>(_key: K) => {
          freshReads += 1
          return [pendingTask] as MaoStoreSchema[K]
        },
        set: () => {
          writes += 1
        },
      },
      '/tmp/config.json',
    )

    expect(store.setIfUnchanged('workflowTasks', 'unused-witness', [null] as unknown as QueuedTask[])).toBe(
      'invalid',
    )
    expect(freshReads).toBe(0)
    expect(writes).toBe(0)
  })

  it('refuses, and writes nothing, when the stored value moved since the observation', () => {
    captureWarnings()
    const { store, filePath } = storeHolding({ workflowTasks: { 'task-1': pendingTask } })
    const observed = store.inspect('workflowTasks')

    // Another process repairs the queue after the observation and before the write.
    fs.writeFileSync(filePath, JSON.stringify({ workflowTasks: [pendingTask] }, null, 2))

    expect(store.setIfUnchanged('workflowTasks', observed.witness, [])).toBe('superseded')
    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).workflowTasks).toEqual([pendingTask])
  })

  it('refuses when there is no witness to compare against', () => {
    // `witnessOf` answers undefined for a value it cannot serialize. Writing then would be a guess about
    // a value nobody established, which is the whole failure this member exists to prevent.
    captureWarnings()
    const { store, filePath } = storeHolding({ workflowTasks: { 'task-1': pendingTask } })

    expect(store.setIfUnchanged('workflowTasks', undefined, [])).toBe('unverifiable')
    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).workflowTasks).toEqual({ 'task-1': pendingTask })
  })

  it('refuses when the file cannot be read, rather than treating it as unchanged', () => {
    captureWarnings()
    const { store, filePath } = storeHolding({ workflowTasks: { 'task-1': pendingTask } })
    const observed = store.inspect('workflowTasks')

    // Present but unparseable. `loadStrict` must throw for this, so the compare answers "unknown" — the
    // swallowing `load()` the constructor uses would read it as `{}` and could compare equal by accident.
    fs.writeFileSync(filePath, '{ "workflowTasks": [')

    expect(store.setIfUnchanged('workflowTasks', observed.witness, [])).toBe('unverifiable')
  })

  it('FileStore observes what is on disk now, not its constructor snapshot', () => {
    // The gap review named: `get` answers from the snapshot, so an `inspect` built on it would compare a
    // CLI recovery against a value taken at construction and miss a repair that had already landed.
    const warn = captureWarnings()
    const { store, filePath } = storeHolding({ workflowTasks: [pendingTask] })
    expect(store.inspect('workflowTasks').problem).toBeUndefined()

    fs.writeFileSync(filePath, JSON.stringify({ workflowTasks: { 'task-1': pendingTask } }, null, 2))

    // Fresh: the observation sees the corruption that landed after construction.
    expect(store.inspect('workflowTasks').problem).toContain('"workflowTasks"')
    // And `get` deliberately still answers from the snapshot — the fresh read is NOT written back, so a
    // recovery cannot change what every other reader in the process sees.
    expect(store.get('workflowTasks')).toEqual([pendingTask])
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('FileStore reports an unreadable file as unobservable, not as empty', () => {
    captureWarnings()
    const { store, filePath } = storeHolding({ workflowTasks: [pendingTask] })

    fs.writeFileSync(filePath, 'not json at all')

    const observed = store.inspect('workflowTasks')
    expect(observed.readable).toBe(false)
    expect(observed.witness).toBeUndefined()
    expect(observed.problem).toContain('could not read')
  })
})

/**
 * The limit of `setIfUnchanged()`, pinned so it lives in the suite rather than only in a comment.
 *
 * Two revisions of PR #69 claimed the read-then-clobber window was closed when it was only narrowed to
 * the compare -> write interval. This suite said that if a lock ever genuinely closed it, the suite would
 * have to be rewritten deliberately — and issue #73 added that lock, so this is the rewrite. What it now
 * pins is the exact boundary: against another **MAO** process the interval is closed (both backends take
 * the config file's write lock around it), and against a writer that takes no lock — a hand-edit, another
 * tool — it is still open. Both halves are executable so neither claim can drift.
 */
describe('setIfUnchanged — what it does and does not close', () => {
  it('is atomic against other callers in this process', () => {
    // The half that IS guaranteed, and the reason: nothing may be inserted between the compare and the
    // write, so no other JavaScript here can interleave. A backend that counts reads proves the pair runs
    // back to back with no second observation in between.
    const reads: string[] = []
    const data: Record<string, unknown> = { workflowTasks: { 'task-1': pendingTask } }
    const store = createGuardedStore(
      {
        get: <K extends keyof MaoStoreSchema>(key: K) => data[key] as MaoStoreSchema[K] | undefined,
        getFresh: <K extends keyof MaoStoreSchema>(key: K) => {
          reads.push(String(key))
          return data[key] as MaoStoreSchema[K] | undefined
        },
        set: <K extends keyof MaoStoreSchema>(key: K, value: MaoStoreSchema[K]) => {
          data[key] = value
        },
      },
      '/tmp/config.json',
    )
    captureWarnings()

    const observed = store.inspect('workflowTasks')
    reads.length = 0
    expect(store.setIfUnchanged('workflowTasks', observed.witness, [])).toBe('written')

    // Exactly one read — the compare — and then the write. No window for a same-process caller.
    expect(reads).toEqual(['workflowTasks'])
  })

  it('closes the window against another MAO process: its write cannot land inside the interval', () => {
    // The scenario the residue test below reproduces, but with the writer being another real `FileStore`
    // on the same file — i.e. another MAO process. It tries to write while A sits between its compare
    // and its rename; it has to take the lock A holds, so it waits and is refused instead of landing.
    captureWarnings()
    const { store: a, filePath } = storeHolding({ workflowTasks: { 'task-1': pendingTask } })
    const b = new FileStore(filePath, { lock: { timeoutMs: 20 } })
    const observedByA = a.inspect('workflowTasks')
    const observedByB = b.inspect('workflowTasks')

    let competing: unknown = 'never attempted'
    let armed = true
    const realReadFileSync = fs.readFileSync
    vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      const text = (realReadFileSync as (...args: unknown[]) => unknown)(file, ...rest)
      if (armed && String(file) === filePath) {
        // A's compare read has just answered. B's repair, attempted right here, is the interleaving.
        armed = false
        try {
          b.set('workflowTasks', [pendingTask])
          competing = 'landed'
        } catch (err) {
          competing = err
        }
      }
      return text
    }) as typeof fs.readFileSync)

    expect(a.setIfUnchanged('workflowTasks', observedByA.witness, [])).toBe('written')
    vi.restoreAllMocks()

    expect(competing).toBeInstanceOf(StoreLockError)
    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).workflowTasks).toEqual([])
    // And B, retrying the conditional form of its write, is told the value moved rather than clobbering A.
    expect(b.setIfUnchanged('workflowTasks', observedByB.witness, [pendingTask])).toBe('superseded')
  })

  it('does NOT close the window against a writer that takes no lock, and must not claim to', () => {
    // The honest residue that remains. This backend has no `exclusive`, and repairs the value *after* the
    // compare read has answered — which is what a hand-edit, or any tool that does not take MAO's lock,
    // landing between our compare and our rename looks like from here. The repair is overwritten and the
    // result is still 'written'.
    //
    // Keeping this as an executable assertion rather than prose is the point: it is the exact scenario
    // review reproduced, and recording it stops "atomic" wording coming back.
    const data: Record<string, unknown> = { workflowTasks: { 'task-1': pendingTask } }
    let repairAfterNextRead = false
    const store = createGuardedStore(
      {
        get: <K extends keyof MaoStoreSchema>(key: K) => data[key] as MaoStoreSchema[K] | undefined,
        getFresh: <K extends keyof MaoStoreSchema>(key: K) => {
          const value = data[key] as MaoStoreSchema[K] | undefined
          if (key === 'workflowTasks' && repairAfterNextRead) {
            repairAfterNextRead = false
            data.workflowTasks = [pendingTask]
          }
          return value
        },
        set: <K extends keyof MaoStoreSchema>(key: K, value: MaoStoreSchema[K]) => {
          data[key] = value
        },
      },
      '/tmp/config.json',
    )
    captureWarnings()

    const observed = store.inspect('workflowTasks')
    repairAfterNextRead = true

    expect(store.setIfUnchanged('workflowTasks', observed.witness, [])).toBe('written')
    // The repair is gone. The lock closes this only for writers that take it — see the test above.
    expect(data.workflowTasks).toEqual([])
  })
})

/**
 * Two `FileStore`s on one `config.json` — a long-running `mao run` (A, opened first and kept) beside a
 * one-shot command in another terminal (B). Issue #73's reproduction, step for step.
 *
 * Before the fix A's every write rewrote the whole file from the snapshot it took at construction, so
 * the moment its queue persisted, everything B had changed in the meantime was put back.
 */
describe('FileStore across processes (issue #73)', () => {
  const changes: Array<[keyof MaoStoreSchema, unknown]> = [
    ['githubRepos', [widgets]],
    ['githubToken', 'ghp_changed_elsewhere'],
    ['aiProviders', [claude]],
    ['theme', 'dark'],
    ['design', 'crimson'],
    ['language', 'ko'],
    ['buildSha', 'abc123'],
  ]

  it.each(changes)('a stale writer of workflowTasks keeps another process\'s %s', (field, value) => {
    const { store: a, filePath } = storeHolding({ githubRepos: [gadgets], githubToken: 'ghp_original' })
    const b = new FileStore(filePath)

    b.set(field, value as never)
    a.set('workflowTasks', [pendingTask])

    const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
    expect(onDisk[field]).toEqual(value)
    expect(onDisk.workflowTasks).toEqual([pendingTask])
    // A fresh process reads both, which is what every later command sees.
    expect(new FileStore(filePath).get(field)).toEqual(value)
  })

  it('does not put back an unusable githubRepos another process already repaired (PR #66)', () => {
    // A boots holding the object-shaped list; B runs the recovery the store's own report names. Before
    // the fix, A's next queue write restored the object and the recovery silently undid itself.
    captureWarnings()
    const unusable = { 'acme/widgets': widgets }
    const { store: a, filePath } = storeHolding({ githubRepos: unusable })
    const b = new FileStore(filePath)

    b.set('githubRepos', [])
    a.set('workflowTasks', [pendingTask])

    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).githubRepos).toEqual([])
    expect(new FileStore(filePath).problems()).toEqual([])
  })

  it('updates its own snapshot for the key it wrote', () => {
    const { store, filePath } = storeHolding({})

    store.set('theme', 'dark')

    expect(store.get('theme')).toBe('dark')
    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).theme).toBe('dark')
  })

  it('keeps keys it does not know about, as a newer build might have written them', () => {
    const { store, filePath } = storeHolding({ futureSetting: { enabled: true } })

    store.set('theme', 'dark')

    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).futureSetting).toEqual({ enabled: true })
  })

  it('still creates a missing file, as a fresh install does', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-store-test-'))
    tmpDirs.push(dir)
    const filePath = path.join(dir, 'config.json')
    const store = new FileStore(filePath)

    store.set('theme', 'dark')

    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8'))).toEqual({ ...MAO_STORE_DEFAULTS, theme: 'dark' })
  })

  it.each([
    ['{"githubToken": "ghp_SENTINEL_SECRET", ', 'unparseable'],
    ['null', 'not-an-object'],
    ['[1, 2]', 'not-an-object'],
    ['"ghp_SENTINEL_SECRET"', 'not-an-object'],
  ] as const)(
    'refuses to merge into %s when a lockless writer replaces the file after the write gate passed',
    (unreadable, failure) => {
      // The gate in `createGuardedStore.set()` reads the file under the write lock first, so only a writer
      // that takes no lock — a hand-edit, another tool — can make the merge's own read fail. Merging into
      // that read as `{}` would replace everything in the file with defaults, the token included, which
      // exists nowhere else. So the merge refuses too, in the gate's own words: restart-required, and
      // value-free, because a V8 parse error embeds the file's opening bytes.
      const { store, filePath } = storeHolding({ githubToken: 'ghp_original' })
      let reads = 0
      const realReadFileSync = fs.readFileSync
      vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        // Read 1 is the gate's; read 2 is the merge's. The replacement lands between them.
        if (String(file) === filePath && ++reads === 2) fs.writeFileSync(filePath, unreadable)
        return (realReadFileSync as (...args: unknown[]) => unknown)(file, ...rest)
      }) as typeof fs.readFileSync)

      let refused: unknown
      try {
        store.set('theme', 'dark')
      } catch (err) {
        refused = err
      }
      vi.restoreAllMocks()

      expect(reads).toBe(2)
      expect(operatorSafeStoreMessage(refused)).toBe(describeRefusedStoredWrite('theme', filePath, failure))
      expect(storeWriteRequiresRestart(refused)).toBe(true)
      expect((refused as Error).message).not.toContain('ghp_SENTINEL_SECRET')
      expect(fs.readFileSync(filePath, 'utf-8')).toBe(unreadable)
      // A failed write does not claim the value either.
      expect(store.get('theme')).toBe('system')
    },
  )

  it('refuses the same way when it booted on the unreadable file', () => {
    const { filePath } = storeHolding({})
    fs.writeFileSync(filePath, 'not json at all')
    const store = new FileStore(filePath)

    expect(() => store.set('githubToken', 'ghp_x')).toThrow(/Refusing to write "githubToken"/)
    expect(fs.readFileSync(filePath, 'utf-8')).toBe('not json at all')
  })

  it('writes only while it holds the file\'s write lock', () => {
    // A second process mid-write holds the lock; this write waits for it and then refuses rather than
    // landing beside it. Nothing is written.
    const { store, filePath } = storeHolding({ theme: 'light' })
    const waiting = new FileStore(filePath, { lock: { timeoutMs: 20 } })

    let refused: unknown
    createStoreWriteLock(filePath)(() => {
      try {
        waiting.set('theme', 'dark')
      } catch (err) {
        refused = err
      }
    })

    expect(refused).toBeInstanceOf(StoreLockError)
    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).theme).toBe('light')
    expect(store.get('theme')).toBe('light')
  })

  it("predicts the witness a fresh read reports after a real write", () => {
    // What lets the queue writer key each write on its own previous one without a read after every
    // write. Optional members left undefined are the case that matters: JSON drops them on both sides.
    const { store } = storeHolding({})
    const task: QueuedTask = { ...pendingTask, error: undefined, providerOverride: undefined }

    store.set('workflowTasks', [task])

    expect(store.inspect('workflowTasks').witness).toBe(storedValueWitness([task]))
  })
})

/**
 * A real `config.json` holding exactly these bytes, with no `FileStore` opened on it.
 *
 * Separate from `storeHolding` because these cases are bytes `JSON.stringify` cannot produce — a
 * truncated write, a hand-edit with a trailing comma, a file an editor left as a bare scalar.
 */
function rawConfigFile(contents: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-store-test-'))
  tmpDirs.push(dir)
  const filePath = path.join(dir, 'config.json')
  fs.writeFileSync(filePath, contents)
  return filePath
}

/** The path a fresh install starts from: a real directory with no `config.json` written yet. */
function missingConfigFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-store-test-'))
  tmpDirs.push(dir)
  return path.join(dir, 'config.json')
}

/** The error a write threw, which `expect(...).toThrow` does not hand back for inspection. */
function writeFailure(store: FileStore, key: 'theme' | 'githubRepos' = 'theme'): unknown {
  try {
    if (key === 'theme') store.set('theme', 'dark')
    else store.set('githubRepos', [widgets])
  } catch (error) {
    return error
  }
  return null
}

/**
 * Issue #67 — a `config.json` that exists and cannot be loaded must not be overwritten.
 *
 * Both backends persist the whole schema as one blob on every `set()`, so a write performed while the
 * load failed does not change one field: it replaces the file with the defaults the failed load left in
 * memory. `githubToken` is plaintext and exists nowhere else, so this was credential loss reachable from
 * any ordinary command. The fix refuses the WRITE rather than the BOOT — see the reads test below for the
 * half of that which matters.
 */
describe('FileStore write refusal on a config.json it cannot load', () => {
  const token = 'ghp_SENTINEL_MUST_SURVIVE'

  it('refuses the write for an unparseable file, and leaves it byte-for-byte intact', () => {
    captureWarnings()
    const bytes = `{\n  "githubToken": "${token}",\n}\n`
    const filePath = rawConfigFile(bytes)
    const store = new FileStore(filePath)

    expect(() => store.set('theme', 'dark')).toThrow(/Refusing to write "theme"/)
    expect(fs.readFileSync(filePath, 'utf-8')).toBe(bytes)
  })

  it('refuses for every valid-JSON-but-not-an-object shape, which had no signal at all', () => {
    // The hole nothing on main covered: `null`, an array, a number and a string all parse cleanly and
    // then spread to nothing — or, for a string, to numeric index keys — so the queue latch never fired,
    // `problems()` answered `[]`, and the next write destroyed the file. A loop over the shapes rather
    // than one case, because each reaches the check by a different branch of the same condition.
    for (const bytes of ['null', '[]', '"ghp_x"', '42']) {
      captureWarnings()
      const filePath = rawConfigFile(bytes)
      const store = new FileStore(filePath)

      expect(writeFailure(store), `contents: ${bytes}`).toBeInstanceOf(Error)
      expect(fs.readFileSync(filePath, 'utf-8'), `contents: ${bytes}`).toBe(bytes)
      expect(store.inspect('workflowTasks').readable, `contents: ${bytes}`).toBe(false)
    }
  })

  it('names the field, the file, the cause and the remedy', () => {
    captureWarnings()
    const filePath = rawConfigFile('{ "githubToken": ')
    const store = new FileStore(filePath)

    const message = String((writeFailure(store) as Error).message)

    expect(message).toContain('"theme"')
    expect(message).toContain(filePath)
    expect(message).toContain('not valid JSON')
    expect(message).toContain('Nothing has been written')
  })

  it('never reports the file contents, whatever the parse error quoted', () => {
    // V8 puts a prefix of the input into `SyntaxError.message` — `JSON.parse('ghp_SENTINEL_X')` reports
    // `Unexpected token 'g', "ghp_SENTINEL_X" is not valid JSON` — and a config.json clobbered down to a
    // bare token is exactly that input. So a report built from the underlying error publishes the
    // credential, through `cause`, through Node's uncaught-exception chain, or through any handler that
    // logs it.
    //
    // Two lengths on purpose. V8 embeds a value of 14 characters whole but truncates a longer one to its
    // first ten plus `"...`, so asserting only on a long sentinel passes while ten characters of the
    // token leak — which is exactly how the first version of this test failed to catch the mutation that
    // appended `String(error)` to the report. The short case pins the whole value; the `ghp_` assertion
    // pins the truncated prefix the long case still exposes.
    captureWarnings()
    const short = 'ghp_SENTINEL_X'
    const long = 'ghp_SENTINEL_MUST_SURVIVE_INTACT'

    for (const secret of [short, long]) {
      const store = new FileStore(rawConfigFile(secret))
      const message = String((writeFailure(store) as Error).message)

      expect(message, secret).not.toContain(secret)
      expect(message, secret).not.toContain('ghp_')
    }
  })

  it('gives the remedy that fits the failure, not one remedy for all of them', () => {
    // "Check the file and the permissions on it" is useless advice for a trailing comma, and it was the
    // only advice this module gave before the kind was carried through.
    captureWarnings()
    const unparseable = new FileStore(rawConfigFile('{ oops'))
    const notAnObject = new FileStore(rawConfigFile('[]'))

    expect(String((writeFailure(unparseable) as Error).message)).toContain('Repair the JSON')
    expect(String((writeFailure(notAnObject) as Error).message)).toContain('not a JSON object')
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses for a file it is not allowed to read, and says so as a permission problem',
    () => {
      // EACCES is not ENOENT: the file exists and holds settings this process cannot see, so answering it
      // with defaults a write then persists is the same destruction by a different cause. Skipped on
      // Windows (no mode bits) and as root (which ignores them).
      captureWarnings()
      const filePath = rawConfigFile(JSON.stringify({ githubToken: token }))
      const store = new FileStore(filePath)
      fs.chmodSync(filePath, 0o000)

      const message = String((writeFailure(store) as Error).message)

      expect(message).toContain('filesystem refused to open it')
      expect(message).toContain('permissions and owner')

      fs.chmodSync(filePath, 0o600)
      expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).githubToken).toBe(token)
    },
  )

  it('still writes for a missing file — the fresh-install path is not a failure', () => {
    // Every CLI command builds a FileStore, so treating ENOENT like the rest would make a clean install
    // unusable: the first `config set-token` would refuse and there would be no way in.
    const warn = captureWarnings()
    const filePath = missingConfigFile()
    const store = new FileStore(filePath)

    store.set('theme', 'dark')

    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).theme).toBe('dark')
    expect(warn).not.toHaveBeenCalled()
  })

  it('still writes for a readable file holding a wrong-shaped field — the #60 heal must not regress', () => {
    // The regression this fix could most easily cause. A field that is present but the wrong shape in a
    // file that LOADED is the other axis entirely: it coerces, reports, and the next list write heals it.
    // Refusing there would take `mao repos remove` — the documented way back — down with it.
    captureWarnings()
    const filePath = rawConfigFile(JSON.stringify({ githubToken: token, githubRepos: { 'acme/w': widgets } }))
    const store = new FileStore(filePath)

    store.set('githubRepos', [widgets])

    const written = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
    expect(written.githubRepos).toEqual([widgets])
    expect(written.githubToken).toBe(token)
  })

  it('leaves every read answering, so the operator can still find out why', () => {
    // The reason this refuses the write and not the boot. A throwing constructor would take `mao config
    // show`, `mao repos list` and the Sidebar's diagnostic poll down with the destructive write, leaving
    // the operator a dead process and no statement of what was wrong.
    captureWarnings()
    const store = new FileStore(rawConfigFile('{ "githubToken": '))

    expect(store.get('githubToken')).toBe('')
    expect(store.get('githubRepos')).toEqual([])
    expect(store.problems()).toHaveLength(1)
  })
})

describe('MaoStore.problems for a file that could not be loaded', () => {
  it('reports the file once, where it answered "nothing is wrong" before', () => {
    // Every per-field rule reads the already-defaulted snapshot, which is valid, so an unparseable file
    // produced `storeProblems: []` beside `githubToken: '[unset]'` for a file that still held the token —
    // pointing the operator at `mao config set-token`, the most destructive command available.
    captureWarnings()
    const filePath = rawConfigFile('{ "githubToken": "ghp_x", }')

    const problems = new FileStore(filePath).problems()

    expect(problems).toHaveLength(1)
    expect(problems[0]!.message).toContain('could not be read at all')
    expect(problems[0]!.message).toContain('every setting in the file is affected')
    expect(problems[0]!.source).toBe(filePath)
    expect(problems[0]!.message).not.toContain('ghp_x')
    // The flag the Sidebar branches on. Without it the late-corruption card falls back to wording that
    // promises "its next queue write will rewrite the file from that" — which the write gate refuses —
    // and offers a Save button `resaveStoredQueue` can only answer 'restart-required' for.
    expect(problems[0]!.wholeFile).toBe(true)
  })

  it('carries it on the gating field, so the queue card and the latch still find it', () => {
    // An unreadable file IS an unreadable queue, and `findStoredQueueProblem` is what both shells and the
    // boot latch agree through. It deliberately does not claim to be a `githubRepos` problem: that is what
    // puts the Sidebar's destructive "Reset stored list" button under a message not about repositories.
    captureWarnings()
    const problems = new FileStore(rawConfigFile('nope')).problems()

    expect(findStoredQueueProblem(problems)).toBeDefined()
    expect(problems.some((problem) => problem.field === 'githubRepos')).toBe(false)
  })

  it('still reports per field when the file itself loaded', () => {
    captureWarnings()
    const { store } = storeHolding({ githubRepos: 'nonsense', aiProviders: 7 })

    const problems = store.problems()
    const fields = problems.map((problem) => problem.field)

    expect(fields).toContain('githubRepos')
    expect(fields).toContain('aiProviders')
    // Not flagged: the file loaded, so these really are per-field faults, and the Sidebar's save-now
    // affordance is correct for them.
    expect(problems.every((problem) => problem.wholeFile === undefined)).toBe(true)
  })
})

describe('classifyStoreReadFailure', () => {
  it('reports nothing for ENOENT, because a missing file is a fresh install', () => {
    expect(classifyStoreReadFailure(Object.assign(new Error('x'), { code: 'ENOENT' }))).toBeNull()
  })

  it('separates a parse failure from everything the filesystem refuses', () => {
    expect(classifyStoreReadFailure(new SyntaxError('x'))).toBe('unparseable')
    expect(classifyStoreReadFailure(Object.assign(new Error('x'), { code: 'EACCES' }))).toBe('unreadable')
    expect(classifyStoreReadFailure(Object.assign(new Error('x'), { code: 'EISDIR' }))).toBe('unreadable')
    expect(classifyStoreReadFailure('not even an error')).toBe('unreadable')
  })
})

describe('UnreadableStoreError', () => {
  it('carries the classification and never the file contents', () => {
    const error = new UnreadableStoreError('/tmp/config.json', 'unparseable')

    expect(error.failure).toBe('unparseable')
    expect(error.source).toBe('/tmp/config.json')
    expect(error.message).toContain('/tmp/config.json')
  })

  it('never attaches the original error as `cause`', () => {
    // V8 embeds a prefix of the input in `SyntaxError.message`, Node prints the `[cause]` chain for an
    // uncaught throw, and any handler may log it — so attaching it would publish a plaintext token.
    expect(new UnreadableStoreError('/tmp/config.json', 'unparseable').cause).toBeUndefined()
  })

  it('does not brand its public constructor as an operator-safe backend report', () => {
    const error = new UnreadableStoreError('apiKey=ghp_forged_source', 'unparseable')

    expect(operatorSafeStoreMessage(error)).toBeUndefined()
    expect(operatorSafeStoreMessage(new Error('ghp_arbitrary_secret'))).toBeUndefined()
  })
})

/**
 * The one strict loader both backends share — `FileStore.getFresh` reads through it, and
 * `electron/store.ts` runs it before electron-store exists.
 */
describe('loadStoredFileStrict', () => {
  it('answers {} for a missing file, because a fresh install is not a failure', () => {
    expect(loadStoredFileStrict(missingConfigFile())).toEqual({})
  })

  it('returns the parsed object for a usable file', () => {
    expect(loadStoredFileStrict(rawConfigFile(JSON.stringify({ theme: 'dark' })))).toEqual({ theme: 'dark' })
  })

  it('classifies each way a present file can be unusable', () => {
    const cases: Array<[string, string]> = [
      ['{ "theme": ', 'unparseable'],
      ['null', 'not-an-object'],
      ['[]', 'not-an-object'],
      ['"ghp_x"', 'not-an-object'],
      ['42', 'not-an-object'],
    ]

    for (const [bytes, failure] of cases) {
      const filePath = rawConfigFile(bytes)
      let caught: unknown
      try {
        loadStoredFileStrict(filePath)
      } catch (error) {
        caught = error
      }

      expect(caught, bytes).toBeInstanceOf(UnreadableStoreError)
      expect((caught as UnreadableStoreError).failure, bytes).toBe(failure)
      expect((caught as UnreadableStoreError).source, bytes).toBe(filePath)
    }
  })

  it('reads without writing, so a command that only looks leaves the file alone', () => {
    const bytes = JSON.stringify({ theme: 'dark' })
    const filePath = rawConfigFile(bytes)

    loadStoredFileStrict(filePath)

    expect(fs.readFileSync(filePath, 'utf-8')).toBe(bytes)
  })
})

/**
 * The value-free read boundary — no backend's own error may reach a caller, because it may quote the file.
 *
 * conf re-reads and re-parses `config.json` on every `get`, so these are not hypothetical paths: a file
 * that turns bad mid-session makes ordinary reads throw, with V8's message, which carries the input's
 * first ten characters.
 */
describe('createGuardedStore read boundary', () => {
  const secret = 'ghp_SENTINEL_X'

  /** A backend whose read throws V8's own parse error, the way conf's does. */
  function throwingBackend(failAfter = 0): StoredValueBackend {
    let reads = 0
    return {
      get: <K extends keyof MaoStoreSchema>(): MaoStoreSchema[K] | undefined => {
        reads += 1
        if (reads > failAfter) JSON.parse(secret)
        return undefined
      },
      set: () => {},
      getFresh: <K extends keyof MaoStoreSchema>(): MaoStoreSchema[K] | undefined => undefined,
    }
  }

  it('converts a failed get() instead of letting the backend error escape', () => {
    // Measured against the real backend before this: `get()` reported
    // `Unexpected token 'g', "ghp_SENTINEL_X" is not valid JSON`. Converted rather than swallowed —
    // answering schema defaults for a file MAO could not read is the silence issue #67 was about.
    const store = createGuardedStore(throwingBackend(), '/tmp/config.json')

    let caught: unknown
    try {
      store.get('githubToken')
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(UnreadableStoreError)
    expect(String((caught as Error).message)).not.toContain(secret)
    expect(String((caught as Error).message)).not.toContain('ghp_')
    expect((caught as Error).cause).toBeUndefined()
    expect((caught as UnreadableStoreError).failure).toBe('unparseable')
  })

  it('keeps a read that fails mid-diagnostic inside the boundary', () => {
    // `describeStoredProblems` reads every guarded field, and for conf each one is a fresh parse. With the
    // probe and the rules in separate `try`s, a file that turned unparseable after the probe succeeded let
    // V8's error escape from the middle of a diagnostic whose whole job is to report safely.
    const store = createGuardedStore(throwingBackend(1), '/tmp/config.json')

    const problems = store.problems()

    expect(problems).toHaveLength(1)
    expect(problems[0]!.field).toBe('workflowTasks')
    expect(problems[0]!.message).toContain('could not be read at all')
    expect(problems[0]!.message).not.toContain(secret)
    expect(problems[0]!.message).not.toContain('ghp_')
  })

  it('still answers normally when the backend reads fine', () => {
    captureWarnings()
    const { backend } = fakeBackend({ theme: 'dark', githubRepos: 'nonsense' })
    const store = createGuardedStore(backend, '/tmp/config.json')

    expect(store.get('theme')).toBe('dark')
    expect(store.get('githubRepos')).toEqual([])
    expect(store.problems().map((problem) => problem.field)).toEqual(['githubRepos'])
  })
})

/**
 * The two intervals the pre-check cannot cover, because a file-reading backend reads again after it.
 *
 * Both were reproduced against real electron-store 10 / conf 14 before the fix: a replacement landing
 * between `loadStoredFileStrict()` and `new Store(...)` was coerced and written back with no exception,
 * and one landing at the setter's internal re-read threw V8's error, which quotes the file. Neither is
 * closed by narrowing the window — they are closed by giving the backend the same rule, so no read of
 * its own escapes it.
 */
describe('openGuardedStoreFile — the backend reads again after the pre-check', () => {
  const secret = 'ghp_SENTINEL_X'

  /**
   * conf as `electron/store.ts` configures it: the constructor merges `defaults` and writes them back,
   * and **every** read goes through `createStoredFileParser` — conf's `deserialize` option.
   */
  function strictConfLike(filePath: string, beforeConstruct?: () => void) {
    const parse = createStoredFileParser(filePath)
    const read = (): Record<string, unknown> => {
      let text: string
      try {
        text = fs.readFileSync(filePath, 'utf-8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
        throw error
      }
      return Object.assign({}, parse(text)) as unknown as Record<string, unknown>
    }
    return () => {
      beforeConstruct?.()
      const parsed = read()
      const merged = { ...structuredClone(MAO_STORE_DEFAULTS), ...parsed }
      if (JSON.stringify(parsed) !== JSON.stringify(merged)) {
        fs.writeFileSync(filePath, JSON.stringify(merged, null, 2))
      }
      return {
        get: <K extends keyof MaoStoreSchema>(key: K) => read()[key] as MaoStoreSchema[K] | undefined,
        set: <K extends keyof MaoStoreSchema>(key: K, value: MaoStoreSchema[K]) => {
          fs.writeFileSync(filePath, JSON.stringify({ ...read(), [key]: value }, null, 2))
        },
      } satisfies StoredValueBackend
    }
  }

  it('refuses a replacement that lands between the pre-check and the construction', () => {
    // The interval itself: `loadStoredFileStrict()` has already succeeded when `construct()` runs, and
    // conf reads the file again in there. Injected inside the callback, which is the only way to test it
    // deterministically — every earlier test changed the file after the store was already open.
    for (const bytes of ['"ghp_x"', '[1,2,3]', 'null', '42', '{ "theme": ']) {
      const filePath = rawConfigFile(JSON.stringify({ githubToken: secret, theme: 'dark' }))
      const construct = strictConfLike(filePath, () => fs.writeFileSync(filePath, bytes))

      expect(() => openGuardedStoreFile(filePath, construct), bytes).toThrow(UnreadableStoreError)
      expect(fs.readFileSync(filePath, 'utf-8'), bytes).toBe(bytes)
    }
  })

  it('names no file contents when the construction-time read fails on a bare token', () => {
    const filePath = rawConfigFile(JSON.stringify({ theme: 'dark' }))
    const construct = strictConfLike(filePath, () => fs.writeFileSync(filePath, secret))

    let caught: unknown
    try {
      openGuardedStoreFile(filePath, construct)
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(UnreadableStoreError)
    expect(String((caught as Error).message)).not.toContain(secret)
    expect(String((caught as Error).message)).not.toContain('ghp_')
    expect((caught as Error).cause).toBeUndefined()
  })

  it('leaves a construction-time write failure as itself, not as a read failure', () => {
    // conf's constructor is a *writer* — merging its defaults back is the behaviour this whole function is
    // built around — so a construction failure is as likely to be a failed write (a read-only `userData`,
    // ENOSPC, EROFS) as a failed read. Converting those would tell the operator the file "could not be
    // read" and send them to check its permissions while the file reads perfectly, and the CLI reading the
    // very same file would report it healthy. Reproduced against real conf with a chmod 555 directory.
    const filePath = rawConfigFile(JSON.stringify({ githubToken: 'ghp_keep', theme: 'dark' }))

    let caught: unknown
    try {
      openGuardedStoreFile(filePath, () => {
        throw Object.assign(new Error('EROFS: read-only file system, open'), { code: 'EROFS' })
      })
    } catch (error) {
      caught = error
    }

    expect(caught).not.toBeInstanceOf(UnreadableStoreError)
    expect(String((caught as Error).message)).toContain('EROFS')
    // The file really was readable throughout — which is what makes "could not be read" a false report.
    expect(loadStoredFileStrict(filePath)).toEqual({ githubToken: 'ghp_keep', theme: 'dark' })
  })

  it('opens normally when nothing replaces the file', () => {
    captureWarnings()
    const filePath = rawConfigFile(JSON.stringify({ githubToken: secret, theme: 'dark' }))

    const store = openGuardedStoreFile(filePath, strictConfLike(filePath))

    expect(store.get('githubToken')).toBe(secret)
    expect(store.get('theme')).toBe('dark')
    expect(store.problems()).toEqual([])
  })

  it("writes only while it holds the file's write lock, as a CLI FileStore on the same path does", () => {
    // Issue #73: the desktop app and a `mao` CLI pointed at one config.json must serialize against each
    // other, so the composition `electron/store.ts` goes through takes the same lock `FileStore` does —
    // without it a CLI write could land between this backend's compare and its write.
    captureWarnings()
    const filePath = rawConfigFile(JSON.stringify({ theme: 'light' }))
    const store = openGuardedStoreFile(filePath, strictConfLike(filePath), undefined, { timeoutMs: 20 })
    const observed = store.inspect('theme')

    const refused: unknown[] = []
    createStoreWriteLock(filePath)(() => {
      for (const write of [
        () => store.set('theme', 'dark'),
        () => store.setIfUnchanged('theme', observed.witness, 'dark'),
      ]) {
        try {
          write()
        } catch (err) {
          refused.push(err)
        }
      }
    })

    expect(refused).toHaveLength(2)
    expect(refused.every((err) => err instanceof StoreLockError)).toBe(true)
    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).theme).toBe('light')
    // And once the other writer is done, the same write lands.
    store.set('theme', 'dark')
    expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).theme).toBe('dark')
  })

  it('converts a parse failure raised by the backend while writing', () => {
    // conf's setter re-reads to merge, so a replacement landing after the write gate's own fresh read
    // surfaces from inside `backing.set` — and before this it surfaced as V8's error, which quotes the
    // file. Measured at the previous head: `set('theme','dark')` threw
    // `Unexpected token 'g', "ghp_SENTINEL_X" is not valid JSON`.
    const filePath = rawConfigFile(JSON.stringify({ theme: 'dark' }))
    const store = openGuardedStoreFile(filePath, () => ({
      get: <K extends keyof MaoStoreSchema>(): MaoStoreSchema[K] | undefined => undefined,
      set: () => {
        JSON.parse(secret)
      },
    }))

    let caught: unknown
    try {
      store.set('theme', 'dark')
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(UnreadableStoreError)
    expect(String((caught as Error).message)).not.toContain(secret)
    expect(String((caught as Error).message)).not.toContain('ghp_')
    expect((caught as Error).cause).toBeUndefined()
  })

  it('leaves a genuine write failure as it is, rather than reporting it as a read failure', () => {
    // The conversion is deliberately narrow. An errno failure names the path, which is not secret, and
    // relabelling a failed write as "could not be read" would send an operator after the wrong thing.
    const filePath = rawConfigFile(JSON.stringify({ theme: 'dark' }))
    const store = openGuardedStoreFile(filePath, () => ({
      get: <K extends keyof MaoStoreSchema>(): MaoStoreSchema[K] | undefined => undefined,
      set: () => {
        throw Object.assign(new Error('EACCES: permission denied, open'), { code: 'EACCES' })
      },
    }))

    let caught: unknown
    try {
      store.set('theme', 'dark')
    } catch (error) {
      caught = error
    }

    expect(caught).not.toBeInstanceOf(UnreadableStoreError)
    expect(String((caught as Error).message)).toContain('EACCES')
  })
})

describe('parseStoredSettings', () => {
  it('returns the object for usable text', () => {
    expect(parseStoredSettings('{"theme":"dark"}', '/tmp/config.json')).toEqual({ theme: 'dark' })
  })

  it('refuses unparseable text and every non-object root', () => {
    const cases: Array<[string, string]> = [
      ['{ "theme": ', 'unparseable'],
      ['null', 'not-an-object'],
      ['[]', 'not-an-object'],
      ['"ghp_x"', 'not-an-object'],
      ['42', 'not-an-object'],
    ]

    for (const [text, failure] of cases) {
      let caught: unknown
      try {
        parseStoredSettings(text, '/tmp/config.json')
      } catch (error) {
        caught = error
      }

      expect(caught, text).toBeInstanceOf(UnreadableStoreError)
      expect((caught as UnreadableStoreError).failure, text).toBe(failure)
    }
  })

  it('is what createStoredFileParser hands a backend, with the source bound', () => {
    const parse = createStoredFileParser('/tmp/mine.json')

    expect(parse('{"theme":"dark"}')).toEqual({ theme: 'dark' })
    expect(() => parse('[]')).toThrow(UnreadableStoreError)
    try {
      parse('[]')
    } catch (error) {
      expect((error as UnreadableStoreError).source).toBe('/tmp/mine.json')
    }
  })
})

/**
 * The GUI language preference: a scalar checked like `design`, so the same four guarantees — a missing key
 * reads as the default, an unusable one reads as the default *and is reported until healed*, an invalid
 * write is refused before it touches disk, and an unreadable file refuses even a valid one.
 */
describe('FileStore and createGuardedStore UI language setting', () => {
  it('defaults to system when config.json has no language field', () => {
    const warn = captureWarnings()
    const { store } = storeHolding({ githubToken: 'ghp_x', design: 'crimson' })

    expect(store.get('language')).toBe('system')
    expect(store.inspect('language')).toMatchObject({ value: 'system', problem: undefined, readable: true })
    expect(store.problems()).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })

  it('reads every stored preference a picker can show as it is', () => {
    for (const language of ['system', 'en', 'ko'] as const) {
      const { store } = storeHolding({ language })
      expect(store.get('language')).toBe(language)
      expect(store.problems()).toEqual([])
    }
  })

  it('follows system for anything else, and reports it without quoting it until a write heals it', () => {
    const invalids = ['fr', 'EN', 'ko-KR', 'ghp_SECRET_LANGUAGE', '', 42, true, null, {}, ['ko']]
    for (const invalid of invalids) {
      const warn = captureWarnings()
      const { store, filePath } = storeHolding({ language: invalid })

      expect(store.get('language'), String(invalid)).toBe('system')
      expect(warn).toHaveBeenCalledTimes(1)
      const warned = warn.mock.calls[0]![0] as string
      expect(warned, String(invalid)).toContain('"language"')
      expect(warned, String(invalid)).toContain(filePath)
      expect(warned, String(invalid)).not.toContain('ghp_SECRET')
      if (typeof invalid === 'string' && invalid.length > 2) expect(warned, invalid).not.toContain(invalid)

      const problems = store.problems()
      expect(problems, String(invalid)).toHaveLength(1)
      expect(problems[0], String(invalid)).toMatchObject({
        field: 'language',
        defect: 'value',
        nothingUsable: true,
        source: filePath,
      })
      expect(store.inspect('language'), String(invalid)).toMatchObject({
        value: 'system',
        defect: 'value',
        readable: true,
        problem: problems[0]!.message,
      })

      // What `mao config set-language` prints after healing it.
      expect(describeHealedStoredValue(problems[0]!)).toBe(
        `Replaced the unusable "language" value in ${filePath}.`,
      )
      store.set('language', 'ko')
      expect(store.problems(), String(invalid)).toEqual([])
      expect(store.get('language'), String(invalid)).toBe('ko')
      warn.mockRestore()
    }

    expect(describeUnusableLanguage('ghp_SECRET_LANGUAGE', '/tmp/config.json')).not.toContain('ghp_SECRET')
    expect(describeUnusableLanguage('ko', '/tmp/config.json')).toBeNull()
  })

  it('refuses an invalid language write via set and setIfUnchanged before touching disk', () => {
    const { store, filePath } = storeHolding({ language: 'ko', githubToken: 'ghp_keep' })
    const beforeBytes = fs.readFileSync(filePath, 'utf-8')
    const observed = store.inspect('language')

    expect(store.validateWrite('language', 'fr' as never)).toContain(
      'expected one of system, en, ko, received a string. Nothing was written.',
    )
    expect(() => store.set('language', 'fr' as never)).toThrow(
      /Refusing to write "language".*expected one of system, en, ko, received a string\. Nothing was written/,
    )
    expect(store.setIfUnchanged('language', observed.witness, null as never)).toBe('invalid')

    expect(fs.readFileSync(filePath, 'utf-8')).toBe(beforeBytes)
    expect(store.get('language')).toBe('ko')
  })

  it('refuses to write a language to an unreadable config.json so credentials survive (issue #67)', () => {
    captureWarnings()
    const corrupt = '{\n  "githubToken": "ghp_SENTINEL",\n}\n'
    const filePath = rawConfigFile(corrupt)
    const store = new FileStore(filePath)

    let refused: unknown
    try {
      store.set('language', 'ko')
    } catch (error) {
      refused = error
    }

    expect(operatorSafeStoreMessage(refused)).toBe(
      describeRefusedStoredWrite('language', filePath, 'unparseable'),
    )
    expect(String((refused as Error).message)).not.toContain('ghp_SENTINEL')
    expect(fs.readFileSync(filePath, 'utf-8')).toBe(corrupt)
  })

  it('reads an absent key from an electron-store-style backend as system, and reports an invalid one', () => {
    const { backend: emptyBackend } = fakeBackend()
    const cleanWarnings: string[] = []
    const cleanStore = createGuardedStore(emptyBackend, '/data/config.json', (message) =>
      cleanWarnings.push(message),
    )
    expect(cleanStore.get('language')).toBe('system')
    expect(cleanStore.problems()).toEqual([])
    expect(cleanWarnings).toEqual([])

    const { backend } = fakeBackend({ language: 'klingon' })
    const warnings: string[] = []
    const store = createGuardedStore(backend, '/data/config.json', (message) => warnings.push(message))
    expect(store.get('language')).toBe('system')
    expect(store.problems()).toEqual([
      expect.objectContaining({
        field: 'language',
        defect: 'value',
        nothingUsable: true,
        source: '/data/config.json',
      }),
    ])
    expect(warnings).toHaveLength(1)
  })
})

describe('FileStore and createGuardedStore design preset setting', () => {
  it('defaults to classic when config.json has no design field', () => {
    const warn = captureWarnings()
    const { store } = storeHolding({ githubToken: 'ghp_x', theme: 'dark' })

    expect(store.get('design')).toBe('classic')
    expect(store.inspect('design')).toMatchObject({
      value: 'classic',
      problem: undefined,
      readable: true,
    })
    expect(store.problems()).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })

  it('falls back to classic on unknown or non-string design values AND reports the unusable value in storeProblems and warnings', () => {
    for (const invalid of [
      'unknown-design',
      'minimal',
      'editorial',
      'ghp_SECRET_DESIGN',
      '',
      42,
      true,
      false,
      null,
      {},
      ['crimson'],
      { secret: 'ghp_SECRET_KEY' },
      ['ghp_SECRET_ITEM'],
    ]) {
      const warn = captureWarnings()
      const { store, filePath } = storeHolding({ design: invalid })

      expect(store.get('design'), String(invalid)).toBe('classic')
      expect(warn).toHaveBeenCalledTimes(1)
      const warnedMessage = warn.mock.calls[0]![0] as string
      expect(warnedMessage, String(invalid)).toContain('"design"')
      expect(warnedMessage, String(invalid)).toContain(filePath)
      expect(warnedMessage, String(invalid)).toContain('classic')
      if (typeof invalid === 'string' && invalid.length > 0) {
        expect(warnedMessage, invalid).not.toContain(invalid)
      }
      expect(warnedMessage, String(invalid)).not.toContain('ghp_SECRET')

      const problems = store.problems()
      expect(problems, String(invalid)).toHaveLength(1)
      expect(problems[0], String(invalid)).toMatchObject({
        field: 'design',
        defect: 'value',
        nothingUsable: true,
        source: filePath,
      })

      const observed = store.inspect('design')
      expect(observed, String(invalid)).toMatchObject({
        value: 'classic',
        defect: 'value',
        readable: true,
        problem: problems[0]!.message,
      })
      // Once-per-field warning deduplication holds across get() + inspect().
      expect(warn).toHaveBeenCalledTimes(1)

      store.set('design', 'crimson')
      expect(store.problems(), String(invalid)).toEqual([])
      expect(store.get('design'), String(invalid)).toBe('crimson')
      expect(store.inspect('design'), String(invalid)).toMatchObject({
        value: 'crimson',
        defect: undefined,
        problem: undefined,
        readable: true,
      })

      warn.mockRestore()
    }

    expect(describeUnusableDesign('ghp_SECRET_DESIGN', '/tmp/config.json')).not.toContain('ghp_SECRET_DESIGN')
    expect(describeUnusableDesign('classic', '/tmp/config.json')).toBeNull()
  })

  it('persists each valid design preset and preserves all other settings across processes (issue #73)', () => {
    const { store: a, filePath } = storeHolding({
      githubToken: 'ghp_keep',
      theme: 'dark',
      githubRepos: [widgets],
      aiProviders: [claude],
      workflowTasks: [pendingTask],
    })
    const b = new FileStore(filePath)

    for (const preset of ['crimson', 'console', 'classic'] as const) {
      b.set('design', preset)
      expect(b.get('design')).toBe(preset)
      expect(new FileStore(filePath).get('design')).toBe(preset)
    }

    b.set('githubToken', 'ghp_updated_by_b')
    a.set('design', 'crimson')

    const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
    expect(onDisk.design).toBe('crimson')
    expect(onDisk.githubToken).toBe('ghp_updated_by_b')
    expect(onDisk.theme).toBe('dark')
    expect(onDisk.githubRepos).toEqual([widgets])
    expect(onDisk.aiProviders).toEqual([claude])
    expect(onDisk.workflowTasks).toEqual([pendingTask])
  })

  it('refuses invalid design writes via set and setIfUnchanged before touching disk', () => {
    const { store, filePath } = storeHolding({ design: 'crimson', githubToken: 'ghp_keep' })
    const beforeBytes = fs.readFileSync(filePath, 'utf-8')
    const observed = store.inspect('design')

    expect(store.validateWrite('design', 'minimal' as never)).toContain(
      'expected one of classic, crimson, console, received a string. Nothing was written.',
    )
    expect(() => store.set('design', 'invalid' as never)).toThrow(
      /Refusing to write "design".*expected one of classic, crimson, console, received a string\. Nothing was written\./,
    )
    expect(store.setIfUnchanged('design', observed.witness, 'invalid' as never)).toBe('invalid')

    expect(fs.readFileSync(filePath, 'utf-8')).toBe(beforeBytes)
    expect(store.get('design')).toBe('crimson')
  })

  it('refuses to write design to an unreadable or corrupt config.json so credentials survive (issue #67)', () => {
    captureWarnings()
    const corrupt = '{\n  "githubToken": "ghp_SENTINEL",\n}\n'
    const filePath = rawConfigFile(corrupt)
    const store = new FileStore(filePath)

    let refused: unknown
    try {
      store.set('design', 'crimson')
    } catch (error) {
      refused = error
    }

    expect(operatorSafeStoreMessage(refused)).toBe(
      describeRefusedStoredWrite('design', filePath, 'unparseable'),
    )
    expect(storeWriteRequiresRestart(refused)).toBe(true)
    expect(String((refused as Error).message)).not.toContain('ghp_SENTINEL')
    expect(fs.readFileSync(filePath, 'utf-8')).toBe(corrupt)
  })

  it('defaults absent design key from electron-store-style backend to classic while reporting invalid raw values', () => {
    const { backend: emptyBackend } = fakeBackend()
    expect(emptyBackend.get('design')).toBeUndefined()
    const cleanWarnings: string[] = []
    const cleanStore = createGuardedStore(emptyBackend, '/data/config.json', (message) =>
      cleanWarnings.push(message),
    )

    expect(cleanStore.get('design')).toBe('classic')
    expect(cleanStore.inspect('design')).toMatchObject({
      value: 'classic',
      defect: undefined,
      problem: undefined,
      readable: true,
    })
    expect(cleanStore.problems()).toEqual([])
    expect(cleanWarnings).toEqual([])

    for (const invalid of [null, true, 'invalid'] as const) {
      const { backend } = fakeBackend({ design: invalid })
      const warnings: string[] = []
      const store = createGuardedStore(backend, '/data/config.json', (message) => warnings.push(message))

      expect(store.get('design'), String(invalid)).toBe('classic')
      const problems = store.problems()
      expect(problems, String(invalid)).toHaveLength(1)
      expect(problems[0], String(invalid)).toMatchObject({
        field: 'design',
        defect: 'value',
        nothingUsable: true,
        source: '/data/config.json',
      })
      expect(store.inspect('design'), String(invalid)).toMatchObject({
        value: 'classic',
        defect: 'value',
        readable: true,
        problem: problems[0]!.message,
      })
      expect(warnings).toHaveLength(1)
    }
  })
})
