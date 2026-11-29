import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import App from './App'
import { primeDocumentAppearance } from './appearance-cache'
import { createElectronApiStub } from './test/electron-api-stub'
import { LANGUAGE_NAMES, MESSAGES, type Messages } from './i18n'
import type { GithubTask } from '../core/github-service'
import type { RepoRef } from '../core/workflow-engine'
import type { DesignId, StoredValueProblem, ThemePreference } from '../core/store'
import { storedValueProblem } from './test/store-problem'
import type { QueueRecoveryOutcome } from '../core/workflow-engine'

const ONE: RepoRef = { owner: 'acme', repo: 'one' }
const TWO: RepoRef = { owner: 'acme', repo: 'two' }
const THREE: RepoRef = { owner: 'acme', repo: 'three' }
/**
 * The same repository as TWO — GitHub resolves owner/repo case-insensitively, and so does
 * `sameRepoRef`. A store written before repository identity was case-insensitive can hold both rows,
 * with different settings, which is the state the removal test below is about.
 */
const TWO_SHOUTED: RepoRef = { owner: 'ACME', repo: 'TWO', autoTrigger: false }
/**
 * A *different* repository that happens to share TWO's name. The negative control for the removal
 * test: identity is the `owner/repo` pair, and without a row like this one an implementation that
 * compared repo names alone would pass every assertion in this file.
 */
const OTHER_TWO: RepoRef = { owner: 'other', repo: 'two' }

/**
 * What the main process answers `app:storeProblems` with when `config.json` holds a `githubRepos` the
 * schema cannot use. Spelled out rather than built from core's own describer: `core/store.ts` is a
 * Node module the renderer may not import, and the renderer's job here is to render what it is handed,
 * whatever the wording turns out to be.
 */
const UNUSABLE_REPO_LIST = storedValueProblem(
  'githubRepos',
  'value',
  '[store] "githubRepos" in /data/config.json is an object, not a JSON array of { owner, repo } ' +
    'entries — ignoring it, so no repositories are tracked until it is replaced.',
)

/**
 * The same field, reported because some of its *entries* cannot name a repository while others can
 * (issue #72).
 *
 * `nothingUsable: false` is the whole fixture: core answers it so a renderer never has to decide whether
 * replacing a value loses anything, and here it is what must stop the reset from emptying a list whose
 * readable rows the operator can already see.
 */
const PARTLY_USABLE_REPO_LIST = storedValueProblem(
  'githubRepos',
  'some-entries',
  '[store] "githubRepos" in /data/config.json is a JSON array in which 1 entry of 2 does not name ' +
    'a repository ({ owner, repo }, both non-empty): null.',
)

/**
 * The same defect at a different count — two unusable entries of three rather than one of two.
 *
 * A *partial* hand-repair lands here: `some-entries` on both sides, so nothing coarser than the report
 * text distinguishes them. Core puts the counts in the message for the operator's sake, and that is
 * what makes the transition observable at all; this pair is the fixture that holds the renderer to it.
 */
const MOSTLY_UNUSABLE_REPO_LIST = storedValueProblem(
  'githubRepos',
  'some-entries',
  '[store] "githubRepos" in /data/config.json is a JSON array in which 2 entries of 3 do not name ' +
    'a repository ({ owner, repo }, both non-empty): null.',
)

/**
 * A report about a field this sidebar's reset does not touch. The reset deletes `githubRepos` and
 * nothing else, and `describeStoredProblems` is written to grow to the other array-typed fields
 * (issue #68) — so the card has to tell the difference before it offers a destructive button.
 */
const UNUSABLE_PROVIDERS = storedValueProblem(
  'aiProviders',
  'value',
  '[store] "aiProviders" in /data/config.json is an object, not a JSON array of providers.',
)

/**
 * What the main process answers for a `config.json` whose `workflowTasks` the schema cannot use.
 *
 * Spelled out rather than imported from core for the same reason as the fixtures above, and it carries
 * the halt wording because that is what the engine's latch holds verbatim — the operator reads the same
 * paragraph here, in `mao run`'s refusal, and in every refused queue action.
 */
/**
 * The same problem, used for the *late* case — a clean start followed by corruption.
 *
 * The stub derives the latch from whether a `workflowTasks` problem was seeded at construction, so a
 * late-case test cannot use `UNUSABLE_QUEUE` directly: it would arrive latched. This one is injected
 * after mount through `storeProblems`, which is exactly how the 30s poll surfaces it in production.
 */
const UNUSABLE_QUEUE_LATE = storedValueProblem(
  'workflowTasks',
  'value',
  '[store] "workflowTasks" in /data/config.json is an object, not a JSON array.',
)

const UNUSABLE_QUEUE = storedValueProblem(
  'workflowTasks',
  'value',
  '[store] "workflowTasks" in /data/config.json is an object, not a JSON array of queued workflow ' +
    'tasks — ignoring it, so the queue is empty and MAO will not start unattended work.',
)

/**
 * Mounts the real App against a fake bridge, inside StrictMode because that is what `src/main.tsx`
 * does. The doubled mount/unmount is a development-and-test check — the packaged build runs effects
 * once — but it is the check AGENTS.md requires polling effects to survive, so running tests under it
 * is what turns that rule into something observed rather than asserted. The price is that every
 * mount-path IPC call is made twice: assert on what the operator sees or on `toHaveBeenCalledWith`,
 * never on a bare `toHaveBeenCalledTimes`.
 *
 * Waits for the first project to be on screen before handing control back: App reads the repo list in
 * an effect, so everything a test wants to click is one resolved promise away from the initial render.
 */
async function renderApp(repos: RepoRef[], problems: StoredValueProblem[] = []) {
  const user = userEvent.setup()
  const stub = createElectronApiStub(repos, problems)
  render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
  if (repos.length > 0) await projectHeading(repos[0])
  return { stub, user }
}

/** The `<h2>` naming the open project — distinct from the sidebar button carrying the same text. */
function projectHeading(repo: RepoRef) {
  return screen.findByRole('heading', { name: `${repo.owner}/${repo.repo}` })
}

/** The sidebar row for a project. */
function sidebarProject(repo: RepoRef) {
  return screen.getByRole('button', { name: `${repo.owner}/${repo.repo}` })
}

/** The sidebar entry that swaps the main pane for the global settings form. */
function globalSettingsNav() {
  return screen.getByRole('button', { name: 'Global settings' })
}

/**
 * The GitHub token field inside the global settings pane. `GlobalSettings` renders it on its first
 * synchronous render — only the provider cards below it wait on a read — so a plain query is enough
 * once the pane is open.
 */
function tokenField() {
  return screen.getByPlaceholderText('ghp_...')
}

/** Fills the sidebar's Add form and submits it. Resolves as soon as the click is dispatched. */
async function submitAdd(user: ReturnType<typeof userEvent.setup>, repo: RepoRef) {
  await user.click(screen.getByRole('button', { name: '+ Add' }))
  await user.type(screen.getByPlaceholderText('owner'), repo.owner)
  await user.type(screen.getByPlaceholderText('repo'), repo.repo)
  await user.click(screen.getByRole('button', { name: 'Add' }))
}

/**
 * Waits for `addRepo` to have fully resolved. Sidebar clears and closes the Add form only after the
 * promise settles, so the disappearing `owner` input is the signal that every continuation which could
 * still navigate has run — a `waitFor` on the assertion itself would pass before it did.
 */
function addSettled() {
  return waitFor(() => expect(screen.queryByPlaceholderText('owner')).toBeNull())
}

/** Opens a project's Settings tab, which is the only route to Remove. */
async function openSettings(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Settings' }))
}

describe('App unusable stored settings', () => {
  it('tells the operator what was discarded instead of showing an empty project list', async () => {
    // The gap this closes: a `githubRepos` the schema cannot use reaches the renderer as `[]`, so the
    // sidebar said "No projects yet — add a repository to get started" — indistinguishable from having
    // none, while the only report went to a main-process console a packaged-app operator never sees.
    await renderApp([], [UNUSABLE_REPO_LIST])

    expect(await screen.findByText(/is an object, not a JSON array/)).toBeInTheDocument()
    expect(screen.getByText(/could not be read/)).toBeInTheDocument()
    expect(screen.queryByText(/No projects yet/)).toBeNull()
  })

  it('offers a recovery the operator can actually reach, and it needs no token', async () => {
    // With no usable list there is no sidebar row, so no project is selected and the Settings tab's
    // Remove button never renders — the recovery the store's own report used to name was unreachable.
    // Writing an empty list registers nothing, so unlike Add it is never refused by the preflight.
    const { stub, user } = await renderApp([], [UNUSABLE_REPO_LIST])
    await screen.findByText(/is an object, not a JSON array/)

    await user.click(screen.getByRole('button', { name: 'Reset stored list' }))
    await user.click(screen.getByRole('button', { name: 'Confirm reset' }))

    await waitFor(() => expect(screen.queryByText(/is an object, not a JSON array/)).toBeNull())
    expect(stub.setRepos).toHaveBeenCalledWith([], [])
    expect(stub.storedRepos()).toEqual([])
    expect(screen.getByText(/No projects yet/)).toBeInTheDocument()
  })

  it('keeps the report up when the recovery write itself fails', async () => {
    // A refused write leaves the unusable value on disk, so clearing the notice optimistically would
    // tell the operator the problem was fixed when nothing had changed.
    const { stub, user } = await renderApp([], [UNUSABLE_REPO_LIST])
    await screen.findByText(/is an object, not a JSON array/)
    stub.setRepos.mockRejectedValueOnce(new Error("Error invoking remote method 'github:setRepos': Error: disk is full"))

    await user.click(screen.getByRole('button', { name: 'Reset stored list' }))
    await user.click(screen.getByRole('button', { name: 'Confirm reset' }))

    expect(await screen.findByText('disk is full')).toBeInTheDocument()
    expect(screen.getByText(/is an object, not a JSON array/)).toBeInTheDocument()
  })

  it('re-reads the report after a write that failed, rather than just leaving it alone', async () => {
    // Asserted through Add, not the reset: the reset re-reads on its own before it writes, so a delta
    // measured there would be its pre-check rather than `persistRepos`' `finally`. A report that
    // survives only because nothing cleared it goes stale the first time a failure and a heal happen in
    // either order. The 30s poll cannot have fired inside a test this short, so the delta is
    // attributable to the write.
    const { stub, user } = await renderApp([], [UNUSABLE_REPO_LIST])
    await screen.findByText(/is an object, not a JSON array/)
    stub.setRepos.mockRejectedValueOnce(new Error('acme/one cannot host the MAO workflow'))
    const readsBefore = stub.storeProblems.mock.calls.length

    await submitAdd(user, ONE)

    expect(await screen.findByText('acme/one cannot host the MAO workflow')).toBeInTheDocument()
    await waitFor(() => expect(stub.storeProblems.mock.calls.length).toBeGreaterThan(readsBefore))
  })

  it('refuses to reset a store something else has already healed', async () => {
    // The store is not this window's alone: the report tells the operator to go to `config.json`, and
    // `mao repos add` in a terminal heals it — while this card, read at mount and after writes, keeps
    // offering a button that writes an empty list. Blind, that deletes the healthy list they just built.
    const { stub, user } = await renderApp([], [UNUSABLE_REPO_LIST])
    await screen.findByText(/is an object, not a JSON array/)
    stub.storeProblems.mockResolvedValue([])
    stub.applyRepos([ONE])

    await user.click(screen.getByRole('button', { name: 'Reset stored list' }))
    await user.click(screen.getByRole('button', { name: 'Confirm reset' }))

    await waitFor(() => expect(screen.queryByText(/is an object, not a JSON array/)).toBeNull())
    expect(stub.setRepos).not.toHaveBeenCalled()
    expect(await screen.findByRole('button', { name: 'acme/one' })).toBeInTheDocument()
  })

  it('refuses to reset a list that has become partly usable, and adopts it instead', async () => {
    // The sibling of the test above, for the state issue #72 made reachable. A hand-edit — or a `mao
    // repos add` in a terminal — can rescue *some* entries after this card rendered, and the card goes
    // on offering a button that writes an empty list. Blind, that deletes exactly what was rescued, and
    // it is the one recovery an operator with no working token has left.
    const { stub, user } = await renderApp([], [UNUSABLE_REPO_LIST])
    await screen.findByText(/is an object, not a JSON array/)
    stub.applyRepos([ONE])
    stub.storeProblems.mockResolvedValue([PARTLY_USABLE_REPO_LIST])

    await user.click(screen.getByRole('button', { name: 'Reset stored list' }))
    await user.click(screen.getByRole('button', { name: 'Confirm reset' }))

    // The signal that the pre-write re-read's continuation actually ran, rather than a bare wait on the
    // assertion itself: the fresh report replaced the stale one, and a partly usable list offers no
    // reset at all, so the control the operator just confirmed is gone.
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Confirm reset' })).toBeNull())
    expect(stub.setRepos).not.toHaveBeenCalled()
    expect(stub.storedRepos()).toEqual([ONE])
    // And the rescued row is on screen rather than the sidebar going quiet: the abort adopts the list it
    // just refused to delete.
    expect(await screen.findByRole('button', { name: 'acme/one' })).toBeInTheDocument()
    expect(screen.getByText(/1 entry of 2 does not name a repository/)).toBeInTheDocument()
    // And it says so: a confirmed destructive click that quietly wrote nothing is indistinguishable
    // from one that worked, and this is the case where the operator most needs to know which it was.
    expect(screen.getByText(/would have deleted them/)).toBeInTheDocument()
  })

  it('drops rows that the store no longer holds, so the card and the list agree', async () => {
    // The other direction of the same watch. Rows read before the corruption are not inert: the board's
    // Refresh drives `github:refreshRepo`, which falls back to `{owner, repo}` when the stored list no
    // longer matches and then preflights and polls it for real. Leaving them on screen under a card
    // saying no repositories are tracked also arms the reset above a list the operator can still see.
    vi.useFakeTimers()
    try {
      const stub = createElectronApiStub([ONE])
      render(
        <StrictMode>
          <App />
        </StrictMode>,
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(screen.getByRole('button', { name: 'acme/one' })).toBeInTheDocument()

      stub.applyRepos([])
      stub.storeProblems.mockResolvedValue([UNUSABLE_REPO_LIST])
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })

      expect(screen.getByText(/is an object, not a JSON array/)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'acme/one' })).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('takes the repaired list when a partly usable one reads normally again', async () => {
    // Review finding on this PR. `some-entries` and healthy are both `nothingUsable: false`, so a watch
    // keyed on that flag saw no transition: the warning vanished and the rescued repository never
    // arrived. The report is what sent the operator to `config.json` in the first place, so the repair
    // it asks for has to be the one case that cannot be missed.
    vi.useFakeTimers()
    try {
      const stub = createElectronApiStub([ONE], [PARTLY_USABLE_REPO_LIST])
      render(
        <StrictMode>
          <App />
        </StrictMode>,
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(screen.getByText(/1 entry of 2 does not name a repository/)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'acme/two' })).toBeNull()

      stub.applyRepos([ONE, TWO])
      stub.storeProblems.mockResolvedValue([])
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })

      expect(screen.getByRole('button', { name: 'acme/two' })).toBeInTheDocument()
      expect(screen.queryByText(/does not name a repository/)).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('takes a partial repair that leaves the list still unusable', async () => {
    // Raised by the follow-up review, which verified this by hand: repairing *one* of two unusable
    // entries leaves the defect at `'some-entries'`, so a watch keyed on the defect kind — the coarser
    // key this fix was first sketched with — sees no transition and never re-reads. The report's counts
    // are what change, which is why the key is the report text; and the consequence of missing it is
    // the same one that made the original finding more than cosmetic, so the settings save is asserted
    // here too.
    vi.useFakeTimers()
    try {
      const stub = createElectronApiStub([ONE], [MOSTLY_UNUSABLE_REPO_LIST])
      render(
        <StrictMode>
          <App />
        </StrictMode>,
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(screen.queryByRole('button', { name: 'acme/two' })).toBeNull()

      stub.applyRepos([ONE, TWO])
      stub.storeProblems.mockResolvedValue([PARTLY_USABLE_REPO_LIST])
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })

      expect(screen.getByRole('button', { name: 'acme/two' })).toBeInTheDocument()
      // Still reported, and the whole-list reset still withheld: one entry is still unusable.
      expect(screen.getByText(/1 entry of 2 does not name a repository/)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Reset stored list' })).toBeNull()

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
      })
      await act(async () => {
        fireEvent.click(screen.getByRole('checkbox'))
      })

      // The base pins that the repaired row was re-read: with this PR's delta write (issue #73) a stale
      // `[ONE]` mirror would no longer delete `TWO` from the store, so the stored list alone cannot tell.
      expect(stub.setRepos).toHaveBeenCalledWith([{ ...ONE, autoTrigger: false }, TWO], [ONE, TWO])
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not delete a repaired repository with the next settings save', async () => {
    // A stale mirror would hide the repaired row until this save; the base asserted below pins that it
    // was re-read first.
    vi.useFakeTimers()
    try {
      const stub = createElectronApiStub([ONE], [PARTLY_USABLE_REPO_LIST])
      render(
        <StrictMode>
          <App />
        </StrictMode>,
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })

      stub.applyRepos([ONE, TWO])
      stub.storeProblems.mockResolvedValue([])
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
      })
      await act(async () => {
        fireEvent.click(screen.getByRole('checkbox'))
      })

      // The base pins that the repaired row was re-read: with this PR's delta write (issue #73) a stale
      // `[ONE]` mirror would no longer delete `TWO` from the store, so the stored list alone cannot tell.
      expect(stub.setRepos).toHaveBeenCalledWith([{ ...ONE, autoTrigger: false }, TWO], [ONE, TWO])
      expect(stub.storedRepos()).toEqual([{ ...ONE, autoTrigger: false }, TWO])
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows the repositories a partial hand-repair rescued, without waiting for a write', async () => {
    // The transition `nothingUsable` exists to catch, and the one a report-presence watch misses: an
    // all-invalid list hand-edited into a partly usable one still reports, so nothing else would re-read
    // the list — and the rescued rows would stay off screen until the next repository-list write or a
    // restart, under a card telling the operator to go and edit the file they just edited.
    //
    // Fake timers and no `userEvent`: the two deadlock (ipc-and-renderer-testing.md), so this drives
    // the interval directly.
    vi.useFakeTimers()
    try {
      const stub = createElectronApiStub([], [UNUSABLE_REPO_LIST])
      render(
        <StrictMode>
          <App />
        </StrictMode>,
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(screen.queryByRole('button', { name: 'acme/one' })).toBeNull()

      stub.applyRepos([ONE])
      stub.storeProblems.mockResolvedValue([PARTLY_USABLE_REPO_LIST])
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })

      expect(screen.getByRole('button', { name: 'acme/one' })).toBeInTheDocument()
      // The report stays up — those entries are still in the file — but the destructive recovery goes,
      // because it would now delete the row that just appeared.
      expect(screen.getByText(/1 entry of 2 does not name a repository/)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Reset stored list' })).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('offers no reset for a report about a field the reset does not touch', async () => {
    // Today the guard checks only `githubRepos`, so this state is not yet reachable — which is why it is
    // pinned now rather than discovered when a second field joins it and an `aiProviders` message ends
    // up sitting above a button that wipes every tracked repository.
    await renderApp([], [UNUSABLE_PROVIDERS])

    expect(await screen.findByText(/"aiProviders" in/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reset stored list' })).toBeNull()
    expect(screen.getByText(/No projects yet/)).toBeInTheDocument()
  })

  it('offers the reset when the repo list is one of several unusable values', async () => {
    // Both fixtures, with the unrelated one first: with a single report on screen, a positional check
    // (`storeProblems[0].field === 'githubRepos'`) satisfies every other test in this file, and the
    // mixed state is the one it gets wrong — which is the state issue #68 makes reachable.
    const { user } = await renderApp([], [UNUSABLE_PROVIDERS, UNUSABLE_REPO_LIST])

    // Matched by field, because both fixture messages say "is an object, not a JSON array".
    expect(await screen.findByText(/"aiProviders" in/)).toBeInTheDocument()
    expect(screen.getByText(/"githubRepos" in/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Reset stored list' }))

    expect(screen.getByRole('button', { name: 'Confirm reset' })).toBeInTheDocument()
  })

  it('clears a failed reset when the operator backs out', async () => {
    const { stub, user } = await renderApp([], [UNUSABLE_REPO_LIST])
    await screen.findByText(/is an object, not a JSON array/)
    stub.setRepos.mockRejectedValueOnce(new Error('disk is full'))

    await user.click(screen.getByRole('button', { name: 'Reset stored list' }))
    await user.click(screen.getByRole('button', { name: 'Confirm reset' }))
    expect(await screen.findByText('disk is full')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    // A failure message left under an un-pressed button misreports the state of an action the operator
    // explicitly backed out of.
    expect(screen.queryByText('disk is full')).toBeNull()
  })

  it('does not pretend a queued reset can be called back', async () => {
    // The write is already queued behind `updateRepos`' serialization by the time this renders, and
    // nothing can recall it — a Cancel that looked live would say otherwise.
    let release = () => {}
    const inFlight = new Promise<void>((resolve) => {
      release = resolve
    })
    const { stub, user } = await renderApp([], [UNUSABLE_REPO_LIST])
    await screen.findByText(/is an object, not a JSON array/)
    stub.setRepos.mockImplementationOnce(async (next: RepoRef[]) => {
      await inFlight
      stub.applyRepos(next)
      return []
    })

    await user.click(screen.getByRole('button', { name: 'Reset stored list' }))
    await user.click(screen.getByRole('button', { name: 'Confirm reset' }))

    expect(await screen.findByRole('button', { name: 'Resetting…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    release()
    await waitFor(() => expect(stub.storedRepos()).toEqual([]))
  })

  it('takes the report down once an add has healed the store', async () => {
    // The other way out, and the one the reviewer's "Add overwrote it before the operator was ever
    // told" case turns on: any list write replaces the unusable value, so the card has to be re-read
    // after every write — not only after the reset that this card owns.
    const { stub, user } = await renderApp([], [UNUSABLE_REPO_LIST])
    await screen.findByText(/is an object, not a JSON array/)

    await submitAdd(user, ONE)
    await addSettled()

    await waitFor(() => expect(screen.queryByText(/is an object, not a JSON array/)).toBeNull())
    expect(stub.setRepos).toHaveBeenCalledWith([ONE], [])
  })

  it('reports the write failure even when the diagnostic read throws', async () => {
    // `refreshStoreProblems` runs in `persistRepos`' `finally`, and a synchronous throw there *replaces*
    // the rejection already on its way to the caller — the operator would be told the bridge was missing
    // instead of why their write failed. A diagnostic must not be able to hide the thing it annotates.
    const { stub, user } = await renderApp([], [UNUSABLE_REPO_LIST])
    await screen.findByText(/is an object, not a JSON array/)
    stub.setRepos.mockRejectedValueOnce(new Error('acme/one cannot host the MAO workflow'))
    stub.storeProblems.mockImplementation(() => {
      throw new Error('preload bridge did not load')
    })

    await submitAdd(user, ONE)

    expect(await screen.findByText('acme/one cannot host the MAO workflow')).toBeInTheDocument()
    expect(screen.queryByText('preload bridge did not load')).toBeNull()
  })

  it('leaves the operator where they were when the reset lands', async () => {
    // The sidebar is visible from Global settings too, so a reset can be started there — and it
    // finishes two awaits later. Navigating on completion is the race `navigationGeneration` exists to
    // stop, and after a reset there is nothing to navigate to anyway.
    const { stub, user } = await renderApp([], [UNUSABLE_REPO_LIST])
    await screen.findByText(/is an object, not a JSON array/)
    await user.click(globalSettingsNav())
    expect(tokenField()).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Reset stored list' }))
    await user.click(screen.getByRole('button', { name: 'Confirm reset' }))

    await waitFor(() => expect(stub.setRepos).toHaveBeenCalledWith([], []))
    expect(tokenField()).toBeInTheDocument()
  })

  it('notices a store that became unusable while the window was open', async () => {
    // The file is not this window's to own: the report sends the operator to `config.json`, and a
    // hand-edit made there is invisible until the next repository-list write — which is the thing that
    // destroys the value. Reading it only after a write cannot warn anyone in time.
    //
    // Fake timers here and no `userEvent`: the two deadlock (ipc-and-renderer-testing.md), so this
    // drives the interval directly and asserts on what the operator sees.
    vi.useFakeTimers()
    try {
      const stub = createElectronApiStub([ONE])
      const { unmount } = render(
        <StrictMode>
          <App />
        </StrictMode>,
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(screen.queryByText(/could not be read/)).toBeNull()

      stub.storeProblems.mockResolvedValue([UNUSABLE_REPO_LIST])
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })

      expect(screen.getByText(/is an object, not a JSON array/)).toBeInTheDocument()

      // AGENTS.md requires a polling effect to clear its interval; a leaked one is otherwise invisible
      // here, because `refreshStoreProblems` swallows the error an unbound bridge would throw.
      const readsBeforeUnmount = stub.storeProblems.mock.calls.length
      unmount()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000)
      })
      expect(stub.storeProblems.mock.calls.length).toBe(readsBeforeUnmount)
    } finally {
      vi.useRealTimers()
    }
  })

  it('adopts a repository list something else repaired while the window was open', async () => {
    // The renderer read the list once, at mount, while the store could not answer — so healing the file
    // from a terminal took the card away and left the sidebar insisting there were no projects. The
    // diagnostic going green while the UI stays broken is worse than either alone.
    vi.useFakeTimers()
    try {
      const stub = createElectronApiStub([], [UNUSABLE_REPO_LIST])
      render(
        <StrictMode>
          <App />
        </StrictMode>,
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(screen.getByText(/"githubRepos" in/)).toBeInTheDocument()

      // `mao repos add acme one` in another terminal: the store now holds a real list and reports nothing.
      stub.applyRepos([ONE])
      stub.storeProblems.mockResolvedValue([])

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })

      expect(screen.queryByText(/"githubRepos" in/)).toBeNull()
      expect(screen.getByRole('button', { name: 'acme/one' })).toBeInTheDocument()
      expect(screen.queryByText(/No projects yet/)).toBeNull()
      // Selection reconciles too, by identity: the repaired list has an entry and nothing was selected,
      // so the project opens rather than leaving the operator on an empty welcome pane.
      expect(screen.getByRole('heading', { name: 'acme/one' })).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries the repaired list on the next poll when the first read fails', async () => {
    // The repair transition is observable exactly once, so consuming it before the list is actually in
    // hand spends it: one transient rejection and the sidebar is stuck on "No projects yet" until the
    // window is restarted, with the diagnostic gone and nothing left to say why.
    vi.useFakeTimers()
    try {
      const stub = createElectronApiStub([], [UNUSABLE_REPO_LIST])
      render(
        <StrictMode>
          <App />
        </StrictMode>,
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(screen.getByText(/"githubRepos" in/)).toBeInTheDocument()

      stub.applyRepos([ONE])
      stub.storeProblems.mockResolvedValue([])
      stub.getRepos.mockRejectedValueOnce(new Error('main process is busy'))

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })
      expect(screen.queryByRole('button', { name: 'acme/one' })).toBeNull()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })

      expect(screen.getByRole('button', { name: 'acme/one' })).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('discards a repaired list a newer observation has already superseded', async () => {
    // Repairs are observed on a 30s poll but adopted through a read that takes its own time, so the two
    // can interleave: a read started for one repair can land after the store has broken and been
    // repaired again. Applying it then would both show the list from before the second repair and spend
    // the latch, so nothing would ever read the current one — and a later list write would persist that
    // stale mirror.
    vi.useFakeTimers()
    try {
      const stub = createElectronApiStub([], [UNUSABLE_REPO_LIST])
      render(
        <StrictMode>
          <App />
        </StrictMode>,
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(screen.getByText(/"githubRepos" in/)).toBeInTheDocument()

      // The first repair is seen, and its read is held open.
      let releaseStale: (repos: RepoRef[]) => void = () => {}
      const stale = new Promise<RepoRef[]>((resolve) => {
        releaseStale = resolve
      })
      stub.storeProblems.mockResolvedValue([])
      stub.getRepos.mockImplementationOnce(() => stale)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })

      // While it is still in flight the store breaks again, and is then repaired to a different list.
      stub.storeProblems.mockResolvedValue([UNUSABLE_REPO_LIST])
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })
      stub.applyRepos([TWO])
      stub.storeProblems.mockResolvedValue([])

      // The held read answers at last, with the list from before the second repair.
      await act(async () => {
        releaseStale([ONE])
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(screen.queryByRole('button', { name: 'acme/one' })).toBeNull()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })

      expect(screen.getByRole('button', { name: 'acme/two' })).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it("discards a repaired list this window's own write has superseded", async () => {
    // The other half of the same race: the newer information is not a report but a write from here.
    // `fireEvent` rather than `userEvent` because fake timers are needed to drive the poll and the two
    // deadlock (ipc-and-renderer-testing.md).
    vi.useFakeTimers()
    try {
      const stub = createElectronApiStub([], [UNUSABLE_REPO_LIST])
      render(
        <StrictMode>
          <App />
        </StrictMode>,
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(screen.getByText(/"githubRepos" in/)).toBeInTheDocument()

      let releaseStale: (repos: RepoRef[]) => void = () => {}
      const stale = new Promise<RepoRef[]>((resolve) => {
        releaseStale = resolve
      })
      stub.storeProblems.mockResolvedValue([])
      stub.getRepos.mockImplementationOnce(() => stale)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })

      // The operator registers a repository while that read is still in flight.
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: '+ Add' }))
      })
      await act(async () => {
        fireEvent.change(screen.getByPlaceholderText('owner'), { target: { value: ONE.owner } })
        fireEvent.change(screen.getByPlaceholderText('repo'), { target: { value: ONE.repo } })
        fireEvent.click(screen.getByRole('button', { name: 'Add' }))
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(stub.setRepos).toHaveBeenCalledWith([ONE], [])

      // The held read answers with the list from before that write.
      await act(async () => {
        releaseStale([])
        await vi.advanceTimersByTimeAsync(0)
      })

      expect(screen.getByRole('button', { name: 'acme/one' })).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores a repair read that a later one has already answered', async () => {
    // Two reads started while the report said the same thing share a generation, so ordering them needs
    // more than that check: whichever *finishes* last would otherwise win, and an older answer landing
    // late rolls the sidebar back to a list that is no longer what the store holds.
    vi.useFakeTimers()
    try {
      const stub = createElectronApiStub([], [UNUSABLE_REPO_LIST])
      render(
        <StrictMode>
          <App />
        </StrictMode>,
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(screen.getByText(/"githubRepos" in/)).toBeInTheDocument()

      let releaseFirst: (repos: RepoRef[]) => void = () => {}
      let releaseSecond: (repos: RepoRef[]) => void = () => {}
      const first = new Promise<RepoRef[]>((resolve) => {
        releaseFirst = resolve
      })
      const second = new Promise<RepoRef[]>((resolve) => {
        releaseSecond = resolve
      })
      stub.storeProblems.mockResolvedValue([])
      stub.getRepos.mockImplementationOnce(() => first).mockImplementationOnce(() => second)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })

      // The newer answer lands first; the older one arrives after it.
      await act(async () => {
        releaseSecond([TWO])
        await vi.advanceTimersByTimeAsync(0)
      })
      await act(async () => {
        releaseFirst([ONE])
        await vi.advanceTimersByTimeAsync(0)
      })

      expect(screen.getByRole('button', { name: 'acme/two' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'acme/one' })).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('holds a repair read back while this window is writing the list', async () => {
    // A settings edit's success path deliberately does not re-read the list, so a repair read that slips
    // in *during* that write and answers with the pre-write list has the last word — the store keeps the
    // new interval while the pane shows the old one, and the next full list write puts the old one back.
    vi.useFakeTimers()
    try {
      const stub = createElectronApiStub([ONE])
      render(
        <StrictMode>
          <App />
        </StrictMode>,
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
      })
      expect(screen.getByRole('spinbutton')).toHaveValue(30)

      // The store breaks, is repaired, and the first repair read fails — leaving a retry pending.
      stub.storeProblems.mockResolvedValue([UNUSABLE_REPO_LIST])
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })
      stub.storeProblems.mockResolvedValue([])
      stub.getRepos.mockRejectedValueOnce(new Error('main process is busy'))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })

      // A slow settings write, with a poll landing in the middle of it.
      let releaseWrite: () => void = () => {}
      const written = new Promise<void>((resolve) => {
        releaseWrite = resolve
      })
      stub.setRepos.mockImplementationOnce(async (next: RepoRef[]) => {
        await written
        stub.applyRepos(next)
        return []
      })
      await act(async () => {
        fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '60' } })
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })
      await act(async () => {
        releaseWrite()
        await vi.advanceTimersByTimeAsync(0)
      })

      expect(stub.storedRepos()).toEqual([{ ...ONE, pollIntervalMs: 60_000 }])
      expect(screen.getByRole('spinbutton')).toHaveValue(60)
    } finally {
      vi.useRealTimers()
    }
  })

  it('still adopts a repair after an earlier write has finished', async () => {
    // The other side of holding adoption back during a write: the hold has to be released. Leak it and
    // the window never adopts another repair for the rest of its life, which is a worse failure than the
    // race it exists to prevent — and an invisible one, since nothing else re-reads the list.
    vi.useFakeTimers()
    try {
      const stub = createElectronApiStub([ONE])
      render(
        <StrictMode>
          <App />
        </StrictMode>,
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
      })

      // An ordinary settings write, start to finish.
      await act(async () => {
        fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '45' } })
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(stub.setRepos).toHaveBeenCalledWith([{ ...ONE, pollIntervalMs: 45_000 }], [ONE])

      // Only afterwards does the store break, and then get repaired to a different list.
      stub.storeProblems.mockResolvedValue([UNUSABLE_REPO_LIST])
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })
      expect(screen.getByText(/"githubRepos" in/)).toBeInTheDocument()

      stub.applyRepos([TWO])
      stub.storeProblems.mockResolvedValue([])
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })

      expect(screen.getByRole('button', { name: 'acme/two' })).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('says nothing when the store is healthy', async () => {
    await renderApp([ONE])

    expect(screen.queryByText(/could not be read/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reset stored list' })).toBeNull()
  })
})

describe('App project selection', () => {
  it('opens the project the operator picks in the sidebar', async () => {
    const { user } = await renderApp([ONE, TWO])

    await user.click(sidebarProject(TWO))

    expect(await projectHeading(TWO)).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'acme/one' })).toBeNull()
  })

  it('opens a repository it has just added', async () => {
    const { stub, user } = await renderApp([ONE])

    await submitAdd(user, TWO)

    expect(await projectHeading(TWO)).toBeInTheDocument()
    expect(stub.setRepos).toHaveBeenCalledWith([ONE, TWO], [ONE])
    expect(stub.storedRepos()).toEqual([ONE, TWO])
  })

  /**
   * The already-tracked fast path, in its positive direction.
   *
   * `addRepo` decides new-versus-tracked against what the *store* holds rather than this component's
   * mirror, which is read once at mount — so a repository registered by `mao repos add` in a terminal
   * since then is already tracked even though nothing on screen shows it. The branch adopts that
   * authoritative list and opens the repository instead of returning silently, because leaving the
   * mirror stale would hide a project that really is being tracked and polled until the app restarts.
   *
   * Nothing else in this file reaches that branch with the navigation guard satisfied: the
   * global-settings test below exercises the same branch but asserts its *declined* half. Delete the
   * guarded block at the early return and every other test here stays green — only this one fails.
   *
   * The case variant is what makes `projectHeading(TWO)` mean something: the board has to show the
   * stored spelling — the one the preflight vouched for — not the one just typed into the form.
   */
  it('opens an already tracked repository the renderer had never seen', async () => {
    const { stub, user } = await renderApp([ONE])

    // Registered elsewhere after this renderer mounted. The mirror still holds only ONE; the store is
    // what `addRepo` asks, and it already has both.
    stub.applyRepos([ONE, TWO])

    await submitAdd(user, TWO_SHOUTED)

    expect(await projectHeading(TWO)).toBeInTheDocument()
    expect(sidebarProject(TWO)).toBeInTheDocument()
    // The fast path returns before it writes, so a persisted list would mean it took the wrong branch.
    expect(stub.setRepos).not.toHaveBeenCalled()
  })

  it('falls back to the first project when the selected one is removed', async () => {
    const { stub, user } = await renderApp([ONE, TWO])

    await user.click(sidebarProject(TWO))
    await projectHeading(TWO)
    await openSettings(user)
    await user.click(screen.getByRole('button', { name: 'Remove acme/two' }))
    await user.click(screen.getByRole('button', { name: 'Confirm remove' }))

    expect(await projectHeading(ONE)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'acme/two' })).toBeNull()
    expect(stub.setRepos).toHaveBeenCalledWith([ONE], [ONE, TWO])
  })

  /**
   * The three-repository case, where the removed row is neither the fallback nor the last entry, so
   * "ends up on the first project" and "ends up on a neighbour" are distinguishable outcomes.
   *
   * Honest about its reach: every repository here has a distinct identity, so the list it asserts on
   * is the same one an index-based removal would produce — `removal drops every row naming the
   * repository` below is what pins that. And with selection stored by identity, two mechanisms agree
   * on where the operator lands (the handler's fallback, and the reconciliation effect that re-points
   * a selection whose repository has left the list), so deleting either alone leaves this green.
   */
  it('falls back to the first project when a middle project is removed', async () => {
    const { stub, user } = await renderApp([ONE, TWO, THREE])

    await user.click(sidebarProject(TWO))
    await projectHeading(TWO)
    await openSettings(user)
    await user.click(screen.getByRole('button', { name: 'Remove acme/two' }))
    await user.click(screen.getByRole('button', { name: 'Confirm remove' }))

    expect(await projectHeading(ONE)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'acme/two' })).toBeNull()
    expect(sidebarProject(THREE)).toBeInTheDocument()
    expect(stub.setRepos).toHaveBeenCalledWith([ONE, THREE], [ONE, TWO, THREE])
  })

  /**
   * Remove has to delete by repository identity, not by array position.
   *
   * A store written before identity was case-insensitive can hold one repository twice under
   * different spellings, each row carrying its own settings. Dropping only the selected row hands
   * core a list that still names the repository: "Remove" leaves it tracked, and the surviving row's
   * settings take over — here that means re-enabling the unattended polling the operator had switched
   * off, on the project they just tried to delete.
   *
   * Every other fixture in this file uses distinct repositories, so an index-based removal produces
   * the identical list and the regression goes unnoticed. This is the one that discriminates, on both
   * axes of the identity: `ACME/TWO` must go with `acme/two` (same repository, different spelling),
   * and `other/two` must stay (different repository, same name). Revert the filter to array position,
   * to a case-sensitive compare, or to a repo-name-only compare, and only this test fails.
   */
  it('removes every row naming the repository, not just the selected one', async () => {
    const { stub, user } = await renderApp([ONE, TWO, TWO_SHOUTED, OTHER_TWO, THREE])

    await user.click(sidebarProject(TWO))
    await projectHeading(TWO)
    await openSettings(user)
    await user.click(screen.getByRole('button', { name: 'Remove acme/two' }))
    await user.click(screen.getByRole('button', { name: 'Confirm remove' }))

    expect(await projectHeading(ONE)).toBeInTheDocument()
    expect(stub.setRepos).toHaveBeenCalledWith([ONE, OTHER_TWO, THREE], [ONE, TWO, TWO_SHOUTED, OTHER_TWO, THREE])
    expect(stub.storedRepos()).toEqual([ONE, OTHER_TWO, THREE])
    expect(screen.queryByRole('button', { name: 'acme/two' })).toBeNull()
    expect(screen.queryByRole('button', { name: /ACME\/TWO/ })).toBeNull()
    expect(sidebarProject(OTHER_TWO)).toBeInTheDocument()
  })

  /**
   * The race the GUI actually runs into: registering a repository preflights its write access over
   * the network and `updateRepos` serializes every list write behind it, so `await persistRepos(...)`
   * can stay pending for seconds — during which the sidebar is live and the operator can, and does,
   * click another project. Opening the repository just registered is a convenience; it must lose to a
   * later explicit choice.
   */
  it('keeps a selection the operator made while a slow add was in flight', async () => {
    const { stub, user } = await renderApp([ONE, TWO])
    let release!: () => void
    const preflight = new Promise<void>((resolve) => {
      release = resolve
    })
    stub.setRepos.mockImplementationOnce(async (next: RepoRef[]) => {
      await preflight
      stub.applyRepos(next)
      return []
    })

    await submitAdd(user, THREE)

    // Still checking access. The operator loses patience and goes back to the first project.
    expect(screen.getByRole('button', { name: 'Checking access…' })).toBeInTheDocument()
    await user.click(sidebarProject(ONE))
    expect(await projectHeading(ONE)).toBeInTheDocument()

    release()
    await addSettled()

    expect(sidebarProject(THREE)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'acme/one' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'acme/three' })).toBeNull()
  })

  /**
   * The removal twin. It needs its own test because the add path's guard being right says nothing
   * about this one: removal keeps the operator's choice by picking its fallback *before* the await,
   * which is a different mechanism that a refactor could quietly undo by moving one line below it.
   *
   * Removing a middle row is again what makes the assertion mean something — the fallback lands on
   * the first project, so a selection that survives on the third can only have survived deliberately.
   */
  it('keeps a selection the operator made while a slow removal was in flight', async () => {
    const { stub, user } = await renderApp([ONE, TWO, THREE])
    let release!: () => void
    const write = new Promise<void>((resolve) => {
      release = resolve
    })
    stub.setRepos.mockImplementationOnce(async (next: RepoRef[]) => {
      await write
      stub.applyRepos(next)
      return []
    })

    await user.click(sidebarProject(TWO))
    await projectHeading(TWO)
    await openSettings(user)
    await user.click(screen.getByRole('button', { name: 'Remove acme/two' }))
    await user.click(screen.getByRole('button', { name: 'Confirm remove' }))

    // `persistRepos` mirrors optimistically, so the row is already gone from the sidebar while the
    // store write is still pending. The operator opens the third project instead of the fallback.
    await user.click(sidebarProject(THREE))
    expect(await projectHeading(THREE)).toBeInTheDocument()

    // The completion's only remaining act is to re-read the store, so an extra `getRepos` is the
    // signal that it ran — a `waitFor` on the selection itself would pass before it did.
    const readsBefore = stub.getRepos.mock.calls.length
    release()
    await waitFor(() => expect(stub.getRepos.mock.calls.length).toBeGreaterThan(readsBefore))

    expect(screen.getByRole('heading', { name: 'acme/three' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'acme/one' })).toBeNull()
    expect(stub.setRepos).toHaveBeenCalledWith([ONE, THREE], [ONE, TWO, THREE])
  })
})

/**
 * Registering a repository must not switch the main pane away from the global settings form.
 *
 * `App` mounts `GlobalSettings` from a ternary, and that component keeps the GitHub token and every
 * provider's API key in component state until "Save changes" is pressed. So a view switch is not a
 * cosmetic annoyance here: it unmounts the form and discards credentials the operator pasted, with no
 * warning and nothing to undo — they are most likely to believe those were kept.
 *
 * Both halves of `addRepo`'s guard are covered because they answer different questions and either can
 * be removed without the other noticing. The navigation counter sees a move made *during* the add;
 * the starting view sees an add submitted from a sidebar form that is visible from the settings pane
 * too, where nobody moves at all.
 */
/**
 * Issue #73's GUI half. This window's repository list is a mirror read at mount and after its own writes,
 * so it falls behind whenever a terminal changes the list. Each edit therefore sends the list it was
 * computed from, and the stub applies it the way `github:setRepos` does (core's `applyRepoListEdit`), so
 * these assert what the real stack keeps. Before the base was sent, a Remove dropped a repository added
 * in a terminal and a settings toggle put back one removed there — re-preflighted, then polled again.
 */
describe('App repository edits beside another process', () => {
  it('keeps a repository a terminal added when the window removes another one', async () => {
    const { stub, user } = await renderApp([ONE, TWO])
    // `mao repos add acme three` in a terminal — this window has not re-read the list since mount.
    stub.applyRepos([ONE, TWO, THREE])

    await user.click(sidebarProject(TWO))
    await projectHeading(TWO)
    await openSettings(user)
    await user.click(screen.getByRole('button', { name: 'Remove acme/two' }))
    await user.click(screen.getByRole('button', { name: 'Confirm remove' }))

    expect(await screen.findByRole('button', { name: 'acme/three' })).toBeInTheDocument()
    expect(stub.storedRepos()).toEqual([ONE, THREE])
  })

  it('keeps the window list when a settings edit lands on a stored list that has gone unusable', async () => {
    // The store's report may already be on screen beside rows the window loaded earlier. The edit must
    // rewrite those rows, not be diffed against the read guard's empty stand-in and write [] over them.
    const { stub, user } = await renderApp([ONE, TWO])
    stub.setStoreProblems([UNUSABLE_REPO_LIST])

    await openSettings(user)
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '45' } })

    await waitFor(() => expect(stub.setRepos).toHaveBeenCalled())
    expect(stub.storedRepos()).toEqual([{ ...ONE, pollIntervalMs: 45_000 }, TWO])
  })

  it('does not put back a repository a terminal removed when the window edits another one', async () => {
    const { stub, user } = await renderApp([ONE, TWO])
    // `mao repos remove acme two` in a terminal; the window still lists it.
    stub.applyRepos([ONE])

    await openSettings(user)
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '45' } })

    await waitFor(() => expect(stub.setRepos).toHaveBeenCalled())
    expect(stub.storedRepos()).toEqual([{ ...ONE, pollIntervalMs: 45_000 }])
  })
})

describe('App repository add and unsaved global settings', () => {
  /** Not token-shaped on purpose: a fixture should never look like a credential to a secret scanner. */
  const DRAFT_TOKEN = 'pasted-but-not-yet-saved'

  it('stays in global settings when an add started from a project lands', async () => {
    const { stub, user } = await renderApp([ONE])
    let release!: () => void
    const preflight = new Promise<void>((resolve) => {
      release = resolve
    })
    stub.setRepos.mockImplementationOnce(async (next: RepoRef[]) => {
      await preflight
      stub.applyRepos(next)
      return []
    })

    await submitAdd(user, TWO)

    // Still checking access. The operator uses the wait to paste a token, and does not press Save.
    expect(screen.getByRole('button', { name: 'Checking access…' })).toBeInTheDocument()
    await user.click(globalSettingsNav())
    await user.type(tokenField(), DRAFT_TOKEN)

    release()
    await addSettled()

    expect(screen.getByRole('heading', { name: 'Global settings' })).toBeInTheDocument()
    expect(tokenField()).toHaveValue(DRAFT_TOKEN)
    expect(screen.queryByRole('heading', { name: 'acme/two' })).toBeNull()
    // The registration itself still has to have happened — declining to navigate is not declining to add.
    expect(sidebarProject(TWO)).toBeInTheDocument()
    expect(stub.storedRepos()).toEqual([ONE, TWO])
  })

  it('stays in global settings when the add was submitted from it', async () => {
    const { stub, user } = await renderApp([ONE])

    await user.click(globalSettingsNav())
    await user.type(tokenField(), DRAFT_TOKEN)
    // The Add form lives in the always-visible sidebar, so this add begins and ends without the
    // operator navigating once — which is why the navigation counter alone leaves this case broken.
    await submitAdd(user, TWO)
    await addSettled()

    expect(screen.getByRole('heading', { name: 'Global settings' })).toBeInTheDocument()
    expect(tokenField()).toHaveValue(DRAFT_TOKEN)
    expect(screen.queryByRole('heading', { name: 'acme/two' })).toBeNull()
    expect(sidebarProject(TWO)).toBeInTheDocument()
    expect(stub.storedRepos()).toEqual([ONE, TWO])
  })

  /**
   * The already-tracked branch returns before it ever writes, and it navigates from its own guard, so
   * the registration test above says nothing about it. Re-adding under a different capitalisation is
   * the shortest route into it — one repository to GitHub, to `sameRepoRef`, and to core — and
   * `setRepos` never being called is what proves this test took that branch rather than the other one.
   */
  it('stays in global settings when the add names an already tracked repository', async () => {
    const { stub, user } = await renderApp([ONE, TWO])

    await user.click(globalSettingsNav())
    await user.type(tokenField(), DRAFT_TOKEN)
    await submitAdd(user, TWO_SHOUTED)
    await addSettled()

    expect(screen.getByRole('heading', { name: 'Global settings' })).toBeInTheDocument()
    expect(tokenField()).toHaveValue(DRAFT_TOKEN)
    expect(screen.queryByRole('heading', { name: 'acme/two' })).toBeNull()
    expect(stub.setRepos).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'ACME/TWO' })).toBeNull()
  })
})

/**
 * The GUI half of issue #68: a halted host has to say so, and has to offer a way out that is reachable.
 *
 * Reachable matters literally — an unusable `githubRepos` can sit in the same file, leaving no sidebar
 * row, no selected project and therefore no Settings tab. So the card renders above the project list,
 * exactly where the repo-list reset does.
 */
describe('App halted workflow queue', () => {
  it('shows and clears a prior-process persistence marker through the Electron bridge', async () => {
    const stub = createElectronApiStub()
    stub.recoveryRequired.mockResolvedValue({
      required: true,
      reason:
        'Workflow queue persistence has an unresolved write outcome. No further queue mutation or ' +
        'repository polling is allowed. Verify the stored queue and GitHub state, clear the ' +
        'persistence-broken marker only after that check, then restart MAO.',
      restartRequired: false,
      persistenceBroken: true,
    })
    const user = userEvent.setup()
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    )

    expect(await screen.findByText('Workflow automation is halted')).toBeInTheDocument()
    expect(screen.getByText(/unresolved write outcome/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Recover readable tasks' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Save this session/ })).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Clear marker after verification' }))
    expect(stub.clearPersistenceBroken).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Confirm marker clear' }))

    await waitFor(() => expect(stub.clearPersistenceBroken).toHaveBeenCalledTimes(1))
    expect(screen.getByText(/marker is cleared/)).toBeInTheDocument()
  })

  it('shows the store report and offers a two-step recovery', async () => {
    const { user, stub } = await renderApp([], [UNUSABLE_QUEUE])

    expect(await screen.findByText(/MAO will not start unattended work/)).toBeInTheDocument()
    // Two-step, like the repo-list reset: this write retains readable tasks but deletes invalid entries.
    await user.click(await screen.findByRole('button', { name: 'Recover readable tasks' }))
    expect(stub.confirmQueueRecovery).not.toHaveBeenCalled()

    expect(screen.getByText(/permanently deletes invalid queue entries/)).toBeInTheDocument()
    expect(screen.getByText(/stored as running are restored as pending/)).toBeInTheDocument()
    expect(screen.getByText(/auto-trigger poll.*may execute those retained tasks/s)).toBeInTheDocument()
    expect(screen.getByText(/half-finished branches or pull requests/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Confirm recovery' }))

    await waitFor(() => expect(stub.confirmQueueRecovery).toHaveBeenCalled())
    await waitFor(() => expect(screen.queryByText(/MAO will not start unattended work/)).toBeNull())
  })

  it('refuses to overwrite a queue something else already repaired, and says to restart', async () => {
    // The latch is monotone, so after a repair made outside this window the store reads clean while this
    // session still holds only its filtered startup subset. Core answers `already-readable` and writes nothing;
    // the operator has to be told that a restart — not another click — is what loads the real queue.
    // (That the button is not even *offered* in that state is a prop-level rule, pinned in
    // src/components/Sidebar.test.tsx where it can be asserted without waiting on a 30s poll.)
    const { user, stub } = await renderApp([], [UNUSABLE_QUEUE])
    stub.confirmQueueRecovery.mockResolvedValue({ kind: 'already-readable' })

    await user.click(await screen.findByRole('button', { name: 'Recover readable tasks' }))
    await user.click(screen.getByRole('button', { name: 'Confirm recovery' }))

    expect(await screen.findByText(/Restart MAO to load it/)).toBeInTheDocument()
    expect(screen.getByText('Workflow automation is halted')).toBeInTheDocument()
  })

  it('keeps the card up and says why when recovery itself fails', async () => {
    const { user, stub } = await renderApp([], [UNUSABLE_QUEUE])
    stub.confirmQueueRecovery.mockResolvedValue({ kind: 'write-failed' })

    await user.click(await screen.findByRole('button', { name: 'Recover readable tasks' }))
    await user.click(screen.getByRole('button', { name: 'Confirm recovery' }))

    expect(await screen.findByText(/what reached the config file is unknown/)).toBeInTheDocument()
    expect(screen.getByText('Workflow automation is halted')).toBeInTheDocument()
  })

  it('does not print the same report twice', async () => {
    // The latch carries the store's message verbatim, so rendering both the queue card and the generic
    // problems list would show the same paragraph twice in a narrow column.
    await renderApp([], [UNUSABLE_QUEUE])

    expect(await screen.findAllByText(/MAO will not start unattended work/)).toHaveLength(1)
  })

  it('still shows another field report alongside the queue card', async () => {
    await renderApp([], [UNUSABLE_QUEUE, UNUSABLE_PROVIDERS])

    expect(await screen.findByText(/MAO will not start unattended work/)).toBeInTheDocument()
    expect(screen.getByText(/"aiProviders" in \/data\/config.json/)).toBeInTheDocument()
  })

  it('a repo-list read that fails from the very first poll does not suppress the queue card', async () => {
    // The two reads sit on separate chains on purpose: `refreshStoreProblems` ends in one trailing catch
    // covering both halves, so folding the queue read into it would let a throw there hide the one answer
    // that says unattended work is halted. Built by hand rather than through `renderApp` so the failure
    // is already in place at mount — that is what makes this a proof of the separation rather than of
    // state left over from a successful first read.
    const stub = createElectronApiStub([], [UNUSABLE_QUEUE])
    stub.storeProblems.mockRejectedValue(new Error('EACCES: permission denied'))
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    )

    expect(await screen.findByText('Workflow automation is halted')).toBeInTheDocument()
    // And it fails SAFE: with nobody able to say whether the file still holds the unreadable value, the
    // recovery stays on offer rather than the renderer claiming a repair it cannot see. Clicking it is
    // harmless either way — `confirmQueueRecovery()` re-probes and writes nothing if the value is gone.
    expect(await screen.findByRole('button', { name: 'Recover readable tasks' })).toBeInTheDocument()
    expect(screen.queryByText(/Restart MAO to load it/)).toBeNull()
  })

  /**
   * Mounts the late case: a `workflowTasks` problem on disk while the engine is **not** latched.
   *
   * Built by hand because the stub derives the latch from the problems it is constructed with, so
   * seeding the problem through `renderApp` would boot halted and render the other branch. Overriding
   * `recoveryRequired` is what production looks like after a clean start — the latch is a boot decision,
   * the problem arrives later on the poll.
   */
  async function renderLateCorruption(outcome: QueueRecoveryOutcome, { healsAfter = false } = {}) {
    const user = userEvent.setup()
    const stub = createElectronApiStub([], [UNUSABLE_QUEUE_LATE])
    stub.recoveryRequired.mockResolvedValue({
      required: false,
      reason: undefined,
      restartRequired: false,
      persistenceBroken: false,
    })
    stub.resaveQueue.mockResolvedValue(outcome)
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    )
    const button = await screen.findByRole('button', { name: /Save this session/ })
    // `healsAfter` models what actually happens for `already-readable`: the outcome says the fresh
    // observation found the file repaired, so the refresh that follows the action REMOVES the problem.
    // Without this the stub keeps answering a stale problem and the card never unmounts — which is how
    // the first version of these tests passed against a renderer that lost the message.
    if (healsAfter) stub.storeProblems.mockResolvedValue([])
    await user.click(button)
    return { stub }
  }

  it('keeps the “nothing was written” message after the problem it reported on disappears', async () => {
    // The ordering bug, and the reason the message cannot live inside the queue card. `already-readable`
    // means the file is genuinely repaired, so the refresh in the action's `finally` empties the problem
    // list, the card unmounts, and a message rendered inside it goes with it — leaving a click that
    // appears to have done nothing. The message has to outlive the condition it is reporting on.
    await renderLateCorruption({ kind: 'already-readable' }, { healsAfter: true })

    expect(await screen.findByText(/nothing was written/)).toBeInTheDocument()
    // The card really is gone — this is not passing because the problem lingered.
    await waitFor(() => expect(screen.queryByRole('button', { name: /Save this session/ })).toBeNull())
    expect(screen.getByText(/nothing was written/)).toBeInTheDocument()
  })

  it('keeps every other non-success result too, with the problem list emptied', async () => {
    // Same ordering for the rest: a store that heals (or is read as healed) between the action and the
    // refresh must not take the explanation down with it.
    const cases: Array<[QueueRecoveryOutcome, RegExp]> = [
      [{ kind: 'superseded' }, /changed while saving/],
      [{ kind: 'unverified', reason: 'could not read the config file' }, /could not read the config file/],
      [{ kind: 'restart-required' }, /observed a whole-file read failure.*Nothing was written/s],
      [{ kind: 'write-failed' }, /what reached the config file is unknown/],
      [{ kind: 'invalid-replacement' }, /rejected this session's queue before writing.*Nothing was written/s],
    ]

    for (const [outcome, expected] of cases) {
      cleanup()
      await renderLateCorruption(outcome, { healsAfter: true })
      expect(await screen.findByText(expected), String(expected)).toBeInTheDocument()
    }
  })

  it('lets the operator dismiss the result', async () => {
    const user = userEvent.setup()
    await renderLateCorruption({ kind: 'already-readable' }, { healsAfter: true })
    await screen.findByText(/nothing was written/)

    await user.click(screen.getByRole('button', { name: 'Dismiss' }))

    expect(screen.queryByText(/nothing was written/)).toBeNull()
  })
  it('says nothing about the queue when the store is healthy', async () => {
    await renderApp([ONE])

    expect(screen.queryByText('Workflow automation is halted')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Recover readable tasks' })).toBeNull()
  })
})

describe('Selectable design system and color mode', () => {
  function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  it('applies classic by default, restores saved crimson or console on mount, and falls back on unknown or rejected reads', async () => {
    await renderApp([ONE])
    expect(document.documentElement.getAttribute('data-design')).toBe('classic')
    expect(document.documentElement.getAttribute('data-theme')).toBeNull()
    cleanup()

    const stubCrimson = createElectronApiStub([ONE])
    stubCrimson.getDesign.mockResolvedValue('crimson')
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    )
    await projectHeading(ONE)
    await waitFor(() => expect(document.documentElement.getAttribute('data-design')).toBe('crimson'))
    cleanup()

    const stubConsole = createElectronApiStub([ONE])
    stubConsole.getDesign.mockResolvedValue('console')
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    )
    await projectHeading(ONE)
    await waitFor(() => expect(document.documentElement.getAttribute('data-design')).toBe('console'))
    cleanup()

    window.localStorage.setItem('mao:design', 'crimson')
    window.localStorage.setItem('mao:theme', 'dark')
    const unknownDesign = deferred<DesignId>()
    const unknownTheme = deferred<ThemePreference>()
    const userUnknown = userEvent.setup()
    const stubUnknown = createElectronApiStub([ONE])
    stubUnknown.getDesign.mockImplementation(() => unknownDesign.promise)
    stubUnknown.getTheme.mockImplementation(() => unknownTheme.promise)
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    )
    expect(document.documentElement.getAttribute('data-design')).toBe('crimson')
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    await projectHeading(ONE)
    await act(async () => {
      unknownDesign.resolve('unknown-theme' as never)
      unknownTheme.resolve('sepia' as never)
      await Promise.all([unknownDesign.promise, unknownTheme.promise])
    })
    expect(document.documentElement.getAttribute('data-design')).toBe('classic')
    expect(document.documentElement.getAttribute('data-theme')).toBeNull()
    expect(window.localStorage.getItem('mao:design')).toBe('classic')
    expect(window.localStorage.getItem('mao:theme')).toBe('system')
    await userUnknown.click(globalSettingsNav())
    expect(screen.getByRole('button', { name: 'System' })).toHaveClass('active')
    cleanup()

    window.localStorage.setItem('mao:design', 'crimson')
    window.localStorage.setItem('mao:theme', 'dark')
    const rejectedDesign = deferred<DesignId>()
    const rejectedTheme = deferred<ThemePreference>()
    const userRejected = userEvent.setup()
    const stubRejected = createElectronApiStub([ONE])
    stubRejected.getDesign.mockImplementation(() => rejectedDesign.promise)
    stubRejected.getTheme.mockImplementation(() => rejectedTheme.promise)
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    )
    expect(document.documentElement.getAttribute('data-design')).toBe('crimson')
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    await projectHeading(ONE)
    await act(async () => {
      rejectedDesign.reject(new Error('Failed to read design'))
      rejectedTheme.reject(new Error('Failed to read theme'))
      await Promise.allSettled([rejectedDesign.promise, rejectedTheme.promise])
    })
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Failed to read design Failed to read theme')
    })
    expect(document.documentElement.getAttribute('data-design')).toBe('classic')
    expect(document.documentElement.getAttribute('data-theme')).toBeNull()
    expect(window.localStorage.getItem('mao:design')).toBe('classic')
    expect(window.localStorage.getItem('mao:theme')).toBe('system')
    await userRejected.click(screen.getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    await userRejected.click(globalSettingsNav())
    expect(screen.getByRole('button', { name: /Classic/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'System' })).toHaveClass('active')
    expect(screen.queryByRole('alert')).toBeNull()

    // Subsequent double failure must roll back to reset default ('classic'), not the stale 'crimson' cache.
    stubRejected.setDesign.mockRejectedValueOnce(new Error('Cannot write design: EIO'))
    stubRejected.getDesign.mockRejectedValueOnce(new Error('Cannot read design: EIO'))
    await userRejected.click(screen.getByRole('button', { name: /Developer Console/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot write design: EIO')
    expect(document.documentElement.getAttribute('data-design')).toBe('classic')
    expect(window.localStorage.getItem('mao:design')).toBe('classic')
    expect(screen.getByRole('button', { name: /Classic/ })).toHaveAttribute('aria-pressed', 'true')
  })

  it('primes document appearance from cached design and theme before mount', () => {
    const originalMatchMedia = window.matchMedia
    let osDark = false
    window.matchMedia = (query: string): MediaQueryList => ({
      get matches() {
        return osDark
      },
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })

    try {
      window.localStorage.setItem('mao:design', 'crimson')
      window.localStorage.setItem('mao:theme', 'dark')
      primeDocumentAppearance()
      expect(document.documentElement.getAttribute('data-design')).toBe('crimson')
      expect(document.documentElement.getAttribute('data-theme')).toBe('dark')

      window.localStorage.setItem('mao:design', 'console')
      window.localStorage.setItem('mao:theme', 'system')
      osDark = true
      primeDocumentAppearance()
      expect(document.documentElement.getAttribute('data-design')).toBe('console')
      expect(document.documentElement.getAttribute('data-theme')).toBe('dark')

      window.localStorage.setItem('mao:theme', 'light')
      primeDocumentAppearance()
      expect(document.documentElement.getAttribute('data-design')).toBe('console')
      expect(document.documentElement.getAttribute('data-theme')).toBeNull()
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })

  it('applies cached design and theme synchronously on initial commit before IPC reads settle, then reconciles with store', async () => {
    window.localStorage.setItem('mao:design', 'crimson')
    window.localStorage.setItem('mao:theme', 'dark')

    const initialDesign = deferred<DesignId>()
    const initialTheme = deferred<ThemePreference>()
    const stub = createElectronApiStub([ONE])
    stub.getDesign.mockImplementation(() => initialDesign.promise)
    stub.getTheme.mockImplementation(() => initialTheme.promise)

    render(
      <StrictMode>
        <App />
      </StrictMode>,
    )

    expect(document.documentElement.getAttribute('data-design')).toBe('crimson')
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')

    await projectHeading(ONE)
    expect(document.documentElement.getAttribute('data-design')).toBe('crimson')
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')

    await act(async () => {
      initialDesign.resolve('console')
      initialTheme.resolve('light')
      await Promise.all([initialDesign.promise, initialTheme.promise])
    })

    expect(document.documentElement.getAttribute('data-design')).toBe('console')
    expect(document.documentElement.getAttribute('data-theme')).toBeNull()
    expect(window.localStorage.getItem('mao:design')).toBe('console')
    expect(window.localStorage.getItem('mao:theme')).toBe('light')
  })

  it('ignores late initial mount reads after the operator already chose a design or theme', async () => {
    const initialDesign = deferred<DesignId>()
    const initialTheme = deferred<ThemePreference>()
    const user = userEvent.setup()
    const stub = createElectronApiStub([ONE])
    stub.getDesign.mockImplementation(() => initialDesign.promise)
    stub.getTheme.mockImplementation(() => initialTheme.promise)

    render(
      <StrictMode>
        <App />
      </StrictMode>,
    )
    await projectHeading(ONE)

    await user.click(globalSettingsNav())
    await user.click(screen.getByRole('button', { name: /Crimson Signal/ }))
    await user.click(screen.getByRole('button', { name: 'Light' }))
    expect(document.documentElement.getAttribute('data-design')).toBe('crimson')
    expect(document.documentElement.getAttribute('data-theme')).toBeNull()
    expect(screen.getByRole('button', { name: 'Light' })).toHaveClass('active')

    await act(async () => {
      initialDesign.resolve('console')
      initialTheme.resolve('dark')
      await Promise.all([initialDesign.promise, initialTheme.promise])
    })

    expect(document.documentElement.getAttribute('data-design')).toBe('crimson')
    expect(screen.getByRole('button', { name: /Crimson Signal/ })).toHaveAttribute('aria-pressed', 'true')
    expect(document.documentElement.getAttribute('data-theme')).toBeNull()
    expect(screen.getByRole('button', { name: 'Light' })).toHaveClass('active')
  })

  it('ignores late initial mount read rejections after the operator already chose a design or theme', async () => {
    const initialDesign = deferred<DesignId>()
    const initialTheme = deferred<ThemePreference>()
    const user = userEvent.setup()
    const stub = createElectronApiStub([ONE])
    stub.getDesign.mockImplementation(() => initialDesign.promise)
    stub.getTheme.mockImplementation(() => initialTheme.promise)

    render(
      <StrictMode>
        <App />
      </StrictMode>,
    )
    await projectHeading(ONE)

    await user.click(globalSettingsNav())
    await user.click(screen.getByRole('button', { name: /Crimson Signal/ }))
    await user.click(screen.getByRole('button', { name: 'Light' }))
    expect(document.documentElement.getAttribute('data-design')).toBe('crimson')
    expect(document.documentElement.getAttribute('data-theme')).toBeNull()
    expect(screen.getByRole('button', { name: 'Light' })).toHaveClass('active')

    await act(async () => {
      initialDesign.reject(new Error('Late design read failed'))
      initialTheme.reject(new Error('Late theme read failed'))
      await Promise.allSettled([initialDesign.promise, initialTheme.promise])
    })

    expect(document.documentElement.getAttribute('data-design')).toBe('crimson')
    expect(screen.getByRole('button', { name: /Crimson Signal/ })).toHaveAttribute('aria-pressed', 'true')
    expect(document.documentElement.getAttribute('data-theme')).toBeNull()
    expect(screen.getByRole('button', { name: 'Light' })).toHaveClass('active')
    expect(screen.queryByRole('alert')).toBeNull()

    // Late mount rejections must not reset lastConfirmedDesign/lastConfirmedTheme back to defaults.
    stub.setDesign.mockRejectedValueOnce(new Error('Cannot write design: EIO'))
    stub.getDesign.mockRejectedValueOnce(new Error('Cannot read design: EIO'))
    await user.click(screen.getByRole('button', { name: /Developer Console/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot write design: EIO')
    expect(document.documentElement.getAttribute('data-design')).toBe('crimson')

    stub.setTheme.mockRejectedValueOnce(new Error('Cannot write theme: EIO'))
    stub.getTheme.mockRejectedValueOnce(new Error('Cannot read theme: EIO'))
    await user.click(screen.getByRole('button', { name: 'Dark' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot write theme: EIO')
    expect(document.documentElement.getAttribute('data-theme')).toBeNull()
    expect(screen.getByRole('button', { name: 'Light' })).toHaveClass('active')
  })

  it('clears an invalid stored design problem from Sidebar once setDesign heals the store', async () => {
    const invalidDesignProblem = storedValueProblem('design', 'value', 'Invalid design')
    const { stub, user } = await renderApp([ONE], [invalidDesignProblem])

    expect(await screen.findByText('Stored settings could not be read')).toBeInTheDocument()
    expect(screen.getByText('Invalid design')).toBeInTheDocument()

    await user.click(globalSettingsNav())

    // A failed write leaves the invalid value in place, so the sidebar warning remains.
    stub.setDesign.mockRejectedValueOnce(new Error('Cannot write design: EACCES'))
    await user.click(screen.getByRole('button', { name: /Crimson Signal/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot write design: EACCES')
    expect(screen.getByText('Stored settings could not be read')).toBeInTheDocument()

    // Once setDesign succeeds and storeProblems reports [], refreshStoreProblems() clears the card.
    stub.setDesign.mockImplementationOnce(async () => {
      stub.setStoreProblems([])
    })
    await user.click(screen.getByRole('button', { name: /Crimson Signal/ }))

    await waitFor(() => expect(screen.queryByText('Stored settings could not be read')).toBeNull())
    expect(screen.queryByText('Invalid design')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('switches immediately across Crimson Signal, Developer Console, and back to Classic', async () => {
    const { stub, user } = await renderApp([ONE])

    await user.click(globalSettingsNav())
    expect(document.documentElement.getAttribute('data-design')).toBe('classic')

    await user.click(screen.getByRole('button', { name: /Crimson Signal/ }))
    expect(document.documentElement.getAttribute('data-design')).toBe('crimson')
    expect(stub.setDesign).toHaveBeenLastCalledWith('crimson')

    await user.click(screen.getByRole('button', { name: /Developer Console/ }))
    expect(document.documentElement.getAttribute('data-design')).toBe('console')
    expect(stub.setDesign).toHaveBeenLastCalledWith('console')

    await user.click(screen.getByRole('button', { name: /Classic/ }))
    expect(document.documentElement.getAttribute('data-design')).toBe('classic')
    expect(stub.setDesign).toHaveBeenLastCalledWith('classic')
  })

  it('keeps design and color mode orthogonal across light, dark, and live system media changes', async () => {
    const originalMatchMedia = window.matchMedia
    let osDark = false
    const listeners = new Set<() => void>()
    window.matchMedia = (query: string): MediaQueryList => ({
      get matches() {
        return osDark
      },
      media: query,
      onchange: null,
      addEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
        if (typeof cb === 'function') listeners.add(cb as () => void)
      },
      removeEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
        if (typeof cb === 'function') listeners.delete(cb as () => void)
      },
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })

    try {
      const { user } = await renderApp([ONE])
      await user.click(globalSettingsNav())

      await user.click(screen.getByRole('button', { name: /Crimson Signal/ }))
      expect(document.documentElement.getAttribute('data-design')).toBe('crimson')
      expect(document.documentElement.getAttribute('data-theme')).toBeNull()

      await user.click(screen.getByRole('button', { name: 'Dark' }))
      expect(document.documentElement.getAttribute('data-design')).toBe('crimson')
      expect(document.documentElement.getAttribute('data-theme')).toBe('dark')

      await user.click(screen.getByRole('button', { name: /Developer Console/ }))
      expect(document.documentElement.getAttribute('data-design')).toBe('console')
      expect(document.documentElement.getAttribute('data-theme')).toBe('dark')

      await user.click(screen.getByRole('button', { name: 'Light' }))
      expect(document.documentElement.getAttribute('data-design')).toBe('console')
      expect(document.documentElement.getAttribute('data-theme')).toBeNull()

      await user.click(screen.getByRole('button', { name: 'System' }))
      expect(document.documentElement.getAttribute('data-design')).toBe('console')
      expect(document.documentElement.getAttribute('data-theme')).toBeNull()

      act(() => {
        osDark = true
        listeners.forEach((cb) => cb())
      })
      expect(document.documentElement.getAttribute('data-design')).toBe('console')
      expect(document.documentElement.getAttribute('data-theme')).toBe('dark')

      act(() => {
        osDark = false
        listeners.forEach((cb) => cb())
      })
      expect(document.documentElement.getAttribute('data-design')).toBe('console')
      expect(document.documentElement.getAttribute('data-theme')).toBeNull()
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })

  it('preserves unsaved GlobalSettings inputs, keeps the selected repo, and triggers zero mutation channels', async () => {
    const { stub, user } = await renderApp([ONE, TWO])
    await user.click(sidebarProject(TWO))
    await projectHeading(TWO)

    await user.click(globalSettingsNav())
    expect(sidebarProject(TWO)).toHaveAttribute('data-selected', 'true')
    expect(sidebarProject(ONE)).not.toHaveAttribute('data-selected')

    await user.type(tokenField(), 'ghp_unsaved_token')
    await user.click(screen.getByRole('button', { name: '+ Add provider' }))
    await user.type(screen.getByPlaceholderText('Name'), 'Unsaved Agent')

    await user.click(screen.getByRole('button', { name: /Crimson Signal/ }))
    await user.click(screen.getByRole('button', { name: /Developer Console/ }))
    await user.click(screen.getByRole('button', { name: /Classic/ }))

    // Verify selected project identity and unsaved form state while STILL in Global settings, before
    // clicking back into the project view.
    expect(sidebarProject(TWO)).toHaveAttribute('data-selected', 'true')
    expect(sidebarProject(ONE)).not.toHaveAttribute('data-selected')
    expect(tokenField()).toHaveValue('ghp_unsaved_token')
    expect(screen.getByDisplayValue('Unsaved Agent')).toBeInTheDocument()

    expect(stub.setRepos).not.toHaveBeenCalled()
    expect(stub.api.github.refreshRepo).not.toHaveBeenCalled()
    expect(stub.api.github.setToken).not.toHaveBeenCalled()
    expect(stub.api.ai.save).not.toHaveBeenCalled()
    expect(stub.api.workflow.enqueue).not.toHaveBeenCalled()
    expect(stub.api.workflow.enqueueFromIssue).not.toHaveBeenCalled()
    expect(stub.api.workflow.retry).not.toHaveBeenCalled()
    expect(stub.api.workflow.advance).not.toHaveBeenCalled()
    expect(stub.api.workflow.setAutoAdvance).not.toHaveBeenCalled()
    expect(stub.api.workflow.clearCompleted).not.toHaveBeenCalled()

    await user.click(sidebarProject(TWO))
    expect(await projectHeading(TWO)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Board' })).toHaveClass('active')
    expect(screen.getByRole('button', { name: 'Queue' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Settings' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Queue' }))
    expect(screen.getByRole('button', { name: 'Queue' })).toHaveClass('active')
  })

  it('rolls back setDesign via re-read when available, falls back to lastConfirmedDesign on double failure, and clears alert on recovery', async () => {
    const { stub, user } = await renderApp([ONE])
    await user.click(globalSettingsNav())
    await waitFor(() => expect(stub.getDesign).toHaveBeenCalled())

    const classicBtn = screen.getByRole('button', { name: /Classic/ })
    const crimsonBtn = screen.getByRole('button', { name: /Crimson Signal/ })
    const consoleBtn = screen.getByRole('button', { name: /Developer Console/ })

    // Re-read answers a value distinct from previous ('classic') to prove the authoritative read ran.
    stub.setDesign.mockRejectedValueOnce(
      new Error("Error invoking remote method 'ui:setDesign': Error: Cannot write config.json: EACCES"),
    )
    stub.getDesign.mockResolvedValueOnce('console')
    await user.click(crimsonBtn)

    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot write config.json: EACCES')
    expect(screen.getByRole('alert').textContent).not.toContain('Error invoking remote method')
    expect(document.documentElement.getAttribute('data-design')).toBe('console')
    expect(window.localStorage.getItem('mao:design')).toBe('console')
    expect(consoleBtn).toHaveAttribute('aria-pressed', 'true')
    expect(crimsonBtn).toHaveAttribute('aria-pressed', 'false')
    expect(classicBtn).toHaveAttribute('aria-pressed', 'false')

    await user.click(classicBtn)
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(document.documentElement.getAttribute('data-design')).toBe('classic')

    // Switch cleanly to 'console' (not DEFAULT_DESIGN_ID) before staging a double failure,
    // proving fallback restores lastConfirmedDesign rather than blindly substituting 'classic'.
    await user.click(consoleBtn)
    expect(document.documentElement.getAttribute('data-design')).toBe('console')
    expect(window.localStorage.getItem('mao:design')).toBe('console')
    expect(consoleBtn).toHaveAttribute('aria-pressed', 'true')

    stub.setDesign.mockRejectedValueOnce(new Error('Cannot write config.json: EIO'))
    stub.getDesign.mockRejectedValueOnce(new Error('Cannot read config.json: EIO'))
    await user.click(crimsonBtn)

    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot write config.json: EIO')
    expect(document.documentElement.getAttribute('data-design')).toBe('console')
    expect(window.localStorage.getItem('mao:design')).toBe('console')
    expect(consoleBtn).toHaveAttribute('aria-pressed', 'true')
    expect(crimsonBtn).toHaveAttribute('aria-pressed', 'false')

    // Rollback getDesign returning an unknown preset normalizes to DEFAULT_DESIGN_ID ('classic').
    stub.setDesign.mockRejectedValueOnce(new Error('Cannot write config.json: EROFS'))
    stub.getDesign.mockResolvedValueOnce('bogus-preset' as never)
    await user.click(crimsonBtn)

    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot write config.json: EROFS')
    expect(document.documentElement.getAttribute('data-design')).toBe('classic')
    expect(classicBtn).toHaveAttribute('aria-pressed', 'true')
    expect(crimsonBtn).toHaveAttribute('aria-pressed', 'false')

    await user.click(crimsonBtn)
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(document.documentElement.getAttribute('data-design')).toBe('crimson')
    expect(crimsonBtn).toHaveAttribute('aria-pressed', 'true')
    expect(classicBtn).toHaveAttribute('aria-pressed', 'false')
  })

  it('ignores an older setDesign failure after a newer selection succeeds', async () => {
    const { stub, user } = await renderApp([ONE])
    await user.click(globalSettingsNav())
    await waitFor(() => expect(stub.getDesign).toHaveBeenCalled())

    const pendingFirst = deferred<void>()
    stub.setDesign.mockImplementationOnce(() => pendingFirst.promise)

    await user.click(screen.getByRole('button', { name: /Crimson Signal/ }))
    expect(document.documentElement.getAttribute('data-design')).toBe('crimson')

    const storeProblemsBeforeSecond = stub.storeProblems.mock.calls.length
    await user.click(screen.getByRole('button', { name: /Developer Console/ }))
    expect(document.documentElement.getAttribute('data-design')).toBe('console')
    await waitFor(() => expect(stub.storeProblems.mock.calls.length).toBeGreaterThan(storeProblemsBeforeSecond))

    const getDesignBeforeReject = stub.getDesign.mock.calls.length
    const storeProblemsBeforeReject = stub.storeProblems.mock.calls.length
    const rollbackRead = deferred<DesignId>()
    stub.getDesign.mockImplementationOnce(() => rollbackRead.promise)

    pendingFirst.reject(new Error('Stale design write failed'))
    await waitFor(() => expect(stub.getDesign.mock.calls.length).toBeGreaterThan(getDesignBeforeReject))
    await act(async () => {
      rollbackRead.resolve('classic')
      await rollbackRead.promise
    })
    await waitFor(() => expect(stub.storeProblems.mock.calls.length).toBeGreaterThan(storeProblemsBeforeReject))

    expect(document.documentElement.getAttribute('data-design')).toBe('console')
    expect(window.localStorage.getItem('mao:design')).toBe('console')
    expect(screen.getByRole('button', { name: /Developer Console/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('ignores out-of-order setDesign and setTheme settlements after newer selections already succeeded', async () => {
    const { stub, user } = await renderApp([ONE])
    await user.click(globalSettingsNav())
    await waitFor(() => expect(stub.getDesign).toHaveBeenCalled())
    await waitFor(() => expect(stub.getTheme).toHaveBeenCalled())

    const pendingDesign1 = deferred<void>()
    stub.setDesign.mockImplementationOnce(() => pendingDesign1.promise)
    await user.click(screen.getByRole('button', { name: /Crimson Signal/ }))
    await user.click(screen.getByRole('button', { name: /Developer Console/ }))
    await waitFor(() => expect(window.localStorage.getItem('mao:design')).toBe('console'))

    const pendingTheme1 = deferred<void>()
    stub.setTheme.mockImplementationOnce(() => pendingTheme1.promise)
    await user.click(screen.getByRole('button', { name: 'Dark' }))
    await user.click(screen.getByRole('button', { name: 'Light' }))
    await waitFor(() => expect(window.localStorage.getItem('mao:theme')).toBe('light'))

    // Older request 1 resolves AFTER request 2 already settled: must not clobber localStorage or lastConfirmed*.
    await act(async () => {
      pendingDesign1.resolve()
      pendingTheme1.resolve()
      await Promise.all([pendingDesign1.promise, pendingTheme1.promise])
    })

    expect(document.documentElement.getAttribute('data-design')).toBe('console')
    expect(window.localStorage.getItem('mao:design')).toBe('console')
    expect(document.documentElement.getAttribute('data-theme')).toBeNull()
    expect(window.localStorage.getItem('mao:theme')).toBe('light')

    // Subsequent double failure must roll back to 'console' / 'light', NOT the stale 'crimson' / 'dark' settlement.
    stub.setDesign.mockRejectedValueOnce(new Error('Cannot write design: EIO'))
    stub.getDesign.mockRejectedValueOnce(new Error('Cannot read design: EIO'))
    await user.click(screen.getByRole('button', { name: /Classic/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot write design: EIO')
    expect(document.documentElement.getAttribute('data-design')).toBe('console')
    expect(window.localStorage.getItem('mao:design')).toBe('console')
    expect(screen.getByRole('button', { name: /Developer Console/ })).toHaveAttribute('aria-pressed', 'true')

    stub.setTheme.mockRejectedValueOnce(new Error('Cannot write theme: EIO'))
    stub.getTheme.mockRejectedValueOnce(new Error('Cannot read theme: EIO'))
    await user.click(screen.getByRole('button', { name: 'Dark' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot write theme: EIO')
    expect(document.documentElement.getAttribute('data-theme')).toBeNull()
    expect(window.localStorage.getItem('mao:theme')).toBe('light')
    expect(screen.getByRole('button', { name: 'Light' })).toHaveClass('active')
  })

  it('surfaces in-flight setDesign and setTheme failures after leaving Global settings and clears via Dismiss or navigation', async () => {
    const { stub, user } = await renderApp([ONE, TWO])
    await user.click(globalSettingsNav())

    const pendingSave = deferred<void>()
    stub.setDesign.mockImplementationOnce(() => pendingSave.promise)

    await user.click(screen.getByRole('button', { name: /Crimson Signal/ }))
    await user.click(sidebarProject(ONE))
    await projectHeading(ONE)

    pendingSave.reject(new Error('Cannot write config.json: EROFS'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot write config.json: EROFS')
    expect(document.documentElement.getAttribute('data-design')).toBe('classic')

    // Dismiss button clears the project-view alert in place without navigating away.
    await user.click(screen.getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())

    // Navigating back to Global settings also clears a pending project-view design error.
    await user.click(globalSettingsNav())
    const pendingSecondSave = deferred<void>()
    stub.setDesign.mockImplementationOnce(() => pendingSecondSave.promise)
    await user.click(screen.getByRole('button', { name: /Crimson Signal/ }))
    await user.click(sidebarProject(ONE))
    await projectHeading(ONE)
    pendingSecondSave.reject(new Error('Cannot write config.json: EROFS'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot write config.json: EROFS')

    await user.click(globalSettingsNav())
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByRole('heading', { name: 'Global settings' })).toBeInTheDocument()

    // Explicit tab and project switches also clear stale appearance errors.
    const pendingThirdSave = deferred<void>()
    stub.setDesign.mockImplementationOnce(() => pendingThirdSave.promise)
    await user.click(screen.getByRole('button', { name: /Crimson Signal/ }))
    await user.click(sidebarProject(ONE))
    await projectHeading(ONE)
    pendingThirdSave.reject(new Error('Cannot write config.json: EROFS'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot write config.json: EROFS')

    await user.click(screen.getByRole('button', { name: 'Queue' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())

    // In-flight setTheme failure after leaving Global settings surfaces on project view and clears via Dismiss/navigation.
    await user.click(globalSettingsNav())
    const pendingThemeSave = deferred<void>()
    stub.setTheme.mockImplementationOnce(() => pendingThemeSave.promise)
    await user.click(screen.getByRole('button', { name: 'Dark' }))
    await user.click(sidebarProject(ONE))
    await projectHeading(ONE)

    pendingThemeSave.reject(
      new Error("Error invoking remote method 'ui:setTheme': Error: Cannot write theme: EROFS"),
    )
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot write theme: EROFS')
    expect(document.documentElement.getAttribute('data-theme')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())

    await user.click(globalSettingsNav())
    const pendingSecondThemeSave = deferred<void>()
    stub.setTheme.mockImplementationOnce(() => pendingSecondThemeSave.promise)
    await user.click(screen.getByRole('button', { name: 'Dark' }))
    await user.click(sidebarProject(ONE))
    await projectHeading(ONE)
    pendingSecondThemeSave.reject(new Error('Cannot write theme: EROFS'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot write theme: EROFS')

    await user.click(sidebarProject(TWO))
    await projectHeading(TWO)
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('rolls back setTheme via re-read, falls back to lastConfirmedTheme on double failure, ignores stale failure, and keeps designError independent', async () => {
    const { stub, user } = await renderApp([ONE])
    await user.click(globalSettingsNav())
    await waitFor(() => expect(stub.getTheme).toHaveBeenCalled())

    // Re-read answers 'dark' (distinct from initial 'system').
    stub.setTheme.mockRejectedValueOnce(new Error('Cannot write theme: EACCES'))
    stub.getTheme.mockResolvedValueOnce('dark')
    await user.click(screen.getByRole('button', { name: 'Light' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot write theme: EACCES')
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect(screen.getByRole('button', { name: 'Dark' })).toHaveClass('active')

    await user.click(screen.getByRole('button', { name: 'System' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(document.documentElement.getAttribute('data-theme')).toBeNull()
    expect(screen.getByRole('button', { name: 'System' })).toHaveClass('active')

    // Switch cleanly to 'dark' (not 'system') before staging a double failure,
    // proving fallback restores lastConfirmedTheme ('dark') rather than 'system'.
    await user.click(screen.getByRole('button', { name: 'Dark' }))
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect(screen.getByRole('button', { name: 'Dark' })).toHaveClass('active')

    stub.setTheme.mockRejectedValueOnce(new Error('Cannot write theme: EIO'))
    stub.getTheme.mockRejectedValueOnce(new Error('Cannot read theme: EIO'))
    await user.click(screen.getByRole('button', { name: 'Light' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot write theme: EIO')
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect(screen.getByRole('button', { name: 'Dark' })).toHaveClass('active')

    // Overlapping double-failure race: first write ('system') is in flight and fails, second ('light')
    // also fails alongside getTheme rejection; must roll back to lastConfirmedTheme ('dark'), NOT
    // the unpersisted optimistic pick ('system').
    const pendingFirstTheme = deferred<void>()
    stub.setTheme.mockImplementationOnce(() => pendingFirstTheme.promise)
    await user.click(screen.getByRole('button', { name: 'System' }))
    expect(document.documentElement.getAttribute('data-theme')).toBeNull()

    const pendingSecondTheme = deferred<void>()
    stub.setTheme.mockImplementationOnce(() => pendingSecondTheme.promise)
    await user.click(screen.getByRole('button', { name: 'Light' }))
    expect(document.documentElement.getAttribute('data-theme')).toBeNull()

    const getThemeBeforeFirstReject = stub.getTheme.mock.calls.length
    stub.getTheme.mockRejectedValueOnce(new Error('Cannot read theme after first reject'))
    pendingFirstTheme.reject(new Error('First theme write failed'))
    await waitFor(() => expect(stub.getTheme.mock.calls.length).toBeGreaterThan(getThemeBeforeFirstReject))
    await act(async () => {})
    expect(screen.queryByRole('alert')).toBeNull()

    stub.getTheme.mockRejectedValueOnce(new Error('Cannot read theme after second reject'))
    pendingSecondTheme.reject(new Error('Second theme write failed'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Second theme write failed')
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect(screen.getByRole('button', { name: 'Dark' })).toHaveClass('active')

    await user.click(screen.getByRole('button', { name: 'Light' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(document.documentElement.getAttribute('data-theme')).toBeNull()
    expect(screen.getByRole('button', { name: 'Light' })).toHaveClass('active')
    expect(stub.setTheme).toHaveBeenLastCalledWith('light')

    // Overlapping failure race: older failed setTheme must not overwrite newer Light selection.
    const pendingTheme = deferred<void>()
    stub.setTheme.mockImplementationOnce(() => pendingTheme.promise)
    await user.click(screen.getByRole('button', { name: 'Dark' }))
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')

    await user.click(screen.getByRole('button', { name: 'Light' }))
    expect(document.documentElement.getAttribute('data-theme')).toBeNull()

    const getThemeBeforeReject = stub.getTheme.mock.calls.length
    const rollbackRead = deferred<ThemePreference>()
    stub.getTheme.mockImplementationOnce(() => rollbackRead.promise)

    pendingTheme.reject(new Error('Stale theme write failed'))
    await waitFor(() => expect(stub.getTheme.mock.calls.length).toBeGreaterThan(getThemeBeforeReject))
    await act(async () => {
      rollbackRead.resolve('dark')
      await rollbackRead.promise
    })

    expect(document.documentElement.getAttribute('data-theme')).toBeNull()
    expect(screen.getByRole('button', { name: 'Light' })).toHaveClass('active')
    expect(screen.queryByRole('alert')).toBeNull()

    // Axis error independence: theme actions/failures must not wipe an active designError until design succeeds.
    stub.setDesign.mockRejectedValueOnce(new Error('Design write failed'))
    await user.click(screen.getByRole('button', { name: /Crimson Signal/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Design write failed')

    await user.click(screen.getByRole('button', { name: 'Dark' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Design write failed')

    stub.setTheme.mockRejectedValueOnce(new Error('Theme write failed'))
    await user.click(screen.getByRole('button', { name: 'Light' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Design write failed Theme write failed')

    await user.click(screen.getByRole('button', { name: /Crimson Signal/ }))
    await waitFor(() => {
      const alert = screen.getByRole('alert')
      expect(alert).toHaveTextContent('Theme write failed')
      expect(alert).not.toHaveTextContent('Design write failed')
    })

    await user.click(screen.getByRole('button', { name: 'Light' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())

    // GlobalSettings Dismiss button invokes App's onDismissAppearanceError and clears both axes.
    stub.setDesign.mockRejectedValueOnce(new Error('Design write failed'))
    await user.click(screen.getByRole('button', { name: /Classic/ }))
    stub.setTheme.mockRejectedValueOnce(new Error('Theme write failed'))
    await user.click(screen.getByRole('button', { name: 'Dark' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Design write failed Theme write failed')

    await user.click(screen.getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('bootstraps via src/main.tsx by priming cached appearance before createRoot and reconciling once IPC resolves', async () => {
    const rootEl = document.createElement('div')
    rootEl.id = 'root'
    document.body.appendChild(rootEl)

    const hadElectronApi = Object.prototype.hasOwnProperty.call(window, 'electronAPI')
    const previousElectronApi = window.electronAPI
    let createdRoot: { unmount: () => void } | undefined
    let createRootSpy: { mockRestore: () => void } | undefined
    let freshElectronApi: typeof import('./electron-api') | undefined
    let designAtCreateRoot: string | null = null
    let themeAtCreateRoot: string | null = null

    try {
      window.localStorage.setItem('mao:design', 'crimson')
      window.localStorage.setItem('mao:theme', 'dark')

      const initialDesign = deferred<DesignId>()
      const initialTheme = deferred<ThemePreference>()
      const user = userEvent.setup()
      const stub = createElectronApiStub([ONE])
      stub.getDesign.mockImplementation(() => initialDesign.promise)
      stub.getTheme.mockImplementation(() => initialTheme.promise)
      window.electronAPI = stub.api

      vi.resetModules()
      const reactDomClient = await import('react-dom/client')
      freshElectronApi = await import('./electron-api')
      const realCreateRoot = reactDomClient.default.createRoot
      createRootSpy = vi.spyOn(reactDomClient.default, 'createRoot').mockImplementation((...args) => {
        designAtCreateRoot = document.documentElement.getAttribute('data-design')
        themeAtCreateRoot = document.documentElement.getAttribute('data-theme')
        const root = realCreateRoot(...args)
        createdRoot = root
        return root
      })

      await act(async () => {
        await import('./main')
      })

      expect(createRootSpy).toHaveBeenCalledWith(rootEl)
      expect(designAtCreateRoot).toBe('crimson')
      expect(themeAtCreateRoot).toBe('dark')
      expect(document.documentElement.getAttribute('data-design')).toBe('crimson')
      expect(document.documentElement.getAttribute('data-theme')).toBe('dark')

      const initialHeading = await projectHeading(ONE)
      expect(rootEl.contains(initialHeading)).toBe(true)

      await act(async () => {
        initialDesign.resolve('console')
        initialTheme.resolve('light')
        await Promise.all([initialDesign.promise, initialTheme.promise])
      })

      expect(document.documentElement.getAttribute('data-design')).toBe('console')
      expect(document.documentElement.getAttribute('data-theme')).toBeNull()
      expect(window.localStorage.getItem('mao:design')).toBe('console')
      expect(window.localStorage.getItem('mao:theme')).toBe('light')
      expect(rootEl.contains(await projectHeading(ONE))).toBe(true)

      await user.click(globalSettingsNav())
      expect(screen.getByRole('button', { name: /Developer Console/ })).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByRole('button', { name: 'Light' })).toHaveClass('active')
    } finally {
      if (createdRoot) {
        await act(async () => {
          createdRoot!.unmount()
        })
      }
      createRootSpy?.mockRestore()
      freshElectronApi?.setElectronApi(null)
      rootEl.remove()
      if (hadElectronApi) {
        window.electronAPI = previousElectronApi
      } else {
        Reflect.deleteProperty(window, 'electronAPI')
      }
      vi.resetModules()
    }
  })
})

describe('App UI language', () => {
  /** jsdom reports en-US. A test about the OS's own languages replaces the getter for its duration. */
  function preferOsLanguages(languages: string[]) {
    return vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(languages)
  }

  function mountApp() {
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    )
  }

  const menu = (language: 'en' | 'ko') => screen.getByRole('combobox', { name: MESSAGES[language].language.label })

  const updatedAt = '2026-03-04T05:06:07Z'
  /** A board card with a date on it — the 4th of March, which month-first and day-first orders tell apart. */
  const datedTask: GithubTask = {
    id: 1,
    number: 7,
    title: 'Translate the board',
    type: 'issue',
    state: 'open',
    url: 'https://github.com/acme/one/issues/7',
    updatedAt,
    urgent: false,
    labels: [],
    body: '',
  }

  it('renders in the stored language once it arrives, and labels the document with it', async () => {
    const stub = createElectronApiStub([ONE])
    stub.getLanguage.mockResolvedValue('ko')
    mountApp()

    // The first paint follows the OS (English under jsdom); the stored choice replaces it.
    expect(await screen.findByRole('button', { name: MESSAGES.ko.app.tabs.board })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: MESSAGES.en.app.tabs.board })).toBeNull()
    expect(menu('ko')).toHaveValue('ko')
    expect(document.documentElement.lang).toBe('ko')
  })

  it('switches every component from the sidebar menu at once, without a restart, and saves the choice', async () => {
    const stub = createElectronApiStub([ONE])
    const user = userEvent.setup()
    mountApp()
    await screen.findByRole('button', { name: MESSAGES.en.app.tabs.board })
    expect(document.documentElement.lang).toBe('en')

    await user.selectOptions(menu('en'), LANGUAGE_NAMES.ko)

    // App's own tabs, the sidebar around them and the board below them: three components, one prop.
    expect(await screen.findByRole('button', { name: MESSAGES.ko.app.tabs.board })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: MESSAGES.ko.sidebar.globalSettings })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: MESSAGES.ko.kanbanBoard.heading })).toBeInTheDocument()
    expect(document.documentElement.lang).toBe('ko')
    expect(stub.setLanguage).toHaveBeenLastCalledWith('ko')

    // And back from a menu now labelled in Korean: its options still name each language in itself.
    await user.selectOptions(menu('ko'), LANGUAGE_NAMES.en)

    expect(await screen.findByRole('button', { name: MESSAGES.en.app.tabs.board })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: MESSAGES.en.kanbanBoard.heading })).toBeInTheDocument()
    expect(document.documentElement.lang).toBe('en')
    expect(stub.setLanguage).toHaveBeenLastCalledWith('en')
  })

  it('switches from Global settings too, sharing one choice with the sidebar menu', async () => {
    const stub = createElectronApiStub([ONE])
    const user = userEvent.setup()
    mountApp()

    await user.click(await screen.findByRole('button', { name: MESSAGES.en.sidebar.globalSettings }))
    const group = screen.getByRole('group', { name: MESSAGES.en.language.label })
    await user.click(within(group).getByRole('button', { name: LANGUAGE_NAMES.ko }))

    expect(await screen.findByRole('heading', { name: MESSAGES.ko.globalSettings.heading })).toBeInTheDocument()
    expect(menu('ko')).toHaveValue('ko')
    expect(stub.setLanguage).toHaveBeenLastCalledWith('ko')
  })

  it('follows the OS for system, and the menu says which language that is', async () => {
    const spy = preferOsLanguages(['ko-KR', 'en-US'])
    try {
      createElectronApiStub([ONE])
      mountApp()

      expect(await screen.findByRole('button', { name: MESSAGES.ko.app.tabs.board })).toBeInTheDocument()
      expect(menu('ko')).toHaveValue('system')
      expect(within(menu('ko')).getByRole('option', { selected: true })).toHaveTextContent(
        MESSAGES.ko.language.systemResolved(LANGUAGE_NAMES.ko),
      )
      expect(document.documentElement.lang).toBe('ko')
    } finally {
      spy.mockRestore()
    }
  })

  it('reads a stored value no picker can show as system rather than trusting it', async () => {
    const stub = createElectronApiStub([ONE])
    // Deferred, so the assertions run after the answer has been applied. The rendered language looks the
    // same either way, and so does the sidebar menu — React selects a `<select>`'s first option, which is
    // 'system', when no option matches — so the witness is Global settings' toggles: an untrusted "fr"
    // leaves "System" pressed, a trusted one leaves nothing pressed.
    let answer!: (value: unknown) => void
    stub.getLanguage.mockImplementation(() => new Promise((resolve) => (answer = resolve)) as never)
    const user = userEvent.setup()
    mountApp()
    await user.click(await screen.findByRole('button', { name: MESSAGES.en.sidebar.globalSettings }))

    await act(async () => answer('fr'))

    const group = screen.getByRole('group', { name: MESSAGES.en.language.label })
    const system = MESSAGES.en.language.systemResolved(LANGUAGE_NAMES.en)
    expect(within(group).getByRole('button', { name: system })).toHaveAttribute('aria-pressed', 'true')
    expect(document.documentElement.lang).toBe('en')
  })

  it('formats dates in the chosen language', async () => {
    // Both directions, because the process's own default locale decides what an argument-less
    // `toLocaleString()` prints: on a Korean machine only the English render can tell them apart, on
    // an English one only the Korean render can.
    for (const [language, other] of [
      ['en', 'ko'],
      ['ko', 'en'],
    ] as const) {
      cleanup()
      const stub = createElectronApiStub([ONE])
      stub.fetchTasks.mockResolvedValue([datedTask])
      stub.getLanguage.mockResolvedValue(language)
      mountApp()

      expect(await screen.findByText(new Date(updatedAt).toLocaleString(language)), language).toBeInTheDocument()
      expect(screen.queryByText(new Date(updatedAt).toLocaleString(other)), language).toBeNull()
    }
  })

  it('keeps the OS’s own regional date format for the language on screen', async () => {
    // A bare 'en' formats month-first, the US way, where the argument-less `toLocaleString()` this replaced
    // followed the OS. A UK operator would read 4 March as 3 April. Korean has no regional tag in this OS
    // list, so it still formats the plain Korean way.
    const spy = preferOsLanguages(['en-GB', 'ja-JP'])
    try {
      for (const [language, locales] of [
        ['en', ['en-GB']],
        ['ko', ['ko']],
      ] as const) {
        cleanup()
        const stub = createElectronApiStub([ONE])
        stub.fetchTasks.mockResolvedValue([datedTask])
        stub.getLanguage.mockResolvedValue(language)
        mountApp()

        expect(await screen.findByText(new Date(updatedAt).toLocaleString([...locales])), language).toBeInTheDocument()
      }
      expect(new Date(updatedAt).toLocaleString('en-GB')).not.toBe(new Date(updatedAt).toLocaleString('en'))
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps a pick made while the stored language was still loading', async () => {
    // Main answers IPC in order, so a read sent at mount carries the value from before a pick made while
    // it was in flight. Applying it would snap the window back while the store holds the new choice.
    const stub = createElectronApiStub([ONE])
    let answer!: (value: unknown) => void
    stub.getLanguage.mockImplementation(() => new Promise((resolve) => (answer = resolve)) as never)
    const user = userEvent.setup()
    mountApp()
    await screen.findByRole('button', { name: MESSAGES.en.app.tabs.board })

    await user.selectOptions(menu('en'), LANGUAGE_NAMES.ko)
    await screen.findByRole('button', { name: MESSAGES.ko.app.tabs.board })
    await act(async () => answer('en'))

    expect(screen.getByRole('button', { name: MESSAGES.ko.app.tabs.board })).toBeInTheDocument()
    expect(menu('ko')).toHaveValue('ko')
  })

  // Every outcome App words itself, from both actions — one re-worded kind would leave the other nine free
  // to regress to a plain Error, which freezes the card in the language of the click.
  it.each([
    ['recover', 'restart-required', (m: Messages) => m.app.queueOutcome.restartRequired],
    ['recover', 'superseded', (m: Messages) => m.app.queueOutcome.recover.superseded],
    ['recover', 'write-failed', (m: Messages) => m.app.queueOutcome.recover.writeFailed],
    ['recover', 'invalid-replacement', (m: Messages) => m.app.queueOutcome.recover.invalidReplacement],
    ['recover', 'already-readable', (m: Messages) => m.app.queueOutcome.recover.alreadyReadable],
    ['resave', 'already-readable', (m: Messages) => m.app.queueOutcome.resave.alreadyReadable],
    ['resave', 'superseded', (m: Messages) => m.app.queueOutcome.resave.superseded],
    ['resave', 'restart-required', (m: Messages) => m.app.queueOutcome.restartRequired],
    ['resave', 'write-failed', (m: Messages) => m.app.queueOutcome.resave.writeFailed],
    ['resave', 'invalid-replacement', (m: Messages) => m.app.queueOutcome.resave.invalidReplacement],
  ] as const)('re-words the %s “%s” result already on screen when the language changes', async (action, kind, word) => {
    const user = userEvent.setup()
    const outcome = { kind } as QueueRecoveryOutcome
    if (action === 'recover') {
      // Halted at boot: the stub latches on a seeded `workflowTasks` problem.
      const stub = createElectronApiStub([], [UNUSABLE_QUEUE])
      stub.confirmQueueRecovery.mockResolvedValue(outcome)
      mountApp()
      await user.click(await screen.findByRole('button', { name: MESSAGES.en.sidebar.queue.recoverReadableTasks }))
      await user.click(screen.getByRole('button', { name: MESSAGES.en.sidebar.queue.confirmRecovery }))
    } else {
      // Broken after a clean start: not latched, so the card offers the live-session save.
      const stub = createElectronApiStub([], [UNUSABLE_QUEUE_LATE])
      stub.recoveryRequired.mockResolvedValue({
        required: false,
        reason: undefined,
        restartRequired: false,
        persistenceBroken: false,
      })
      stub.resaveQueue.mockResolvedValue(outcome)
      mountApp()
      await user.click(await screen.findByRole('button', { name: MESSAGES.en.sidebar.queue.saveSessionQueue }))
    }
    expect(await screen.findByText(word(MESSAGES.en))).toBeInTheDocument()

    await user.selectOptions(menu('en'), LANGUAGE_NAMES.ko)

    expect(await screen.findByText(word(MESSAGES.ko))).toBeInTheDocument()
    expect(screen.queryByText(word(MESSAGES.en))).toBeNull()
  })

  it('shows core’s own reason for a queue result as it came, in either language', async () => {
    const reason = 'could not read the config file'
    const user = userEvent.setup()
    const stub = createElectronApiStub([], [UNUSABLE_QUEUE_LATE])
    stub.recoveryRequired.mockResolvedValue({
      required: false,
      reason: undefined,
      restartRequired: false,
      persistenceBroken: false,
    })
    stub.resaveQueue.mockResolvedValue({ kind: 'unverified', reason })
    mountApp()
    await user.click(await screen.findByRole('button', { name: MESSAGES.en.sidebar.queue.saveSessionQueue }))
    expect(await screen.findByText(reason)).toBeInTheDocument()

    await user.selectOptions(menu('en'), LANGUAGE_NAMES.ko)

    // The card around it switched; the reason did not, because it is not MAO's to translate.
    expect(await screen.findByRole('button', { name: MESSAGES.ko.sidebar.queueResult.dismiss })).toBeInTheDocument()
    expect(screen.getByText(reason)).toBeInTheDocument()
  })

  it('falls back to the stored language when a pick is refused, and says why in the alert', async () => {
    const stub = createElectronApiStub([ONE])
    const reason = '[store] Refusing to write "language" to /data/config.json, because the file could not be read.'
    stub.setLanguage.mockRejectedValueOnce(
      new Error(`Error invoking remote method 'ui:setLanguage': Error: ${reason}`),
    )
    const user = userEvent.setup()
    mountApp()
    await screen.findByRole('button', { name: MESSAGES.en.app.tabs.board })
    const problemReads = stub.storeProblems.mock.calls.length

    await user.selectOptions(menu('en'), LANGUAGE_NAMES.ko)

    // The store still holds 'system' (English under jsdom). Keeping the refused Korean on screen would
    // look saved, and the next launch would quietly undo it.
    expect(await screen.findByRole('alert')).toHaveTextContent(MESSAGES.en.language.saveFailed(reason))
    expect(screen.getByRole('button', { name: MESSAGES.en.app.tabs.board })).toBeInTheDocument()
    expect(menu('en')).toHaveValue('system')
    expect(document.documentElement.lang).toBe('en')
    expect(window.localStorage.getItem('mao:language')).toBe('system')
    // A refusal usually means config.json just became unreadable: re-read the report now, not on the poll.
    await waitFor(() => expect(stub.storeProblems.mock.calls.length).toBeGreaterThan(problemReads))

    await user.click(within(screen.getByRole('alert')).getByRole('button', { name: MESSAGES.en.app.dismiss }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('reports a refused pick once, in Global settings’ own alert, while that pane is open', async () => {
    const stub = createElectronApiStub([ONE])
    const reason = '[store] Refusing to write "language"'
    stub.setLanguage.mockRejectedValueOnce(new Error(reason))
    const user = userEvent.setup()
    mountApp()
    await user.click(await screen.findByRole('button', { name: MESSAGES.en.sidebar.globalSettings }))

    const group = screen.getByRole('group', { name: MESSAGES.en.language.label })
    await user.click(within(group).getByRole('button', { name: LANGUAGE_NAMES.ko }))

    // One alert, not one per place the language can be picked from: a screen reader announces each.
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(1))
    expect(screen.getByRole('alert')).toHaveTextContent(MESSAGES.en.language.saveFailed(reason))
    expect(screen.getByRole('heading', { name: MESSAGES.en.globalSettings.heading })).toBeInTheDocument()

    const alert = screen.getByRole('alert')
    await user.click(within(alert).getByRole('button', { name: MESSAGES.en.globalSettings.dismiss }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('clears an earlier refusal as soon as the next pick starts', async () => {
    // Not when that pick settles: until then the old sentence would sit there re-worded into the language
    // just picked, describing a failure that pick has nothing to do with.
    const stub = createElectronApiStub([ONE])
    stub.setLanguage.mockRejectedValueOnce(new Error('[store] Refusing to write "language"'))
    let settle!: () => void
    const user = userEvent.setup()
    mountApp()
    await screen.findByRole('button', { name: MESSAGES.en.app.tabs.board })
    await user.selectOptions(menu('en'), LANGUAGE_NAMES.ko)
    await screen.findByRole('alert')

    stub.setLanguage.mockImplementationOnce(() => new Promise<void>((resolve) => (settle = resolve)))
    await user.selectOptions(menu('en'), LANGUAGE_NAMES.ko)

    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: MESSAGES.ko.app.tabs.board })).toBeInTheDocument()
    await act(async () => settle())
  })

  it('does not report an older refusal once a newer choice has been saved', async () => {
    const stub = createElectronApiStub([ONE])
    let refuseFirst!: (err: Error) => void
    stub.setLanguage.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => (refuseFirst = reject)))
    const user = userEvent.setup()
    mountApp()
    await screen.findByRole('button', { name: MESSAGES.en.app.tabs.board })

    await user.selectOptions(menu('en'), LANGUAGE_NAMES.ko) // still in flight
    await user.selectOptions(menu('ko'), LANGUAGE_NAMES.en) // saved
    await waitFor(() => expect(stub.setLanguage).toHaveBeenLastCalledWith('en'))
    await act(async () => refuseFirst(new Error('[store] Refusing to write "language"')))

    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: MESSAGES.en.app.tabs.board })).toBeInTheDocument()
    expect(menu('en')).toHaveValue('en')
  })

  it('follows System when the stored preference cannot be read, and says so', async () => {
    const stub = createElectronApiStub([ONE])
    const reason = '[store] /data/config.json could not be read at all.'
    stub.getLanguage.mockRejectedValue(
      new Error(`Error invoking remote method 'ui:getLanguage': Error: ${reason}`),
    )
    mountApp()

    expect(await screen.findByRole('alert')).toHaveTextContent(MESSAGES.en.language.loadFailed(reason))
    expect(menu('en')).toHaveValue('system')
    expect(window.localStorage.getItem('mao:language')).toBe('system')
  })

  it('paints the first frame in the cached language, then takes the store’s answer', async () => {
    window.localStorage.setItem('mao:language', 'ko')
    const stub = createElectronApiStub([ONE])
    let answer!: (value: unknown) => void
    stub.getLanguage.mockImplementation(() => new Promise((resolve) => (answer = resolve)) as never)
    mountApp()

    // Synchronously, before any IPC answer: a relaunch must not flash the OS's language first.
    expect(screen.getByRole('button', { name: MESSAGES.ko.sidebar.globalSettings })).toBeInTheDocument()
    expect(document.documentElement.lang).toBe('ko')

    // The cache is a convenience; the store decides, and the cache follows it.
    await waitFor(() => expect(stub.getLanguage).toHaveBeenCalled())
    await act(async () => answer('en'))

    expect(screen.getByRole('button', { name: MESSAGES.en.sidebar.globalSettings })).toBeInTheDocument()
    expect(document.documentElement.lang).toBe('en')
    expect(window.localStorage.getItem('mao:language')).toBe('en')
  })

  it('labels the document with the cached language before React mounts', () => {
    window.localStorage.setItem('mao:language', 'ko')
    primeDocumentAppearance()
    expect(document.documentElement.lang).toBe('ko')

    // 'system', and anything no picker can show, resolve against the OS — as App itself reads them.
    const spy = preferOsLanguages(['ko-KR', 'en-US'])
    try {
      window.localStorage.setItem('mao:language', 'system')
      document.documentElement.lang = 'en'
      primeDocumentAppearance()
      expect(document.documentElement.lang).toBe('ko')
    } finally {
      spy.mockRestore()
    }
    window.localStorage.setItem('mao:language', 'fr')
    primeDocumentAppearance()
    expect(document.documentElement.lang).toBe('en')
  })

  it('follows the OS’s languages when they change while the window is open', async () => {
    createElectronApiStub([ONE])
    mountApp()
    await screen.findByRole('button', { name: MESSAGES.en.app.tabs.board })

    const spy = preferOsLanguages(['ko-KR', 'en-US'])
    try {
      await act(async () => {
        window.dispatchEvent(new Event('languagechange'))
      })

      expect(screen.getByRole('button', { name: MESSAGES.ko.app.tabs.board })).toBeInTheDocument()
      expect(within(menu('ko')).getByRole('option', { selected: true })).toHaveTextContent(
        MESSAGES.ko.language.systemResolved(LANGUAGE_NAMES.ko),
      )
      expect(document.documentElement.lang).toBe('ko')
    } finally {
      spy.mockRestore()
    }
  })

  it('re-formats dates when the OS’s regional tags change, with the language itself pinned', async () => {
    // English throughout, so only the OS list can move the date order: a catalog memoised on the language
    // alone would keep printing month-first until the next restart.
    const stub = createElectronApiStub([ONE])
    stub.fetchTasks.mockResolvedValue([datedTask])
    stub.getLanguage.mockResolvedValue('en')
    mountApp()
    expect(await screen.findByText(new Date(updatedAt).toLocaleString(['en-US', 'en']))).toBeInTheDocument()

    const spy = preferOsLanguages(['en-GB'])
    try {
      await act(async () => {
        window.dispatchEvent(new Event('languagechange'))
      })

      expect(screen.getByText(new Date(updatedAt).toLocaleString(['en-GB', 'en']))).toBeInTheDocument()
      expect(new Date(updatedAt).toLocaleString('en-GB')).not.toBe(new Date(updatedAt).toLocaleString('en-US'))
    } finally {
      spy.mockRestore()
    }
  })

  it('re-words a refusal already on screen when the language under it changes', async () => {
    // The pick was refused and the window went back to 'system'; the OS then moves to Korean. The alert
    // is kept as the action and core's reason, so its sentence switches with everything around it.
    const stub = createElectronApiStub([ONE])
    const reason = '[store] Refusing to write "language"'
    stub.setLanguage.mockRejectedValueOnce(new Error(reason))
    const user = userEvent.setup()
    mountApp()
    await screen.findByRole('button', { name: MESSAGES.en.app.tabs.board })
    await user.selectOptions(menu('en'), LANGUAGE_NAMES.en)
    expect(await screen.findByRole('alert')).toHaveTextContent(MESSAGES.en.language.saveFailed(reason))

    const spy = preferOsLanguages(['ko-KR'])
    try {
      await act(async () => {
        window.dispatchEvent(new Event('languagechange'))
      })

      expect(screen.getByRole('alert')).toHaveTextContent(MESSAGES.ko.language.saveFailed(reason))
      const alert = screen.getByRole('alert')
      expect(within(alert).getByRole('button', { name: MESSAGES.ko.app.dismiss })).toBeInTheDocument()
    } finally {
      spy.mockRestore()
    }
  })
})
