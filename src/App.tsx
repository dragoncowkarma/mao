import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import Sidebar, { type RepoListResetOutcome } from './components/Sidebar'
import KanbanBoard from './components/KanbanBoard'
import WorkflowQueue from './components/WorkflowQueue'
import CommitGraph from './components/CommitGraph'
import ProjectSettings from './components/ProjectSettings'
import GlobalSettings from './components/GlobalSettings'
import UpdateBanner from './components/UpdateBanner'
import { electronApi } from './electron-api'
import {
  applyEffectiveTheme,
  normalizeLanguagePreference,
  normalizeThemePreference,
  readCachedDesign,
  readCachedLanguage,
  readCachedTheme,
  writeCachedDesign,
  writeCachedLanguage,
  writeCachedTheme,
} from './appearance-cache'
import type { QueueRecoveryState, RepoRef } from '../core/workflow-engine'
import type { RepoWorkflowCapability } from '../core/repo-capabilities'
import { sameRepoRef } from '../core/repo-registry'
import { DEFAULT_DESIGN_ID, normalizeDesignId, type DesignId } from '../core/design-system'
import type { StoredValueProblem, ThemePreference } from '../core/store'
import { resolveUiLanguage, type LanguagePreference } from '../core/ui-language'
import type { AppUpdateCheck } from './electron'
import { WordedError, messagesFor, systemLanguages } from './i18n'

/** Matches the board's own listing poll: this is a background diagnostic, not something to spin on. */
const STORE_PROBLEM_POLL_MS = 30_000

type ProjectTab = 'board' | 'queue' | 'graph' | 'settings'
type View = 'project' | 'global-settings'

/**
 * Prefer the exact legacy row while it still exists, then follow its canonical repository identity
 * after a write folds case-variant duplicates into one entry.
 */
function selectedRepoIndex(repos: RepoRef[], selected: RepoRef): number {
  const exact = repos.findIndex((repo) => repo.owner === selected.owner && repo.repo === selected.repo)
  return exact === -1 ? repos.findIndex((repo) => sameRepoRef(repo, selected)) : exact
}

/**
 * Electron re-wraps anything thrown inside `ipcMain.handle` as
 * `Error invoking remote method '<channel>': <ErrorName>: <message>`. Strip the plumbing while
 * leaving normal error messages verbatim.
 */
function appearanceErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  const match = raw.match(/^Error invoking remote method '[^']*':\s*(?:\w*Error:\s*)?(.*)$/s)
  return match && match[1] ? match[1] : raw
}

/**
 * Why the stored language preference could not be read at mount or saved after a pick — kept as the
 * action and core's reason rather than a sentence, so it is worded at render and follows a switch.
 */
interface LanguageError {
  action: 'load' | 'save'
  reason: string
}

export default function App() {
  const [repos, setRepos] = useState<RepoRef[]>([])
  const [selectedRepo, setSelectedRepo] = useState<RepoRef | null>(null)
  const [view, setView] = useState<View>('project')
  const [projectTab, setProjectTab] = useState<ProjectTab>('board')
  const [theme, setThemeState] = useState<ThemePreference>(readCachedTheme)
  const [design, setDesignState] = useState<DesignId>(readCachedDesign)
  const [themeError, setThemeError] = useState('')
  const [designError, setDesignError] = useState('')
  /**
   * The stored language preference, from the same first-paint cache as theme and design, so a relaunch
   * opens in the language it closed in rather than flashing the OS's until IPC answers.
   */
  const [language, setLanguageState] = useState<LanguagePreference>(readCachedLanguage)
  const [languageError, setLanguageError] = useState<LanguageError | null>(null)
  /**
   * Per-axis request/settlement generations and last-confirmed values so an initial mount read or an
   * out-of-order settlement cannot overwrite a newer user selection, and a double failure falls back
   * to the last persisted state rather than an unpersisted optimistic pick.
   */
  const themeRequestGen = useRef(0)
  const designRequestGen = useRef(0)
  const languageRequestGen = useRef(0)
  const lastSettledThemeGen = useRef(0)
  const lastSettledDesignGen = useRef(0)
  const lastConfirmedTheme = useRef<ThemePreference>(theme)
  const lastConfirmedDesign = useRef<DesignId>(design)
  const lastSettledLanguageGen = useRef(0)
  const lastConfirmedLanguage = useRef<LanguagePreference>(language)
  const [update, setUpdate] = useState<AppUpdateCheck | null>(null)
  const [dismissedUpdateSha, setDismissedUpdateSha] = useState<string | null>(null)
  /** Surfaces a failed settings edit or removal, which are otherwise silent (no preflight, no form). */
  const [repoError, setRepoError] = useState('')
  /**
   * Stored values the main process could not use. Polled rather than pushed (AGENTS.md rule 6), and
   * kept separate from `repos` on purpose: a `githubRepos` the schema cannot use arrives here as `[]`,
   * exactly like an empty list, so the list itself can never carry the fact that something was
   * discarded — and the guard's own report goes to a console a packaged-app operator never sees.
   */
  const [storeProblems, setStoreProblems] = useState<StoredValueProblem[]>([])
  const [queueRecovery, setQueueRecovery] = useState<QueueRecoveryState>({
    required: false,
    reason: undefined,
    restartRequired: false,
    persistenceBroken: false,
  })
  /**
   * Whether `app:storeProblems` has ever answered. Until it has, the renderer does not know whether the
   * config file still holds the unreadable queue — and the two unknowns are not symmetric: telling a
   * halted operator "already repaired, just restart" when nobody has read the file is a dead end, while
   * offering recovery is safe because `confirmQueueRecovery()` re-probes and writes nothing if the
   * value is gone. So an unread store counts as still-unreadable.
   */
  const [storeProblemsRead, setStoreProblemsRead] = useState(false)
  /**
   * What the poll has to remember between reports about the repository list. A ref, not state: it is
   * read to decide what to do with the value being stored, and a render is not what has to happen in
   * between.
   *
   * - `lastReport` — the previous report's text, or `undefined` for none, so any change in what the
   *   store says about the list can be recognised. Not `nothingUsable`, and not "was there a report":
   *   see `applyStoreProblems()`.
   * - `rereadOwed` — the store's answer about the list has changed and the renderer has not taken the
   *   new list yet. Survives a failed read so the next poll retries.
   * - `generation` — bumped whenever something invalidates a list read already in flight: the observed
   *   state changing, or this window starting a write. Repairs are observed on a 30s poll
   *   but adopted through a read that takes its own time, so the two interleave; without this, a read
   *   started for one repair could land after the store had broken and been repaired again, show the
   *   list from before that second repair, and spend `rereadOwed` so nothing ever read the current one.
   * - `writesInFlight` — writes from this window that have not settled. A read taken across one answers
   *   with a list the write is about to replace, and a generation captured *after* the write began looks
   *   current, so the read is not started at all; the write's own completion re-enters and retries.
   * - `adoption` — the most recently started adoption. Reads sharing a generation can still finish out
   *   of order, and only the newest may apply, or a late older answer rolls the sidebar back.
   */
  const repoListWatch = useRef({
    lastReport: undefined as string | undefined,
    rereadOwed: false,
    generation: 0,
    writesInFlight: 0,
    adoption: 0,
  })
  /**
   * Counts every navigation choice, so an async add can ask whether the operator moved elsewhere
   * while its permission preflight was running.
   *
   * A repo-list write can take seconds (an add's preflight is a network call and `updateRepos`
   * serializes everything behind it), so the completion must not drag the operator back from another
   * project, tab, or global settings. The selected repository itself is stored by identity below, but
   * identity cannot tell whether opening the newly added repository is still wanted.
   *
   * It counts moves; it does not say where the operator is. An add submitted from the sidebar while
   * Global settings is already open never moves anyone, so `addRepo` pairs this counter with the view
   * it started from. Never read this counter during render.
   */
  const navigationGeneration = useRef(0)

  /** Store identity, not position: registration can fold duplicates and reorder the list. */
  function selectRepo(repo: RepoRef | null) {
    navigationGeneration.current += 1
    setSelectedRepo(repo)
  }

  function selectIndex(index: number | null, candidates = repos) {
    selectRepo(index === null ? null : candidates[index] ?? null)
  }

  function clearAppearanceErrors() {
    setDesignError('')
    setThemeError('')
    setLanguageError(null)
  }

  function selectView(next: View) {
    navigationGeneration.current += 1
    clearAppearanceErrors()
    setView(next)
  }

  function selectProjectTab(next: ProjectTab) {
    navigationGeneration.current += 1
    clearAppearanceErrors()
    setProjectTab(next)
  }

  /**
   * The OS's preferred languages, as state rather than a read during render: 'system' resolves against
   * them and dates take their regional tags, so a `languagechange` (the OS list changing while the
   * window is open) has to re-render — and re-memoise — like any other input.
   */
  const [osLanguages, setOsLanguages] = useState<readonly string[]>(systemLanguages)
  useEffect(() => {
    const sync = () => setOsLanguages(systemLanguages())
    window.addEventListener('languagechange', sync)
    return () => window.removeEventListener('languagechange', sync)
  }, [])

  /** The language every component renders in, and the catalog for it — handed down as a prop. */
  const uiLanguage = resolveUiLanguage(language, osLanguages)
  const messages = useMemo(() => messagesFor(uiLanguage, osLanguages), [uiLanguage, osLanguages])
  /**
   * Every refused appearance save or failed read, for the one alert each view shows. Theme and design
   * carry core's reason alone, as on main; a language problem says which preference it is about, since
   * the pick that caused it may have just switched every word around it.
   */
  const appearanceError = [
    designError,
    themeError,
    languageError &&
      (languageError.action === 'load' ? messages.language.loadFailed : messages.language.saveFailed)(
        languageError.reason,
      ),
  ]
    .filter(Boolean)
    .join(' ')

  const matchingSelectedIndex = selectedRepo === null ? null : selectedRepoIndex(repos, selectedRepo)
  const selectedIndex = matchingSelectedIndex === -1 ? null : matchingSelectedIndex
  const selected = selectedIndex === null ? undefined : repos[selectedIndex]

  /**
   * Best-effort: a diagnostic that cannot be read must not take the app down with it, so a rejection
   * leaves the notice as it was rather than propagating. Re-read after every list write instead of
   * assumed cleared — a write heals the store, but a *failed* write leaves the unusable value in
   * place, which is precisely when the notice has to stay up.
   */
  /**
   * Stores a report and answers whether the repository list still has to be re-read because what the
   * store holds has changed shape since the last one.
   *
   * That transition is the only thing worth acting on, and it is watched in **both** directions. While
   * the stored list holds nothing usable the renderer holds `[]` — the guard's answer, not a list — and
   * the moment that answer changes either way the rows on screen are describing a store that no longer
   * exists: a repair puts repositories there that nothing else would read, and a corruption leaves live
   * rows sitting under a card saying nothing is tracked, with `github:refreshRepo` still able to poll
   * them. Re-reading on *every* poll instead would reintroduce the hazard `persistRepos`' success path
   * avoids: a round trip landing mid-typing stomps newer keystrokes in the settings pane.
   *
   * The watched fact is the **report itself**, not whether one exists and not `nothingUsable`. Those
   * two coarser keys each miss a transition, and issue #72 made both reachable by adding a reported
   * state (`'some-entries'`) in which the renderer holds real rows:
   *
   * - "does a report exist" misses an all-invalid list hand-repaired into a partly usable one — still
   *   reported either side, while rows appear for the first time.
   * - `nothingUsable` misses the reverse, `'some-entries'` repaired to healthy — `false` either side,
   *   so the warning vanishes and the rescued repository shows no row until the next list edit
   *   re-reads. (`applyRepoListEdit` keeps that edit from deleting it, so the cost is a stale mirror.)
   *
   * Any change in the report is a change in what the store holds for this field (the text carries the
   * counts), so it is the key that catches every one of those. Whether a whole-list *reset* may be
   * offered stays a separate question, answered by `nothingUsable` in the sidebar — conflating the two
   * is what produced the bug above.
   *
   * Deliberately does **not** clear the flag when it answers `true`: the transition is observable once,
   * and clearing it here would spend it on a read that has not happened yet. `adoptStoredRepoList()`
   * clears it, and only once the list is in hand — so a transient failure leaves it pending and the next
   * poll tries again, instead of stranding the sidebar on "No projects yet" until a restart.
   */
  function applyStoreProblems(next: StoredValueProblem[]): boolean {
    const watch = repoListWatch.current
    const report = next.find((problem) => problem.field === 'githubRepos')?.message
    if (report !== watch.lastReport) {
      watch.lastReport = report
      watch.generation += 1
      watch.rereadOwed = true
    }
    setStoreProblems(next)
    setStoreProblemsRead(true)
    return watch.rereadOwed
  }

  /**
   * Takes the list the store holds now, and only then treats the change as handled.
   *
   * Throws if the read fails, which every caller swallows — on purpose. The renderer's current list is
   * left exactly as it was rather than replaced with an empty one, and because the flag is still set the
   * next poll re-enters here. Adopting `[]` on failure would look identical to "there really are no
   * projects", which is the one thing this whole path exists to stop the operator being told.
   */
  async function adoptStoredRepoList(): Promise<void> {
    const watch = repoListWatch.current
    // Not while this window is writing: the store is about to hold whatever the write is sending, so a
    // read now can only produce a list to be discarded — and its generation, captured after the write
    // began, would still look current when it answered. `persistRepos` re-enters here once it settles.
    if (watch.writesInFlight > 0) return
    const startedAt = watch.generation
    const request = (watch.adoption += 1)
    const stored = await electronApi().github.getRepos()
    // Superseded while this read was in flight — by a newer report, by a write from this window, or by a
    // later adoption that has already answered. The list is dropped rather than applied, and
    // `rereadOwed` is left standing so the next report reads whatever exists then.
    if (watch.generation !== startedAt || watch.adoption !== request) return
    watch.rereadOwed = false
    setRepos(stored)
  }

  function refreshStoreProblems(): Promise<void> {
    // The bridge lookup is deferred into the chain rather than called here, because this runs inside
    // `persistRepos`' `finally`: `electronApi()` throws synchronously when nothing is bound, and a
    // synchronous throw in a `finally` *replaces* the rejection already on its way to the caller — the
    // operator would be told the bridge was missing instead of why their write failed.
    return Promise.resolve()
      .then(() => electronApi().app.storeProblems())
      .then(async (next) => {
        // A repair from outside this window — `mao repos add` in a terminal, or the hand-edit the report
        // itself asks for — heals the store without the renderer writing anything, so nothing else would
        // ever re-read the list. Taking only the diagnostic down would leave the card gone and the
        // sidebar still insisting there are no projects, which is worse than either alone. Selection
        // reconciles itself: the identity effect above adopts the first entry once one exists.
        if (applyStoreProblems(next)) await adoptStoredRepoList()
      })
      .catch(() => {})
  }

  /**
   * Read on its own chain, deliberately not folded into `refreshStoreProblems` above.
   *
   * That function ends in one trailing `.catch(() => {})` covering both halves, so a throw while reading
   * the repository problems would swallow the queue answer with it — and the queue answer is the one that
   * says unattended work is halted. Two reads, two catches, so neither can hide the other. It is also a
   * different authority: the engine's latch is monotone, so it stays up after the store reads clean.
   */
  function refreshQueueRecovery(): Promise<void> {
    return Promise.resolve()
      .then(() => electronApi().workflow.recoveryRequired())
      .then((next) => setQueueRecovery(next))
      .catch(() => {})
  }

  /**
   * Polled, not only read at mount, because the file is not this window's to own: an operator who
   * hand-edits `config.json` while the app is open — which the report itself sends them to do — would
   * otherwise see nothing until their next repository-list write, and that write is what destroys the
   * value. Reading it *after* a write cannot warn anyone in time; only reading it on a clock can.
   *
   * Cleared on unmount, and safe under StrictMode's double invocation: the read is idempotent and both
   * mounts install and clear their own interval.
   */
  useEffect(() => {
    void refreshStoreProblems()
    void refreshQueueRecovery()
    const handle = setInterval(() => {
      void refreshStoreProblems()
      void refreshQueueRecovery()
    }, STORE_PROBLEM_POLL_MS)
    return () => clearInterval(handle)
  }, [])

  useEffect(() => {
    electronApi().github.getRepos().then((savedRepos) => {
      setRepos(savedRepos)
      if (savedRepos.length > 0) setSelectedRepo(savedRepos[0])
    })
  }, [])

  useEffect(() => {
    let cancelled = false
    Promise.resolve()
      .then(() => electronApi().ui.getTheme())
      .then((saved) => {
        if (cancelled || themeRequestGen.current !== 0) return
        const normalized = normalizeThemePreference(saved)
        lastConfirmedTheme.current = normalized
        writeCachedTheme(normalized)
        setThemeState(normalized)
      })
      .catch((err) => {
        if (cancelled || themeRequestGen.current !== 0) return
        // Reset localStorage alongside the fallback state so cache, lastConfirmedTheme, and DOM stay aligned.
        lastConfirmedTheme.current = 'system'
        writeCachedTheme('system')
        setThemeState('system')
        setThemeError(appearanceErrorMessage(err))
      })
    Promise.resolve()
      .then(() => electronApi().ui.getDesign())
      .then((saved) => {
        if (cancelled || designRequestGen.current !== 0) return
        const normalized = normalizeDesignId(saved)
        lastConfirmedDesign.current = normalized
        writeCachedDesign(normalized)
        setDesignState(normalized)
      })
      .catch((err) => {
        if (cancelled || designRequestGen.current !== 0) return
        // Reset localStorage alongside the fallback state so cache, lastConfirmedDesign, and DOM stay aligned.
        lastConfirmedDesign.current = DEFAULT_DESIGN_ID
        writeCachedDesign(DEFAULT_DESIGN_ID)
        setDesignState(DEFAULT_DESIGN_ID)
        setDesignError(appearanceErrorMessage(err))
      })
    // Language follows the same rules: a pick made while this read was in flight wins (main answers
    // IPC in order, so this read carries the value from before it), and a read that fails falls back
    // to 'system' with the reason shown.
    Promise.resolve()
      .then(() => electronApi().ui.getLanguage())
      .then((saved) => {
        if (cancelled || languageRequestGen.current !== 0) return
        const normalized = normalizeLanguagePreference(saved)
        lastConfirmedLanguage.current = normalized
        writeCachedLanguage(normalized)
        setLanguageState(normalized)
      })
      .catch((err) => {
        if (cancelled || languageRequestGen.current !== 0) return
        lastConfirmedLanguage.current = 'system'
        writeCachedLanguage('system')
        setLanguageState('system')
        setLanguageError({ action: 'load', reason: appearanceErrorMessage(err) })
      })
    return () => {
      cancelled = true
    }
  }, [])

  useLayoutEffect(() => {
    document.documentElement.setAttribute('data-design', design)
  }, [design])

  // Applies the effective light/dark scheme to <html data-theme>, which src/index.css keys its dark
  // token overrides off of. 'system' has no fixed effective value, so it tracks the OS-level media
  // query live instead of resolving once — the app should flip immediately if the OS theme changes
  // while it's open, without requiring a restart or a settings round-trip.
  useLayoutEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const syncEffectiveTheme = () => applyEffectiveTheme(theme, media.matches)

    syncEffectiveTheme()

    if (theme !== 'system') return
    media.addEventListener('change', syncEffectiveTheme)
    return () => media.removeEventListener('change', syncEffectiveTheme)
  }, [theme])

  async function setTheme(next: ThemePreference) {
    setThemeError('')
    const request = (themeRequestGen.current += 1)
    setThemeState(next)
    try {
      await electronApi().ui.setTheme(next)
      if (request > lastSettledThemeGen.current) {
        lastSettledThemeGen.current = request
        lastConfirmedTheme.current = next
      }
      if (themeRequestGen.current === request) {
        writeCachedTheme(next)
      }
    } catch (err) {
      const actual = await Promise.resolve()
        .then(() => electronApi().ui.getTheme())
        .then(normalizeThemePreference)
        .catch(() => lastConfirmedTheme.current)
      if (themeRequestGen.current !== request) return
      lastSettledThemeGen.current = request
      lastConfirmedTheme.current = actual
      writeCachedTheme(actual)
      setThemeState(actual)
      setThemeError(appearanceErrorMessage(err))
    }
  }

  async function setDesign(next: DesignId) {
    setDesignError('')
    const request = (designRequestGen.current += 1)
    setDesignState(next)
    try {
      await electronApi().ui.setDesign(next)
      if (request > lastSettledDesignGen.current) {
        lastSettledDesignGen.current = request
        lastConfirmedDesign.current = next
      }
      if (designRequestGen.current === request) {
        writeCachedDesign(next)
      }
    } catch (err) {
      const actual = await Promise.resolve()
        .then(() => electronApi().ui.getDesign())
        .then(normalizeDesignId)
        .catch(() => lastConfirmedDesign.current)
      if (designRequestGen.current !== request) return
      lastSettledDesignGen.current = request
      lastConfirmedDesign.current = actual
      writeCachedDesign(actual)
      setDesignState(actual)
      setDesignError(appearanceErrorMessage(err))
    } finally {
      void refreshStoreProblems()
    }
  }

  // `<html lang>` drives screen-reader pronunciation and the browser's CJK font fallback, so it has to
  // follow the rendered language rather than index.html's static `en`; before paint, like `data-theme`.
  useLayoutEffect(() => {
    document.documentElement.lang = uiLanguage
  }, [uiLanguage])

  /**
   * Switches at once and persists in the background, exactly like `setTheme` and `setDesign`: only the
   * newest pick decides what stays on screen, and a refused write — the store refuses every write while
   * config.json cannot be read — falls back to what the store actually holds, with the reason shown in
   * the view's appearance alert: Global settings' own, or the banner above every other view.
   */
  async function setLanguage(next: LanguagePreference) {
    setLanguageError(null)
    const request = (languageRequestGen.current += 1)
    setLanguageState(next)
    try {
      await electronApi().ui.setLanguage(next)
      if (request > lastSettledLanguageGen.current) {
        lastSettledLanguageGen.current = request
        lastConfirmedLanguage.current = next
      }
      if (languageRequestGen.current === request) {
        writeCachedLanguage(next)
      }
    } catch (err) {
      const actual = await Promise.resolve()
        .then(() => electronApi().ui.getLanguage())
        .then(normalizeLanguagePreference)
        .catch(() => lastConfirmedLanguage.current)
      if (languageRequestGen.current !== request) return
      lastSettledLanguageGen.current = request
      lastConfirmedLanguage.current = actual
      writeCachedLanguage(actual)
      setLanguageState(actual)
      setLanguageError({ action: 'save', reason: appearanceErrorMessage(err) })
    } finally {
      // A refusal usually means config.json just became unreadable; say so now, not on the next 30s poll.
      void refreshStoreProblems()
    }
  }

  useEffect(() => {
    let cancelled = false

    async function checkUpdate() {
      try {
        const result = await electronApi().app.checkUpdate()
        if (cancelled) return
        if (result.updateAvailable && result.latestSha !== dismissedUpdateSha) {
          setUpdate(result)
        } else if (!result.updateAvailable) {
          setUpdate(null)
        }
      } catch {
        // Missing token/offline/self-update lookup errors should not interrupt normal app use.
      }
    }

    checkUpdate()
    const interval = setInterval(checkUpdate, 60_000)
    return () => {
      cancelled = true
      clearInterval(interval)
    }
  }, [dismissedUpdateSha])

  async function restartForUpdate() {
    if (!update) return
    const force =
      update.runningTaskCount === 0 ||
      window.confirm(messages.app.confirmRestartWithRunningTasks(update.runningTaskCount))
    if (!force) return
    try {
      await electronApi().app.relaunch(update.runningTaskCount > 0)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (window.confirm(messages.app.confirmRestartAfterError(message))) {
        await electronApi().app.relaunch(true)
      }
    }
  }

  useEffect(() => {
    if (repos.length === 0) {
      if (selectedRepo !== null) setSelectedRepo(null)
    } else if (selectedRepo === null || selectedIndex === null) {
      // This is reconciliation, not an operator navigation choice. In particular, the optimistic
      // first add reaches here while its preflight is still pending and must not invalidate its own
      // completion's intent to open the newly registered project.
      setSelectedRepo(repos[0])
    }
  }, [repos, selectedIndex, selectedRepo])

  /**
   * Mirrors into React state immediately, and on rejection re-reads the store rather than restoring a
   * snapshot.
   *
   * Optimistic on the success path because the update path cannot wait for the round trip:
   * ProjectSettings renders fully controlled inputs off this state, and deferring the mirror until
   * after the IPC makes React restore each keystroke to the last rendered value, so the poll-interval
   * field reverts as it is typed. (For the same reason the success path must NOT re-read either — a
   * round trip that lands mid-typing would stomp newer keystrokes with the value it persisted.)
   *
   * Rolling back to a captured `previous` is wrong, though: that snapshot is this render's optimistic
   * mirror, not the store, and several writes can be in flight at
   * once — an add's preflight is a multi-second network call during which the settings panel stays
   * live. Restoring a stale snapshot can then resurrect an entry the store refused, or erase one a
   * concurrent write just persisted, and since the renderer reads the list only once at mount that
   * divergence never heals. `github:getRepos` is a pure `store.get`, so asking it what actually
   * survived is both cheap and authoritative — and it is the re-fetch-after-mutation model AGENTS.md
   * prescribes for the renderer.
   *
   * `base` is the list `next` was computed from, and it is sent along with it. This window's list is a
   * mirror, so it can be behind the store — a `mao repos remove` or `mao repos add` run in a terminal since
   * the mirror was read is not in it — and sending only the result made that staleness permanent: the next
   * settings toggle or Remove wrote the removed repository back (re-preflighted as new, then polled again)
   * or dropped the added one. Core applies only what changed between `base` and `next` to the list stored
   * now (`applyRepoListEdit`, issue #73), so every caller passes exactly the list it edited.
   */
  async function persistRepos(next: RepoRef[], base: RepoRef[]): Promise<RepoWorkflowCapability[]> {
    const previous = repos
    // This window is now the newest thing to have touched the list, so any repair read already in flight
    // is describing a store that predates it — and until this settles, no new one should start.
    repoListWatch.current.generation += 1
    repoListWatch.current.writesInFlight += 1
    setRepos(next)
    try {
      return await electronApi().github.setRepos(next, base)
    } catch (err) {
      // Fall back to the snapshot only if even the read fails; showing a stale list beats showing one
      // built from a write we know was refused.
      setRepos(await electronApi().github.getRepos().catch(() => previous))
      throw err
    } finally {
      // No second generation bump on the way out: the one taken on entry already invalidates every read
      // that spans this write, whichever order they settle in.
      repoListWatch.current.writesInFlight -= 1
      // Every list write replaces an unusable stored value, and a refused one does not — so this is
      // read back on both paths rather than cleared optimistically on the success path. It is also what
      // retries an adoption this write held back.
      void refreshStoreProblems()
    }
  }

  /**
   * Rejects when the repo fails the write-permission preflight; Sidebar renders the message. Resolves
   * with the verdicts so Sidebar can show the caveat for grants the preflight could not prove.
   */
  async function addRepo(repo: RepoRef): Promise<RepoWorkflowCapability[]> {
    const startedAt = navigationGeneration.current
    /**
     * Whether the operator was looking at a project when they submitted the form. Read at entry
     * rather than at completion, which is sound in the one direction that matters here: the only way
     * *out of* the project view is `selectView`, the sidebar's Global settings button, and it bumps
     * `navigationGeneration`. So an unchanged counter — which `mayOpenAddedRepo()` also requires —
     * means the operator has not left. Every other `setView` call moves *into* the project view, and
     * is preceded by a `selectRepo`/`selectIndex` that bumps regardless. A new call site that can
     * leave the project view has to bump the counter too, or this capture goes stale.
     */
    const startedInProject = view === 'project'
    /**
     * Opening the repository just registered is a courtesy, and getting it wrong costs more than a
     * stray click. `GlobalSettings` is mounted by a ternary below and holds the GitHub token and each
     * provider's API key in component state until "Save changes" is pressed, so switching the view out
     * from under it discards pasted credentials silently — and an operator who pasted a token has
     * every reason to think it was kept. So decline unless the operator is still exactly where they
     * were when they asked: the counter catches a move made during the preflight (a multi-second
     * network call), and `startedInProject` catches what the counter cannot see, an add submitted from
     * the always-visible sidebar form while Global settings was already open.
     */
    const mayOpenAddedRepo = () => startedInProject && navigationGeneration.current === startedAt
    // Decided against what the store actually holds, not this component's mirror, which is read once at
    // mount: a repo added by `mao repos add` in a terminal since then would be missing from it. That
    // matters twice over — core can only protect a tracked repo's settings from a bare Add-form
    // submission when the tracked entry is in the list being written, and an unseen repo would
    // otherwise make this look like a first registration.
    const current = await electronApi().github.getRepos().catch(() => repos)
    const existing = current.findIndex((r) => sameRepoRef(r, repo))
    if (existing !== -1) {
      // Already tracked — including under a different capitalisation, which is one repository to
      // GitHub and to core. Adopt the authoritative list and navigate rather than returning silently:
      // the repo may be one this component has never seen, and leaving the mirror stale would hide a
      // repository that really is being tracked and polled until the app restarts.
      setRepos(current)
      if (mayOpenAddedRepo()) {
        selectIndex(existing, current)
        setView('project')
        setProjectTab('board')
      }
      return []
    }
    const checked = await persistRepos([...current, repo], current)
    // Re-read instead of deriving the selection from the optimistic copy: the fold means the stored
    // list can be shorter than the one just sent, and selecting into a list the store does not have
    // would leave the sidebar showing a row that is not there. This is the re-fetch-after-mutation
    // model AGENTS.md prescribes for the renderer, and `github:getRepos` is a pure `store.get`, so it
    // resolves immediately after our own write — which `updateRepos` has already serialized, meaning
    // any settings write queued before this one has landed and is included.
    //
    // Not free of risk, unlike what persistRepos' success path avoids: a settings edit made *during*
    // the add's multi-second preflight is queued behind it, so this read can return the pre-edit value
    // and revert that field in the renderer. That window is narrow and needs a deliberate edit while
    // the form reads "Checking access…", whereas a phantom sidebar row is certain whenever the add is
    // folded — so it is the better trade, not a free one. Core keeps the last occurrence of a
    // repository, so the entry just registered (or the existing one it merged into) is last.
    const stored = await electronApi().github.getRepos().catch(() => [...current, repo])
    setRepos(stored)
    // Selection is written as identity, so later list folding cannot silently retarget it.
    if (mayOpenAddedRepo()) {
      const added = stored.findIndex((r) => sameRepoRef(r, repo))
      selectIndex(added === -1 ? (stored.length > 0 ? stored.length - 1 : null) : added, stored)
      setView('project')
      setProjectTab('board')
    }
    return checked
  }

  // Settings edits and removals skip the preflight by design, but the store write can still fail —
  // and an inert checkbox with an unhandled rejection in the console tells the operator nothing.
  async function updateSelectedRepo(patch: Partial<RepoRef>) {
    if (selectedIndex === null) return
    const target = repos[selectedIndex]
    if (!target) return
    const next = repos.map((r, i) => (i === selectedIndex ? { ...r, ...patch } : r))
    setRepoError('')
    try {
      await persistRepos(next, repos)
    } catch (err) {
      setRepoError(err instanceof Error ? err.message : String(err))
      return
    }
    // A settings edit leaves the list's shape alone, and re-reading after every one would let a slow
    // round trip stomp a newer keystroke — the reason persistRepos' success path does not (see there).
    // The exception is a store still holding a pre-fix duplicate: this write collapses it, so the row
    // count drops. Without adopting that, the mirror keeps a row the store no longer has and keeps
    // re-sending it, so an edit that lost the duplicate tie-break could never be re-applied. Adopting
    // only the structural change heals the list without touching any value being typed.
    const stored = await electronApi().github.getRepos().catch(() => next)
    if (stored.length !== next.length) {
      setRepos(stored)
      // `selectedRepo` remains the authoritative identity. Whether it is this edit's target or a
      // project selected while the write was pending, deriving the index from `stored` preserves it
      // across the fold instead of letting the old numeric position silently name another project.
    }
  }

  /**
   * Discards invalid durable queue data, retains readable tasks and releases the engine.
   *
   * The outcome is decided in `core/` (see `QueueRecoveryOutcome`) rather than inferred here, so this
   * button and `mao workflow confirm-queue-recovery` cannot disagree about whether it worked. Both
   * non-success outcomes are surfaced by throwing, because Sidebar's own catch is what puts a message on
   * screen: `'unverified'` means this action could not establish a safe replacement,
   * `'restart-required'` means the process observed a whole-file outage, `'write-failed'` means the
   * attempt threw and what reached the file is unknown, and
   * `'already-readable'` means something else repaired the file first and writing would have destroyed
   * that repair. Both reads are refreshed afterwards either way.
   */
  async function recoverUnreadableQueue() {
    try {
      const outcome = await electronApi().workflow.confirmQueueRecovery()
      // Every non-success outcome is surfaced by throwing, because Sidebar's own catch is what puts a
      // message on screen. None of them carries the backend's error text — see QueueRecoveryOutcome.
      // The ones MAO words itself are WordedErrors, so the card re-words them if the language changes
      // while it is up; `outcome.reason` is core's text and stays a plain Error.
      if (outcome.kind === 'unverified') throw new Error(outcome.reason)
      if (outcome.kind === 'restart-required') {
        throw new WordedError((m) => m.app.queueOutcome.restartRequired, messages)
      }
      if (outcome.kind === 'superseded') {
        throw new WordedError((m) => m.app.queueOutcome.recover.superseded, messages)
      }
      if (outcome.kind === 'write-failed') {
        throw new WordedError((m) => m.app.queueOutcome.recover.writeFailed, messages)
      }
      if (outcome.kind === 'invalid-replacement') {
        throw new WordedError((m) => m.app.queueOutcome.recover.invalidReplacement, messages)
      }
      if (outcome.kind === 'already-readable') {
        throw new WordedError((m) => m.app.queueOutcome.recover.alreadyReadable, messages)
      }
    } finally {
      await refreshQueueRecovery()
      await refreshStoreProblems()
    }
  }

  /**
   * Rewrites the stored queue from the one this session holds, for a value that went unusable after a
   * clean start.
   *
   * The card it is clicked from is up to one poll interval stale, so the decision cannot be made here:
   * core observes the store fresh and writes conditionally. Every non-success outcome is surfaced by
   * throwing, because Sidebar's catch is what puts a message on screen — `already-readable` in
   * particular means something else repaired the file first and **nothing was written**, which the
   * operator has to be told rather than left assuming their click saved anything.
   */
  async function resaveStoredQueue() {
    try {
      const outcome = await electronApi().workflow.resaveQueue()
      if (outcome.kind === 'already-readable') {
        throw new WordedError((m) => m.app.queueOutcome.resave.alreadyReadable, messages)
      }
      if (outcome.kind === 'superseded') {
        throw new WordedError((m) => m.app.queueOutcome.resave.superseded, messages)
      }
      if (outcome.kind === 'unverified') throw new Error(outcome.reason)
      if (outcome.kind === 'restart-required') {
        throw new WordedError((m) => m.app.queueOutcome.restartRequired, messages)
      }
      if (outcome.kind === 'write-failed') {
        throw new WordedError((m) => m.app.queueOutcome.resave.writeFailed, messages)
      }
      if (outcome.kind === 'invalid-replacement') {
        throw new WordedError((m) => m.app.queueOutcome.resave.invalidReplacement, messages)
      }
    } finally {
      await refreshStoreProblems()
      await refreshQueueRecovery()
    }
  }

  /**
   * Clears the marker in Electron's actual userData directory after Sidebar's explicit reconciliation
   * confirmation. The current engine intentionally stays blocked; only restart may reload the verified
   * durable queue and resume work.
   */
  async function clearWorkflowPersistenceBroken() {
    await electronApi().workflow.clearPersistenceBroken()
    // Do not refresh the engine state into "cleared": it is deliberately monotone for this process and
    // stays blocked until restart. Sidebar keeps the successful marker-removal acknowledgement locally.
  }

  /**
   * The in-app way out of a stored repository list the schema cannot use.
   *
   * Reachable when nothing else is: with no usable list there is no sidebar row, so no project is
   * selected and the Settings tab's Remove button — the guard's own suggested recovery — never
   * renders. Writing an empty list registers nothing, so unlike Add it is never refused by the
   * write-permission preflight, which is what an operator with a missing or revoked token is left
   * with. Sidebar confirms first, and shows the report naming the file to salvage from.
   */
  async function resetRepoList(): Promise<RepoListResetOutcome> {
    setRepoError('')
    // Re-read before destroying anything. This store is not this window's alone: the report itself tells
    // the operator to go to `config.json`, and `mao repos add` in a terminal heals it — while this card,
    // read at mount and after writes, keeps offering a button that writes an empty list. Blind, that
    // deletes the healthy list they just built. Fail closed: a read that throws aborts the reset.
    const current = await electronApi().app.storeProblems()
    applyStoreProblems(current)
    // Not "is it still unusable?" but "is any of it still usable?" — the two answers diverged once an
    // array with some usable entries became a reported state of its own (issue #72). A hand-edit, or a
    // `mao repos add` in a terminal, can rescue entries after this card rendered, and writing an empty
    // list then deletes exactly what was rescued. Both ways out lead here: adopt whatever the store
    // holds now and write nothing. The operator is not left guessing — the rows appear, the button goes
    // (the report's own `nothingUsable` is what renders it), and the message changes under them.
    const problem = current.find((candidate) => candidate.field === 'githubRepos')
    if (problem === undefined || !problem.nothingUsable) {
      await adoptStoredRepoList().catch(() => {})
      // Which of the two no-write cases it was, because they call for different things from the
      // operator: a list that reads normally again needs nothing, while a partly usable one still holds
      // entries the next list write will drop.
      return problem === undefined ? 'already-readable' : 'partly-usable'
    }
    // An edit of this window's mirror like any other: remove what it lists, add nothing. Against the
    // unusable value (which reads as no repositories) that writes the empty list that heals it. If a
    // terminal repaired the store in the instant since the re-check above, only rows this window itself
    // lists are removed, so a repository registered there survives instead of being wiped blind.
    await persistRepos([], repos)
    // Adopt what the store now holds, for the same reason removal does: the write is the authority.
    // Deliberately nothing else. Selection reconciles itself — the effect above clears `selectedRepo`
    // when the list empties — and forcing a view/tab here would be a navigation decision made after
    // two awaits, which is exactly what `navigationGeneration` exists to stop: the sidebar is visible
    // from Global settings too, so a reset started there would otherwise yank the operator away from it.
    await adoptStoredRepoList().catch(() => {})
    return 'replaced'
  }

  async function removeSelectedRepo() {
    if (selectedIndex === null) return
    const target = repos[selectedIndex]
    if (!target) return
    // Every row naming this repository, not just the selected index. A store written before repository
    // identity was case-insensitive can hold it twice, and dropping one row hands core a list that
    // still names it: "Remove" would leave the repo tracked, and the surviving row's settings would
    // take over — re-enabling unattended polling the operator had switched off, on the repository they
    // just tried to delete. `mao repos remove` already deletes by identity; the GUI has to agree.
    const next = repos.filter((r) => !sameRepoRef(r, target))
    setRepoError('')
    // The selected identity is being removed. Pick the deterministic fallback before the await so a
    // later user navigation always wins over this operation's completion.
    selectIndex(next.length > 0 ? 0 : null, next)
    setProjectTab('board')
    const fallbackGeneration = navigationGeneration.current
    try {
      await persistRepos(next, repos)
    } catch (err) {
      setRepoError(err instanceof Error ? err.message : String(err))
      // If nothing else was selected while the write was pending, return to the repository whose
      // removal failed so the settings error is visible. A concurrent external removal is harmless:
      // the identity-fallback effect will choose an entry that still exists.
      if (navigationGeneration.current === fallbackGeneration) {
        selectRepo(target)
        setView('project')
        setProjectTab('settings')
      }
      return
    }
    // Re-read for the same reason as addRepo, and with the same safety: a list that still held a
    // duplicate written by an earlier build comes back one entry shorter once core folds it away, and
    // this path navigates to the board rather than leaving an input mid-edit.
    const stored = await electronApi().github.getRepos().catch(() => next)
    setRepos(stored)
  }

  function selectProject(index: number) {
    clearAppearanceErrors()
    selectIndex(index, repos)
    setView('project')
    setProjectTab('board')
  }

  return (
    <div className="min-h-screen w-screen flex">
      <Sidebar
        repos={repos}
        selectedIndex={selectedIndex}
        onSelect={selectProject}
        onAddRepo={addRepo}
        storeProblems={storeProblems}
        onResetRepoList={resetRepoList}
        queueRecovery={queueRecovery}
        queueStoredStillUnreadable={!storeProblemsRead || storeProblems.some((problem) => problem.field === 'workflowTasks')}
        onRecoverQueue={recoverUnreadableQueue}
        onResaveQueue={resaveStoredQueue}
        onClearPersistenceBroken={clearWorkflowPersistenceBroken}
        view={view}
        onViewChange={selectView}
        messages={messages}
        language={language}
        onLanguageChange={setLanguage}
      />

      <main className="flex-1 mx-auto w-full max-w-[1120px] px-6 py-8">
        {update && (
          <UpdateBanner
            messages={messages}
            update={update}
            onRestart={restartForUpdate}
            onDismiss={() => {
              setDismissedUpdateSha(update.latestSha)
              setUpdate(null)
            }}
          />
        )}

        {appearanceError && view !== 'global-settings' && (
          <div className="mb-3 flex items-center gap-2" role="alert">
            <p className="text-xs text-danger">{appearanceError}</p>
            <button
              type="button"
              className="btn btn-secondary text-xs"
              onClick={clearAppearanceErrors}
            >
              {messages.app.dismiss}
            </button>
          </div>
        )}

        {view === 'global-settings' ? (
          <GlobalSettings
            messages={messages}
            theme={theme}
            onThemeChange={setTheme}
            design={design}
            onDesignChange={setDesign}
            appearanceError={appearanceError}
            onDismissAppearanceError={clearAppearanceErrors}
            language={language}
            onLanguageChange={setLanguage}
          />
        ) : !selected ? (
          <div>
            <h2>{messages.app.welcomeTitle}</h2>
            <p className="text-muted mt-2 text-sm">{messages.app.welcomeHint}</p>
          </div>
        ) : (
          <div>
            <div className="mb-4 flex items-baseline justify-between gap-4">
              <h2 className="!mb-0">
                {selected.owner}/{selected.repo}
              </h2>
            </div>

            {repoError && <p className="mb-3 text-xs text-danger">{repoError}</p>}

            <div className="tabs">
              <button
                className={`tab ${projectTab === 'board' ? 'active' : ''}`}
                onClick={() => selectProjectTab('board')}
              >
                {messages.app.tabs.board}
              </button>
              <button
                className={`tab ${projectTab === 'queue' ? 'active' : ''}`}
                onClick={() => selectProjectTab('queue')}
              >
                {messages.app.tabs.queue}
              </button>
              <button
                className={`tab ${projectTab === 'graph' ? 'active' : ''}`}
                onClick={() => selectProjectTab('graph')}
              >
                {messages.app.tabs.graph}
              </button>
              <button
                className={`tab ${projectTab === 'settings' ? 'active' : ''}`}
                onClick={() => selectProjectTab('settings')}
              >
                {messages.app.tabs.settings}
              </button>
            </div>

            {projectTab === 'board' && <KanbanBoard messages={messages} repo={selected} />}
            {projectTab === 'queue' && <WorkflowQueue messages={messages} repo={selected} />}
            {projectTab === 'graph' && <CommitGraph messages={messages} repo={selected} />}
            {projectTab === 'settings' && (
              <ProjectSettings
                messages={messages}
                repo={selected}
                onChange={updateSelectedRepo}
                onRemove={removeSelectedRepo}
              />
            )}
          </div>
        )}
      </main>
    </div>
  )
}
