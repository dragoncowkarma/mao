import type { AiApiFormat, AiEffort, AiProviderKind, ProviderKindId } from '../../../core/ai/types'
import type { DesignId } from '../../../core/design-system'
import type { ThemePreference } from '../../../core/store'
import type { UiLanguage } from '../../../core/ui-language'

/**
 * What `src/components/GlobalSettings.tsx` shows.
 *
 * The model names in the provider pickers and the effort names in each preset row's picker are not
 * here: they are core's `PROVIDER_OPTIONS` labels, shown as they come. Neither is the reason main gives
 * for refusing a save, which is core's own text (see `src/i18n/index.ts`).
 */
const en = {
  heading: 'Global settings',
  description: 'Applies across every registered project.',
  appearance: 'Appearance',
  /** The theme toggles, keyed like `ThemePreference`. */
  themeOptions: {
    light: 'Light',
    dark: 'Dark',
    system: 'System',
  } satisfies Record<ThemePreference, string>,
  /** Quotes `themeOptions.system` — keep the two in step. */
  themeSystemHint: '"System" follows your OS light/dark setting and updates automatically if it changes.',
  githubToken: 'GitHub token',
  /** A classic token's prefix: a format hint, so it is the same in every language. */
  githubTokenPlaceholder: 'ghp_...',
  aiProviders: 'AI Providers',
  addProvider: '+ Add provider',
  noProviders: 'No AI providers registered yet.',
  saveChanges: 'Save changes',
  saved: 'Saved',
  /**
   * Why Save was refused before anything reached the main process. Every one that applies is joined
   * with a space into a single line, so each has to be a complete sentence.
   */
  validation: {
    /** Stands in for a blank name in `apiKeyMissing` and `commandMissing`. */
    unnamedProvider: 'Unnamed provider',
    nameRequired: 'Every AI provider needs a name.',
    duplicateName: (name: string) => `Duplicate provider name: "${name}".`,
    apiKeyMissing: (provider: string) => `"${provider}" is an API provider but has no API key.`,
    commandMissing: (provider: string) => `"${provider}" is a CLI provider but has no command.`,
  },

  // One provider's card.
  providerNamePlaceholder: 'Name',
  /** How MAO reaches a provider, keyed like `AiProviderKind`. Technical terms, kept as written. */
  kindOptions: { api: 'API (BYOK)', cli: 'CLI' } satisfies Record<AiProviderKind, string>,
  /** The request format an API provider speaks, keyed like `AiApiFormat`. */
  apiFormatOptions: {
    anthropic: 'Anthropic',
    openai: 'OpenAI-compatible',
  } satisfies Record<AiApiFormat, string>,
  apiKeyPlaceholder: 'API key',
  commandPlaceholder: 'Command (e.g. claude)',
  /**
   * Which CLI a CLI provider drives, keyed like `ProviderKindId`. The picker lists these keys in the
   * order written here, so every language keeps it. Antigravity, Claude and Codex are product names and
   * stay as they are; only `custom` is a word.
   */
  toolOptions: {
    antigravity: 'Antigravity (agy)',
    claude: 'Claude',
    codex: 'Codex',
    custom: 'Custom',
  } satisfies Record<ProviderKindId, string>,
  /**
   * The card's model picker's empty choice: the provider names no model of its own, so core falls back
   * to its active preset's model, and only without one does the tool run its own default.
   */
  modelDefault: 'Model: default',
  modelPlaceholder: 'Model (optional)',
  /** The empty choice of the card's effort picker and of each preset row's: no effort is set. */
  effortUnset: 'Effort: —',
  /**
   * The card's own effort levels. Identical to English in every language on purpose: they mirror the
   * labels core's `PROVIDER_OPTIONS` gives each preset row's effort picker, which are shown as they come
   * and not localized anywhere, so translating these would name one level two ways on the same card.
   */
  effortOptions: {
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'X-High',
    max: 'Max',
  } satisfies Partial<Record<AiEffort, string>>,
  /** Removes the provider on its card, or the preset in its row. */
  remove: 'Remove',
  allowedStages: 'Allowed stages:',
  allStagesUnrestricted: '(all stages — unrestricted)',
  /** `stages` are names from `common.stages`, already in this language. */
  restrictedTo: (stages: string[]) => `restricted to: ${stages.join(', ')}`,
  /** The toggle that shows or hides the card's presets. */
  presets: 'Model / Effort presets',
  addPreset: '+ Add preset',
  /** Quotes `addPreset` — keep the two in step. */
  noPresets: 'No presets yet. Click "+ Add preset" to add one.',

  // One row of a card's presets.
  setActivePreset: 'Set as active preset',
  /** The row's model picker's empty choice. */
  selectModel: '— select model —',
  modelIdPlaceholder: 'Model ID (e.g. gpt-4o)',
  /** Shown in place of the effort picker when the chosen model takes no effort (`noEffort`). */
  noEffort: 'No effort',
  /** A saved model the catalog no longer lists, kept visible so it can be seen and changed. */
  notInCatalog: (model: string) => `${model} (not in catalog)`,
  /** A preset's saved effort the chosen model does not take. */
  notSupportedByModel: (effort: string) => `${effort} (not supported by this model)`,

  // Appearance.
  designSystem: 'Design system',
  /** The tag on the preset in use. */
  active: 'Active',
  /**
   * Each preset's badge and summary. English is core's own text (`DESIGN_PRESETS`), pinned equal by
   * `src/components/GlobalSettings.test.tsx`, so a preset reworded in core fails until every language
   * follows. The preset's name is a name and is not here: it shows as core spells it.
   */
  designPresets: {
    classic: { badge: 'Default', summary: 'Warm stone surfaces with vermilion accents and bold geometric headings.' },
    crimson: {
      badge: 'Red · Yellow',
      summary: 'Deep crimson & burgundy base paired with warm amber-gold actions and highlights.',
    },
    console: {
      badge: 'High density',
      summary: 'Cool slate & charcoal workspace with crisp 1px borders and technical telemetry.',
    },
  } satisfies Record<DesignId, { badge: string; summary: string }>,
  lightPalette: (preset: string) => `${preset} light palette`,
  darkPalette: (preset: string) => `${preset} dark palette`,
  /** Takes down a refused theme, design or language save. */
  dismiss: 'Dismiss',

  // Loading and saving the provider list.
  loadFailed:
    'The AI provider list could not be loaded, so providers cannot be saved from this pane until it is. ' +
    'Fix the config file, then retry.',
  retryLoading: 'Retry loading providers',
  /** Save with nothing edited: only a save that happened is claimed as one. */
  nothingToSave: 'Nothing to save',
  /** Save refused because the stored list never loaded: writing would replace it blind. */
  neverLoaded:
    'The stored AI provider list was never loaded, so saving these providers would replace it blind. ' +
    'Nothing was saved. Retry loading providers, then save again.',

  /**
   * The model catalog section. `reason` in the status lines is core's `MODEL_CATALOG_FAILURE_TEXT`, shared
   * with `mao providers models`, and shown as it comes.
   */
  catalog: {
    heading: 'Model catalog',
    refresh: 'Refresh model lists',
    refreshing: 'Refreshing…',
    /** The always-mounted status line while a refresh runs. */
    refreshingLists: 'Refreshing model lists…',
    intro:
      'The model pickers above combine the built-in list with what each CLI last reported; refreshing lists ' +
      'models without running or billing any.',
    /** Appended to `intro`, so each carries its own leading space. */
    autoRefreshOff: ' Automatic refresh is off, so the lists change only when refreshed here or from the CLI.',
    autoRefreshEvery: (hours: number) => ` MAO also refreshes them every ${hours} h.`,
    refreshedAt: (provider: string, count: number, date: string) =>
      `${provider}: ${count} model(s), refreshed ${date}`,
    builtIn: (provider: string) => `${provider}: built-in list`,
    lastRefreshFailed: (status: string, reason: string) => `${status} — last refresh failed: ${reason}`,
    withReason: (status: string, reason: string) => `${status} — ${reason}`,
    modelsOf: (provider: string) => `${provider} models`,
    noEffortFlag: 'no effort flag',
    refreshedOk: 'Model lists refreshed.',
    refreshedWithProblems: 'Model lists refreshed with problems — see each provider above.',
    /** Appended to either of the two above, so it carries its own leading space. */
    notPersisted: ' They could not be saved, so the rest of MAO keeps the previous lists.',
    refreshFailed: 'Could not refresh the model lists. The cached and built-in lists stay in use.',
  },
}

const ko: typeof en = {
  heading: '전역 설정',
  description: '등록된 모든 프로젝트에 적용됩니다.',
  appearance: '화면 모드',
  themeOptions: {
    light: '라이트',
    dark: '다크',
    system: '시스템',
  },
  themeSystemHint: '"시스템"은 OS의 라이트/다크 설정을 따르며, 그 설정이 바뀌면 자동으로 함께 바뀝니다.',
  githubToken: 'GitHub 토큰',
  githubTokenPlaceholder: 'ghp_...',
  aiProviders: 'AI 프로바이더',
  addProvider: '+ 프로바이더 추가',
  noProviders: '아직 등록된 AI 프로바이더가 없습니다.',
  saveChanges: '변경 사항 저장',
  saved: '저장됨',
  validation: {
    unnamedProvider: '이름 없는 프로바이더',
    nameRequired: '모든 AI 프로바이더에는 이름이 있어야 합니다.',
    duplicateName: (name) => `프로바이더 이름이 중복됩니다: "${name}".`,
    apiKeyMissing: (provider) => `API 프로바이더 "${provider}"에 API 키가 없습니다.`,
    commandMissing: (provider) => `CLI 프로바이더 "${provider}"에 명령어가 없습니다.`,
  },

  providerNamePlaceholder: '이름',
  kindOptions: { api: 'API (BYOK)', cli: 'CLI' },
  apiFormatOptions: {
    anthropic: 'Anthropic',
    openai: 'OpenAI 호환',
  },
  apiKeyPlaceholder: 'API 키',
  commandPlaceholder: '명령어 (예: claude)',
  toolOptions: {
    antigravity: 'Antigravity (agy)',
    claude: 'Claude',
    codex: 'Codex',
    custom: '사용자 지정',
  },
  modelDefault: '모델: 기본값',
  modelPlaceholder: '모델 (선택 사항)',
  effortUnset: '추론 강도: —',
  /** The same object as English — see `en.effortOptions` for why. */
  effortOptions: en.effortOptions,
  remove: '제거',
  allowedStages: '허용 단계:',
  allStagesUnrestricted: '(모든 단계 — 제한 없음)',
  restrictedTo: (stages) => `${stages.join(', ')} 단계로 제한됨`,
  presets: '모델 / 추론 강도 프리셋',
  addPreset: '+ 프리셋 추가',
  noPresets: '아직 프리셋이 없습니다. "+ 프리셋 추가"를 클릭해 추가하십시오.',

  setActivePreset: '활성 프리셋으로 설정',
  selectModel: '— 모델 선택 —',
  modelIdPlaceholder: '모델 ID (예: gpt-4o)',
  noEffort: '추론 강도 없음',
  notInCatalog: (model) => `${model} (카탈로그에 없음)`,
  notSupportedByModel: (effort) => `${effort} (이 모델에서 지원하지 않음)`,

  designSystem: '디자인 시스템',
  active: '사용 중',
  designPresets: {
    classic: { badge: '기본', summary: '따뜻한 스톤 톤 표면에 주홍색 강조와 굵은 기하학적 제목.' },
    crimson: { badge: '레드 · 옐로', summary: '짙은 크림슨·버건디 바탕에 따뜻한 앰버 골드 액션과 강조색.' },
    console: { badge: '고밀도', summary: '차가운 슬레이트·차콜 작업 공간에 선명한 1픽셀 테두리와 기술적 텔레메트리 표시.' },
  },
  lightPalette: (preset) => `${preset} 라이트 팔레트`,
  darkPalette: (preset) => `${preset} 다크 팔레트`,
  dismiss: '닫기',

  loadFailed:
    'AI 프로바이더 목록을 불러오지 못했으므로, 불러올 때까지 이 화면에서 프로바이더를 저장할 수 없습니다. ' +
    '설정 파일을 고친 다음 다시 시도하십시오.',
  retryLoading: '프로바이더 목록 다시 불러오기',
  nothingToSave: '저장할 변경 사항이 없습니다',
  neverLoaded:
    '저장된 AI 프로바이더 목록을 불러온 적이 없으므로, 이 프로바이더들을 저장하면 저장된 목록을 확인하지 않고 ' +
    '덮어쓰게 됩니다. 아무것도 저장하지 않았습니다. 프로바이더 목록을 다시 불러온 다음 저장하십시오.',

  catalog: {
    heading: '모델 카탈로그',
    refresh: '모델 목록 새로고침',
    refreshing: '새로고침 중…',
    refreshingLists: '모델 목록을 새로고침하는 중…',
    intro:
      '위의 모델 선택 목록은 기본 제공 목록과 각 CLI가 마지막으로 보고한 목록을 합친 것입니다. 새로고침은 ' +
      '모델을 실행하거나 과금하지 않고 목록만 가져옵니다.',
    autoRefreshOff: ' 자동 새로고침이 꺼져 있으므로 목록은 여기나 CLI에서 새로고침할 때만 바뀝니다.',
    autoRefreshEvery: (hours) => ` MAO는 ${hours}시간마다 자동으로도 새로고침합니다.`,
    refreshedAt: (provider, count, date) => `${provider}: 모델 ${count}개, ${date}에 새로고침됨`,
    builtIn: (provider) => `${provider}: 기본 제공 목록`,
    lastRefreshFailed: (status, reason) => `${status} — 마지막 새로고침 실패: ${reason}`,
    withReason: (status, reason) => `${status} — ${reason}`,
    modelsOf: (provider) => `${provider} 모델`,
    noEffortFlag: '추론 강도 옵션 없음',
    refreshedOk: '모델 목록을 새로고침했습니다.',
    refreshedWithProblems: '모델 목록을 새로고침했지만 문제가 있었습니다. 위의 각 프로바이더를 확인하십시오.',
    notPersisted: ' 다만 저장하지 못했으므로 MAO의 나머지 부분은 이전 목록을 계속 사용합니다.',
    refreshFailed: '모델 목록을 새로고침하지 못했습니다. 캐시된 목록과 기본 제공 목록을 계속 사용합니다.',
  },
}

export const globalSettings: Record<UiLanguage, typeof en> = { en, ko }
