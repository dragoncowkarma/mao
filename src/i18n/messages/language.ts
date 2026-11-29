import type { UiLanguage } from '../../../core/ui-language'

/**
 * The language pickers themselves — the sidebar menu's and Global settings'. The languages' own names
 * are not here: they are `LANGUAGE_NAMES`, which stay the same whichever language is showing.
 */
const en = {
  label: 'Language',
  /**
   * Both pickers' option for `'system'`, naming the language it currently resolves to — which also keeps
   * it apart from Appearance's own "System" for anyone moving through Global settings' buttons by name.
   */
  systemResolved: (language: string) => `System (${language})`,
  hint: (language: string) =>
    `"System" follows your OS's preferred languages — currently ${language}. A language MAO has no ` +
    'translation for falls back to English.',
  /**
   * App's appearance alert, about the language: a pick that was refused (the window has already fallen
   * back to what the store holds) or a read that failed at startup (it follows "System"). `reason` is
   * core's own words, shown as they came.
   */
  saveFailed: (reason: string) => `Could not save the language preference: ${reason}`,
  loadFailed: (reason: string) => `Could not read the language preference, so MAO follows "System": ${reason}`,
}

const ko: typeof en = {
  label: '언어',
  systemResolved: (language) => `시스템 (${language})`,
  hint: (language) =>
    `"시스템"은 OS의 선호 언어를 따릅니다(현재 ${language}). MAO에 번역이 없는 언어는 영어로 표시됩니다.`,
  saveFailed: (reason) => `언어 설정을 저장하지 못했습니다: ${reason}`,
  loadFailed: (reason) => `언어 설정을 읽지 못해 "시스템"을 따릅니다: ${reason}`,
}

export const language: Record<UiLanguage, typeof en> = { en, ko }
