import type { UiLanguage } from '../../../core/ui-language'

/**
 * What `src/components/CommitGraph.tsx` shows. Commit messages, authors, SHAs and ref names come from
 * GitHub and are rendered as they come.
 */
const en = {
  heading: 'Graph',
  counts: (commits: number, branches: number) => `${commits} commits · ${branches} branches`,
  loading: 'Loading…',
  refresh: 'Refresh',
  /**
   * The cap left some branches undrawn. `complete` is whether GitHub's branch list was read to the end:
   * when it was not, `omitted` is a lower bound, and the wording must say so.
   */
  omittedBranches: (shown: number, omitted: number, complete: boolean) =>
    `Showing ${shown} branches; ${complete ? '' : 'at least '}${omitted} more not drawn.`,
  /** History was cut off: a dashed stub marks a parent outside the loaded window. */
  truncated: 'Dashed lines continue beyond the loaded history.',
  noCommits: 'No commits',
  listLabel: (repo: string) => `Commit graph for ${repo}`,
}

const ko: typeof en = {
  heading: '그래프',
  counts: (commits, branches) => `커밋 ${commits}개 · 브랜치 ${branches}개`,
  loading: '불러오는 중…',
  refresh: '새로고침',
  omittedBranches: (shown, omitted, complete) =>
    `브랜치 ${shown}개만 표시합니다. 나머지 ${complete ? '' : '최소 '}${omitted}개는 그리지 않았습니다.`,
  truncated: '점선은 불러온 범위 밖으로 이어지는 이력입니다.',
  noCommits: '커밋 없음',
  listLabel: (repo) => `${repo} 커밋 그래프`,
}

export const commitGraph: Record<UiLanguage, typeof en> = { en, ko }
