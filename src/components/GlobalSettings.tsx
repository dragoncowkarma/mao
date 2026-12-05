import { useEffect, useMemo, useRef, useState } from 'react'
import { electronApi } from '../electron-api'
import type { AgentStage, AiProviderConfig, ModelEffortPreset, ProviderKindId } from '../../core/ai/types'
import {
  DISCOVERABLE_PROVIDER_KINDS,
  MODEL_CATALOG_FAILURE_TEXT,
  catalogModelRows,
  effortOptionsForModel,
  providerOptionsWithCatalog,
  type DiscoverableProviderKind,
  type EffortOption,
  type ModelCatalogView,
  type ModelOption,
  type ProviderOptions,
} from '../../core/ai/provider-options'
import { DEFAULT_DESIGN_ID, DESIGN_PRESETS, type DesignId } from '../../core/design-system'
import type { ThemePreference } from '../../core/store'
import { LANGUAGE_PREFERENCES, type LanguagePreference } from '../../core/ui-language'
import { LANGUAGE_NAMES, uiLanguageFor, wordIn, type Messages, type Wording } from '../i18n'

const ALL_STAGES: AgentStage[] = ['issue', 'pr', 'review', 'merge']

interface GlobalSettingsProps {
  /** Every string this pane shows, in the language the operator picked. */
  messages: Messages
  theme: ThemePreference
  onThemeChange: (theme: ThemePreference) => void | Promise<void>
  /** The stored language preference — the same state the sidebar's language menu edits. */
  language: LanguagePreference
  onLanguageChange: (language: LanguagePreference) => void | Promise<void>
  design?: DesignId
  onDesignChange?: (design: DesignId) => void | Promise<void>
  appearanceError?: string
  onDismissAppearanceError?: () => void
}

const THEME_OPTIONS: ThemePreference[] = ['light', 'dark', 'system']

function emptyProvider(): AiProviderConfig {
  return { id: crypto.randomUUID(), name: '', kind: 'api', apiFormat: 'anthropic' }
}

function emptyPreset(): ModelEffortPreset {
  return { id: crypto.randomUUID(), model: '' }
}

function validateProviders(providers: AiProviderConfig[], messages: Messages): string[] {
  const text = messages.globalSettings.validation
  const errors: string[] = []
  const seenNames = new Set<string>()

  for (const p of providers) {
    const name = p.name.trim()
    const label = name || text.unnamedProvider

    if (!name) {
      errors.push(text.nameRequired)
    } else {
      const key = name.toLowerCase()
      if (seenNames.has(key)) errors.push(text.duplicateName(name))
      seenNames.add(key)
    }

    if (p.kind === 'api' && !p.apiKey?.trim()) errors.push(text.apiKeyMissing(label))
    if (p.kind === 'cli' && !p.command?.trim()) errors.push(text.commandMissing(label))
  }

  return errors
}

/**
 * The catalog's models plus the one already saved when the catalog does not list it. A `<select>` whose
 * value matches no option shows its first option instead, so a stored model a refresh no longer lists, or
 * an earlier generation the built-in list retired, would read as "Model: default" — and a save made for any
 * other reason would look like it kept a setting it could not even show.
 */
function withSelectedModel(
  models: readonly ModelOption[],
  selected: string | undefined,
  messages: Messages,
): ModelOption[] {
  if (!selected || models.some((model) => model.value === selected)) return [...models]
  return [...models, { value: selected, label: messages.globalSettings.notInCatalog(selected) }]
}

/**
 * The same guard for a preset's effort. The choices narrow to the chosen model's levels, so a preset saved
 * before that (Luna with `ultra`) would otherwise read "Effort: —" while the saved level is still sent —
 * and rejected by the CLI. Shown as what it is, it can be seen and changed.
 */
function withSelectedEffort(
  efforts: readonly EffortOption[],
  selected: string | undefined,
  messages: Messages,
): EffortOption[] {
  if (!selected || efforts.length === 0 || efforts.some((effort) => effort.value === selected)) return [...efforts]
  return [
    ...efforts,
    { value: selected as EffortOption['value'], label: messages.globalSettings.notSupportedByModel(selected) },
  ]
}

/**
 * One line per provider: where its list came from and when, and why the last refresh did not help. The
 * reason is core's own wording (`MODEL_CATALOG_FAILURE_TEXT`, which `mao providers models` prints too), so
 * it is shown as it comes; the line around it is the catalog's.
 */
function catalogStatus(
  kind: DiscoverableProviderKind,
  catalog: ModelCatalogView | undefined,
  messages: Messages,
): string {
  const text = messages.globalSettings.catalog
  const label = messages.globalSettings.toolOptions[kind]
  const entry = catalog?.providers[kind]
  const attempt = catalog?.attempts[kind]
  const base = entry
    ? text.refreshedAt(label, entry.models.length, new Date(entry.updatedAt).toLocaleString(messages.dateLocales))
    : text.builtIn(label)
  if (!attempt || attempt.outcome === 'updated') return base
  const reason = MODEL_CATALOG_FAILURE_TEXT[attempt.reason ?? 'unexpected-error']
  return attempt.outcome === 'failed' ? text.lastRefreshFailed(base, reason) : text.withReason(base, reason)
}

// ─── Preset row ────────────────────────────────────────────────────────────────

interface PresetRowProps {
  messages: Messages
  preset: ModelEffortPreset
  /** The kind's options with the refreshed catalog merged in; absent for a provider with no kind. */
  kindOptions?: ProviderOptions
  isSelected: boolean
  onSelect: () => void
  onChange: (patch: Partial<ModelEffortPreset>) => void
  onRemove: () => void
}

function PresetRow({ messages, preset, kindOptions, isSelected, onSelect, onChange, onRemove }: PresetRowProps) {
  const catalogModels = kindOptions?.models ?? []
  const modelOpts = catalogModels.length > 0 ? withSelectedModel(catalogModels, preset.model, messages) : []
  const effortOpts = withSelectedEffort(
    kindOptions ? effortOptionsForModel(kindOptions, preset.model) : [],
    preset.effort,
    messages,
  )

  const selectedModelOpt = modelOpts.find((m) => m.value === preset.model)
  const noEffort = selectedModelOpt?.noEffort ?? false
  const showEffort = effortOpts.length > 0 && !noEffort

  return (
    <div className={`preset-row ${isSelected ? 'preset-row-active' : ''}`}>
      <input
        type="radio"
        checked={isSelected}
        onChange={onSelect}
        title={messages.globalSettings.setActivePreset}
        className="cursor-pointer"
      />

      {/* Model */}
      {modelOpts.length > 0 ? (
        <select
          className="input flex-1 min-w-[180px]"
          value={preset.model}
          onChange={(e) => onChange({ model: e.target.value, effort: undefined })}
        >
          <option value="">{messages.globalSettings.selectModel}</option>
          {modelOpts.map((m) => (
            <option key={m.value} value={m.value}>
              {m.label}
            </option>
          ))}
        </select>
      ) : (
        <input
          className="input flex-1 min-w-[180px]"
          placeholder={messages.globalSettings.modelIdPlaceholder}
          value={preset.model}
          onChange={(e) => onChange({ model: e.target.value })}
        />
      )}

      {/* Effort */}
      {showEffort && (
        <select
          className="input w-[140px] flex-none"
          value={preset.effort ?? ''}
          onChange={(e) =>
            onChange({ effort: (e.target.value || undefined) as ModelEffortPreset['effort'] })
          }
        >
          <option value="">{messages.globalSettings.effortUnset}</option>
          {effortOpts.map((ef) => (
            <option key={ef.value} value={ef.value}>
              {ef.label}
            </option>
          ))}
        </select>
      )}
      {noEffort && (
        <span className="text-muted text-xs w-[140px] flex-none pl-1">
          {messages.globalSettings.noEffort}
        </span>
      )}

      <button onClick={onRemove} className="btn btn-ghost shrink-0 text-xs">
        {messages.globalSettings.remove}
      </button>
    </div>
  )
}

// ─── Provider card ─────────────────────────────────────────────────────────────

interface ProviderCardProps {
  messages: Messages
  provider: AiProviderConfig
  /** Every kind's options, refreshed catalog merged in (`providerOptionsWithCatalog`). */
  options: Record<ProviderKindId, ProviderOptions>
  onUpdate: (patch: Partial<AiProviderConfig>) => void
  onRemove: () => void
}

function ProviderCard({ messages, provider: p, options, onUpdate, onRemove }: ProviderCardProps) {
  const [presetsExpanded, setPresetsExpanded] = useState(false)

  function updatePreset(presetId: string, patch: Partial<ModelEffortPreset>) {
    const updatedPresets = (p.presets ?? []).map((pr) => (pr.id === presetId ? { ...pr, ...patch } : pr))
    const patchObj: Partial<AiProviderConfig> = { presets: updatedPresets }
    
    // If updating the active preset, sync default model and effort
    if (p.selectedPresetId === presetId) {
      const activePr = updatedPresets.find((pr) => pr.id === presetId)
      if (activePr) {
        patchObj.model = activePr.model
        patchObj.effort = activePr.effort
      }
    }
    onUpdate(patchObj)
  }

  function addPreset() {
    const newPreset = emptyPreset()
    const nextPresets = [...(p.presets ?? []), newPreset]
    const patchObj: Partial<AiProviderConfig> = { presets: nextPresets }
    if (!p.selectedPresetId) {
      patchObj.selectedPresetId = newPreset.id
    }
    onUpdate(patchObj)
    setPresetsExpanded(true)
  }

  function removePreset(presetId: string) {
    const nextPresets = (p.presets ?? []).filter((pr) => pr.id !== presetId)
    const patchObj: Partial<AiProviderConfig> = { presets: nextPresets }
    if (p.selectedPresetId === presetId) {
      const nextActive = nextPresets[0]
      patchObj.selectedPresetId = nextActive?.id
      patchObj.model = nextActive?.model ?? ''
      patchObj.effort = nextActive?.effort
    }
    onUpdate(patchObj)
  }

  function selectPreset(presetId: string) {
    const selected = (p.presets ?? []).find((pr) => pr.id === presetId)
    onUpdate({
      selectedPresetId: presetId,
      model: selected?.model ?? p.model,
      effort: selected?.effort ?? p.effort,
    })
  }

  const presetCount = p.presets?.length ?? 0
  const kindOpts = p.providerKindId ? options[p.providerKindId] : options.custom

  return (
    <div className="card flex flex-col gap-3">
      {/* ── Top row: basic fields ── */}
      <div className="flex flex-wrap items-center gap-2">
        <input
          className="input min-w-[140px] flex-1"
          placeholder={messages.globalSettings.providerNamePlaceholder}
          value={p.name}
          onChange={(e) => onUpdate({ name: e.target.value })}
        />
        <select
          className="input w-[130px] flex-none"
          value={p.kind}
          onChange={(e) => onUpdate({ kind: e.target.value as 'api' | 'cli' })}
        >
          <option value="api">{messages.globalSettings.kindOptions.api}</option>
          <option value="cli">{messages.globalSettings.kindOptions.cli}</option>
        </select>

        {p.kind === 'api' ? (
          <>
            <select
              className="input w-[150px] flex-none"
              value={p.apiFormat ?? 'anthropic'}
              onChange={(e) =>
                onUpdate({ apiFormat: e.target.value as 'anthropic' | 'openai' })
              }
            >
              <option value="anthropic">{messages.globalSettings.apiFormatOptions.anthropic}</option>
              <option value="openai">{messages.globalSettings.apiFormatOptions.openai}</option>
            </select>
            <input
              className="input min-w-[140px] flex-1"
              placeholder={messages.globalSettings.apiKeyPlaceholder}
              type="password"
              value={p.apiKey ?? ''}
              onChange={(e) => onUpdate({ apiKey: e.target.value })}
            />
          </>
        ) : (
          <>
            <input
              className="input min-w-[180px] flex-1"
              placeholder={messages.globalSettings.commandPlaceholder}
              value={p.command ?? ''}
              onChange={(e) => onUpdate({ command: e.target.value })}
            />
            <select
              className="input w-[170px] flex-none"
              value={p.providerKindId ?? 'custom'}
              onChange={(e) =>
                onUpdate({ providerKindId: e.target.value as ProviderKindId, presets: [], selectedPresetId: undefined })
              }
            >
              {(Object.keys(messages.globalSettings.toolOptions) as ProviderKindId[]).map((k) => (
                <option key={k} value={k}>
                  {messages.globalSettings.toolOptions[k]}
                </option>
              ))}
            </select>
          </>
        )}

        {/* Default Model & Effort inline fields (Restored for review point 2) */}
        {kindOpts.models.length > 0 ? (
          <select
            className="input w-[160px] flex-none"
            value={p.model ?? ''}
            onChange={(e) => onUpdate({ model: e.target.value })}
          >
            <option value="">{messages.globalSettings.modelDefault}</option>
            {withSelectedModel(kindOpts.models, p.model, messages).map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        ) : (
          <input
            className="input w-[140px] flex-none"
            placeholder={messages.globalSettings.modelPlaceholder}
            value={p.model ?? ''}
            onChange={(e) => onUpdate({ model: e.target.value })}
          />
        )}

        <select
          className="input w-[120px] flex-none"
          value={p.effort ?? ''}
          onChange={(e) =>
            onUpdate({ effort: (e.target.value || undefined) as AiProviderConfig['effort'] })
          }
        >
          <option value="">{messages.globalSettings.effortUnset}</option>
          <option value="low">{messages.globalSettings.effortOptions.low}</option>
          <option value="medium">{messages.globalSettings.effortOptions.medium}</option>
          <option value="high">{messages.globalSettings.effortOptions.high}</option>
          <option value="xhigh">{messages.globalSettings.effortOptions.xhigh}</option>
          <option value="max">{messages.globalSettings.effortOptions.max}</option>
        </select>

        <button onClick={onRemove} className="btn btn-ghost shrink-0">
          {messages.globalSettings.remove}
        </button>
      </div>

      {/* Stage restrictions — leave all unchecked to allow any stage (unrestricted). */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <span className="text-muted">{messages.globalSettings.allowedStages}</span>
        {ALL_STAGES.map((stage) => {
          const isRestricted = !!(p.allowedStages && p.allowedStages.length > 0)
          return (
            <label key={stage} className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={isRestricted ? p.allowedStages!.includes(stage) : false}
                onChange={(e) => {
                  const current = p.allowedStages && p.allowedStages.length > 0 ? p.allowedStages : []
                  const next = e.target.checked
                    ? [...current, stage]
                    : current.filter((s) => s !== stage)
                  // An empty selection means unrestricted — store as undefined to keep configs clean.
                  onUpdate({ allowedStages: next.length > 0 ? next : undefined })
                }}
              />
              {messages.common.stages[stage]}
            </label>
          )
        })}
        <span className="text-muted italic">
          {!p.allowedStages || p.allowedStages.length === 0
            ? messages.globalSettings.allStagesUnrestricted
            : messages.globalSettings.restrictedTo(p.allowedStages.map((s) => messages.common.stages[s]))}
        </span>
      </div>

      {/* ── Presets section (CLI & API) ── */}
      <div>
        <div className="flex items-center justify-between gap-2 mb-2">
          <button
            type="button"
            className="btn-disclosure flex items-center gap-1 text-xs text-muted hover:text-[var(--color-text)] transition-colors"
            onClick={() => setPresetsExpanded((v) => !v)}
          >
            <span style={{ display: 'inline-block', transform: presetsExpanded ? 'rotate(90deg)' : 'none', transition: 'transform 0.15s' }}>▶</span>
            {messages.globalSettings.presets}
            {presetCount > 0 && <span className="badge-count">{presetCount}</span>}
          </button>
          <button onClick={addPreset} className="btn btn-secondary text-xs">
            {messages.globalSettings.addPreset}
          </button>
        </div>

        {presetsExpanded && (
          <div className="flex flex-col gap-2 pl-2">
            {(p.presets ?? []).length === 0 ? (
              <p className="text-muted text-xs">{messages.globalSettings.noPresets}</p>
            ) : (
              (p.presets ?? []).map((pr) => (
                <PresetRow
                  key={pr.id}
                  messages={messages}
                  preset={pr}
                  kindOptions={p.providerKindId ? options[p.providerKindId] : undefined}
                  isSelected={p.selectedPresetId === pr.id}
                  onSelect={() => selectPreset(pr.id)}
                  onChange={(patch) => updatePreset(pr.id, patch)}
                  onRemove={() => removePreset(pr.id)}
                />
              ))
            )}
          </div>
        )}
      </div>
    </div>
  )
}

// ─── GlobalSettings ────────────────────────────────────────────────────────────

export default function GlobalSettings({
  messages,
  theme,
  onThemeChange,
  language,
  onLanguageChange,
  design = DEFAULT_DESIGN_ID,
  onDesignChange,
  appearanceError,
  onDismissAppearanceError,
}: GlobalSettingsProps) {
  const [githubToken, setGithubToken] = useState('')
  const [providers, setProviders] = useState<AiProviderConfig[]>([])
  /**
   * The provider list as stored when this pane last loaded or saved it — what the edits in `providers` are
   * derived from. Sent with every save so core refuses one that would land over a list another process
   * changed meanwhile (a `mao config import-providers` in a terminal, say), instead of deleting it and its
   * API keys (issue #73). A JSON copy, never a shared reference, so no edit can reach it, and so it
   * compares the way core compares stored values.
   */
  const [loadedProviders, setLoadedProviders] = useState<AiProviderConfig[] | undefined>(undefined)
  /** What the last Save did, worded at render: only a save that happened is claimed as one. */
  const [saveOutcome, setSaveOutcome] = useState<'saved' | 'nothing' | null>(null)
  /**
   * Why Save did not go through. MAO's own refusals (validation, the never-loaded list) are worded at
   * render so a language switch re-words them; a refusal from main is its own text.
   */
  const [saveError, setSaveError] = useState<Wording>('')
  /**
   * A save is in flight. Both clicks of a double-click would otherwise carry the same base, and the second
   * would be refused as "another process changed the list" — by the first click's own write.
   */
  const [saving, setSaving] = useState(false)
  /**
   * The provider list could not be loaded. Its own state rather than `saveError`, which every Save clears:
   * a token-only Save used to wipe the warning and leave "Saved" beside an empty pane — exactly the "no
   * providers yet" misreading the warning exists to prevent.
   */
  const [loadFailed, setLoadFailed] = useState(false)
  /**
   * Ids of providers the operator added in this pane and has not saved yet — the only editor entries a
   * reload may carry over. Anything else the editor holds came from a load, and keeping it across a newer
   * load would resurrect a provider deleted elsewhere in between, API key and all.
   */
  const unsavedAdditions = useRef(new Set<string>())
  /** Bumped per load; only the most recently started load's answer is applied (Retry clicks, StrictMode). */
  const loadGeneration = useRef(0)
  /** Whether the save error on screen is the never-loaded refusal — the one a successful load makes moot. */
  const saveErrorIsBlindRefusal = useRef(false)
  /**
   * The cached model catalog (`core/model-catalog.ts`), merged over the built-in tables below. Undefined
   * until it loads — and for good if it cannot: the built-in tables are a complete answer on their own, so
   * a failed read changes nothing but freshness and is not worth an alert.
   */
  const [catalog, setCatalog] = useState<ModelCatalogView | undefined>(undefined)
  const [catalogRefreshing, setCatalogRefreshing] = useState(false)
  /** Worded at render, like the save results, so a switch while one is showing re-words it. */
  const [catalogMessage, setCatalogMessage] = useState<Wording>('')
  const [catalogError, setCatalogError] = useState<Wording>('')
  const providerOptions = useMemo(() => providerOptionsWithCatalog(catalog), [catalog])

  useEffect(() => {
    let cancelled = false
    electronApi()
      .ai.getModelCatalog()
      .then(
        (view) => {
          if (!cancelled) setCatalog(view)
        },
        () => { /* The built-in tables stay in use; see `catalog`. */ },
      )
    return () => {
      cancelled = true
    }
  }, [])

  async function refreshCatalog() {
    if (catalogRefreshing) return
    setCatalogRefreshing(true)
    setCatalogMessage('')
    setCatalogError('')
    try {
      const report = await electronApi().ai.refreshModelCatalog()
      setCatalog(report.catalog)
      const failed = report.results.some((result) => result.outcome === 'failed')
      const persisted = report.persisted
      setCatalogMessage({
        word: (m) =>
          (failed ? m.globalSettings.catalog.refreshedWithProblems : m.globalSettings.catalog.refreshedOk) +
          // Nothing above can say this: the lines describe what was fetched, which did arrive.
          (persisted ? '' : m.globalSettings.catalog.notPersisted),
      })
    } catch {
      // Fixed wording: a rejection could quote a command line or an API response.
      setCatalogError({ word: (m) => m.globalSettings.catalog.refreshFailed })
    } finally {
      setCatalogRefreshing(false)
    }
  }

  function showSaveError(message: Wording, blindRefusal = false) {
    setSaveError(message)
    saveErrorIsBlindRefusal.current = blindRefusal
  }

  function loadProviders() {
    const generation = (loadGeneration.current += 1)
    electronApi()
      .ai.list()
      .then(
        (list) => {
          if (generation !== loadGeneration.current) return
          // A provider the operator added while the load had failed is kept as an unsaved edit on top of
          // the list now loaded, rather than silently discarded with its API key; the next Save writes both
          // against this load.
          setProviders((current) => [
            ...list,
            ...current.filter((p) => unsavedAdditions.current.has(p.id) && !list.some((loaded) => loaded.id === p.id)),
          ])
          setLoadedProviders(JSON.parse(JSON.stringify(list)) as AiProviderConfig[])
          setLoadFailed(false)
          // The refusal a Save gave while the list was missing no longer applies once it is here. Any other
          // error — a token write that failed, say — still does, and stays.
          if (saveErrorIsBlindRefusal.current) showSaveError('')
        },
        // Said, not swallowed: an empty pane after a failed load reads exactly like "no providers yet",
        // and saving from it would replace the real list blind. The error text is not shown — a parse
        // failure can quote the config file, and the GitHub token is stored in it in plain text.
        () => {
          if (generation === loadGeneration.current) setLoadFailed(true)
        },
      )
  }

  useEffect(loadProviders, [])

  function updateProvider(id: string, patch: Partial<AiProviderConfig>) {
    setProviders((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch } : p)))
  }

  function addProvider() {
    const added = emptyProvider()
    unsavedAdditions.current.add(added.id)
    setProviders((prev) => [...prev, added])
  }

  function removeProvider(id: string) {
    unsavedAdditions.current.delete(id)
    setProviders((prev) => prev.filter((p) => p.id !== id))
  }

  async function saveAll() {
    if (saving) return
    showSaveError('')

    if (validateProviders(providers, messages).length > 0) {
      // Worded at render from the providers as they were when Save was clicked.
      const attempted = providers
      showSaveError({ word: (m) => validateProviders(attempted, m).join(' ') })
      return
    }

    // Only a provider list that was edited is written. An unchanged one has nothing to say, and writing it
    // anyway let an unrelated change made elsewhere (an import in a terminal) refuse a token-only save.
    const providersChanged =
      loadedProviders === undefined
        ? providers.length > 0
        : JSON.stringify(providers) !== JSON.stringify(loadedProviders)
    if (providersChanged && loadedProviders === undefined) {
      showSaveError({ word: (m) => m.globalSettings.neverLoaded }, true)
      return
    }

    setSaving(true)
    try {
      if (providersChanged) {
        await electronApi().ai.save(providers, loadedProviders)
        // What is stored now is what was just saved, so it is the base the next save is derived from — and
        // nothing in the editor is an unsaved addition any more.
        setLoadedProviders(JSON.parse(JSON.stringify(providers)) as AiProviderConfig[])
        unsavedAdditions.current.clear()
      }
      if (githubToken) await electronApi().github.setToken(githubToken)
      // Only claim a save that happened.
      setSaveOutcome(providersChanged || githubToken ? 'saved' : 'nothing')
      setTimeout(() => setSaveOutcome(null), 1500)
    } catch (err) {
      showSaveError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div>
      <h2>{messages.globalSettings.heading}</h2>
      <p className="text-muted mb-4 text-sm">{messages.globalSettings.description}</p>

      <div className="mb-4">
        <h3 className="!mb-2">{messages.globalSettings.appearance}</h3>
        <div className="design-grid mb-4" role="group" aria-label={messages.globalSettings.designSystem}>
          {DESIGN_PRESETS.map((preset) => (
            <button
              type="button"
              key={preset.id}
              className={`design-option ${design === preset.id ? 'design-option-active' : ''}`}
              aria-pressed={design === preset.id}
              onClick={() => onDesignChange?.(preset.id)}
            >
              <div className="w-full flex items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                  {/* The preset's name is a name: shown as core spells it, in every language. */}
                  <span className="font-bold text-sm">{preset.name}</span>
                  {preset.badge && (
                    <span className="tag tag-neutral">{messages.globalSettings.designPresets[preset.id].badge}</span>
                  )}
                </div>
                {design === preset.id && <span className="tag tag-success">{messages.globalSettings.active}</span>}
              </div>
              <span className="text-muted text-xs">{messages.globalSettings.designPresets[preset.id].summary}</span>
              <div className="w-full flex flex-col gap-1 mt-1" aria-hidden="true">
                <div className="design-swatch-bar" title={messages.globalSettings.lightPalette(preset.name)}>
                  <span className="flex-1" style={{ background: preset.swatches.light.bg }} />
                  <span className="flex-1" style={{ background: preset.swatches.light.surface }} />
                  <span className="flex-1" style={{ background: preset.swatches.light.text }} />
                  <span className="flex-1" style={{ background: preset.swatches.light.accent }} />
                  <span className="flex-1" style={{ background: preset.swatches.light.highlight }} />
                </div>
                <div className="design-swatch-bar" title={messages.globalSettings.darkPalette(preset.name)}>
                  <span className="flex-1" style={{ background: preset.swatches.dark.bg }} />
                  <span className="flex-1" style={{ background: preset.swatches.dark.surface }} />
                  <span className="flex-1" style={{ background: preset.swatches.dark.text }} />
                  <span className="flex-1" style={{ background: preset.swatches.dark.accent }} />
                  <span className="flex-1" style={{ background: preset.swatches.dark.highlight }} />
                </div>
              </div>
            </button>
          ))}
        </div>
        <div className="tabs">
          {THEME_OPTIONS.map((option) => (
            <button
              key={option}
              className={`tab ${theme === option ? 'active' : ''}`}
              onClick={() => onThemeChange(option)}
            >
              {messages.globalSettings.themeOptions[option]}
            </button>
          ))}
        </div>
        <p className="text-muted -mt-2 text-xs">{messages.globalSettings.themeSystemHint}</p>
      </div>

      <div className="mb-4">
        <h3 className="!mb-2">{messages.language.label}</h3>
        {/* A labelled group, because Appearance above has a "System" button too. */}
        <div className="tabs" role="group" aria-label={messages.language.label}>
          {LANGUAGE_PREFERENCES.map((preference) => (
            <button
              key={preference}
              className={`tab ${language === preference ? 'active' : ''}`}
              aria-pressed={language === preference}
              // The name is in its own language, and says so, so a screen reader voices it correctly.
              lang={preference === 'system' ? undefined : preference}
              onClick={() => onLanguageChange(preference)}
            >
              {/* Named with what it resolves to, as in the sidebar menu — which also keeps it apart from
                  Appearance's own "System" for anyone moving through the pane's buttons by name. */}
              {preference === 'system'
                ? messages.language.systemResolved(LANGUAGE_NAMES[uiLanguageFor('system')])
                : LANGUAGE_NAMES[preference]}
            </button>
          ))}
        </div>
        <p className="text-muted -mt-2 text-xs">{messages.language.hint(LANGUAGE_NAMES[uiLanguageFor('system')])}</p>
        {/* After both groups: it reports a refused theme, design or language save alike. */}
        {appearanceError && (
          <div className="mt-2 flex items-center gap-2" role="alert">
            <span className="text-xs text-danger">{appearanceError}</span>
            {onDismissAppearanceError && (
              <button
                type="button"
                className="btn btn-secondary text-xs"
                onClick={onDismissAppearanceError}
              >
                {messages.globalSettings.dismiss}
              </button>
            )}
          </div>
        )}
      </div>

      <div className="field mb-4 max-w-[420px]">
        <label>{messages.globalSettings.githubToken}</label>
        <input
          className="input"
          placeholder={messages.globalSettings.githubTokenPlaceholder}
          type="password"
          value={githubToken}
          onChange={(e) => setGithubToken(e.target.value)}
        />
      </div>

      <div className="mb-2 flex items-center justify-between">
        <h3 className="!m-0">{messages.globalSettings.aiProviders}</h3>
        <button onClick={addProvider} className="btn btn-secondary">
          {messages.globalSettings.addProvider}
        </button>
      </div>

      <div className="mb-4 flex flex-col gap-3">
        {providers.map((p) => (
          <ProviderCard
            key={p.id}
            messages={messages}
            provider={p}
            options={providerOptions}
            onUpdate={(patch) => updateProvider(p.id, patch)}
            onRemove={() => removeProvider(p.id)}
          />
        ))}
        {loadFailed ? (
          <div className="flex flex-col items-start gap-2">
            <p className="text-xs text-danger">{messages.globalSettings.loadFailed}</p>
            <button onClick={loadProviders} className="btn btn-secondary text-xs">
              {messages.globalSettings.retryLoading}
            </button>
          </div>
        ) : (
          providers.length === 0 && <p className="text-muted">{messages.globalSettings.noProviders}</p>
        )}
      </div>

      <div className="flex items-center gap-3">
        <button onClick={saveAll} className="btn btn-primary" disabled={saving}>
          {messages.globalSettings.saveChanges}
        </button>
        {saveOutcome && (
          <span className="text-xs text-accent">
            {saveOutcome === 'saved' ? messages.globalSettings.saved : messages.globalSettings.nothingToSave}
          </span>
        )}
      </div>
      {saveError && <p className="mt-2 text-xs text-danger">{wordIn(saveError, messages)}</p>}

      <section className="mt-6" aria-labelledby="model-catalog-heading">
        <div className="mb-2 flex items-center justify-between">
          <h3 id="model-catalog-heading" className="!m-0">
            {messages.globalSettings.catalog.heading}
          </h3>
          <button onClick={refreshCatalog} className="btn btn-secondary" disabled={catalogRefreshing}>
            {catalogRefreshing ? messages.globalSettings.catalog.refreshing : messages.globalSettings.catalog.refresh}
          </button>
        </div>
        <p className="text-muted mb-2 text-xs">
          {messages.globalSettings.catalog.intro}
          {/* Only once known: the main process refreshes on its own whether or not this read succeeded. */}
          {catalog &&
            (catalog.ttlMs === null
              ? messages.globalSettings.catalog.autoRefreshOff
              : messages.globalSettings.catalog.autoRefreshEvery(Math.round((catalog.ttlMs / 3_600_000) * 100) / 100))}
        </p>
        <ul className="flex flex-col gap-1 text-xs">
          {DISCOVERABLE_PROVIDER_KINDS.map((kind) => (
            <li key={kind}>
              {/* The models themselves, so a kind no provider uses yet is still visible — the GUI half of
                  `mao providers models`, from the same rows (`catalogModelRows`). */}
              <details>
                <summary className="cursor-pointer">{catalogStatus(kind, catalog, messages)}</summary>
                <ul
                  className="mt-1 flex flex-col gap-0.5 pl-4"
                  aria-label={messages.globalSettings.catalog.modelsOf(messages.globalSettings.toolOptions[kind])}
                >
                  {catalogModelRows(kind, catalog).map((row) => (
                    <li key={row.id}>
                      <span className="font-mono">{row.id}</span>{' '}
                      <span className="text-muted">
                        {row.efforts.length > 0 ? row.efforts.join(', ') : messages.globalSettings.catalog.noEffortFlag}
                      </span>
                    </li>
                  ))}
                </ul>
              </details>
            </li>
          ))}
        </ul>
        {/* Always mounted, so a screen reader announces each change, the busy state included. */}
        <p className="mt-2 text-xs text-accent" role="status">
          {catalogRefreshing ? messages.globalSettings.catalog.refreshingLists : wordIn(catalogMessage, messages)}
        </p>
        {catalogError && (
          <p className="mt-2 text-xs text-danger" role="alert">
            {wordIn(catalogError, messages)}
          </p>
        )}
      </section>
    </div>
  )
}
