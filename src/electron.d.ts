import type { AiProviderConfig } from '../core/ai/types'
import type { DiscoverableProviderKind, ModelCatalogView } from '../core/ai/provider-options'
import type { ModelCatalogRefreshReport } from '../core/model-catalog'
import type { GithubTask, GithubTaskDetail } from '../core/github-service'
import type { CommitGraphData } from '../core/commit-graph'
import type { RepoWorkflowCapability } from '../core/repo-capabilities'
import type { QueueRecoveryOutcome, QueueRecoveryState, QueuedTask, RepoRef, RunOverride } from '../core/workflow-engine'
import type { AutoTriggerStatus } from '../core/auto-trigger'
import type { DesignId, StoredValueProblem, ThemePreference } from '../core/store'
import type { LanguagePreference } from '../core/ui-language'
import type { SelfUpdateCheck } from '../core/self-update'

export interface AppUpdateCheck extends SelfUpdateCheck {
  runningTaskCount: number
}

declare global {
  interface Window {
    electronAPI: {
      platform: string
      app: {
        checkUpdate: () => Promise<AppUpdateCheck>
        relaunch: (force?: boolean) => Promise<void>
        /** Stored values the main process could not use and answered with a schema default instead. */
        storeProblems: () => Promise<StoredValueProblem[]>
      }
      ai: {
        list: () => Promise<AiProviderConfig[]>
        /** `base` is the list the editor loaded: the save is refused if the stored list moved since. */
        save: (providers: AiProviderConfig[], base?: AiProviderConfig[]) => Promise<AiProviderConfig[]>
        run: (providerId: string, prompt: string) => Promise<string>
        /** The cached model catalog; merge it over the built-in tables with `providerOptionsWithCatalog()`. */
        getModelCatalog: () => Promise<ModelCatalogView>
        /** Refreshes the given providers' model lists now (all when omitted); fixed-category results only. */
        refreshModelCatalog: (kinds?: DiscoverableProviderKind[]) => Promise<ModelCatalogRefreshReport>
      }
      github: {
        setToken: (token: string) => Promise<void>
        fetchTasks: (owner: string, repo: string) => Promise<GithubTask[]>
        fetchTaskDetail: (owner: string, repo: string, number: number) => Promise<GithubTaskDetail>
        /** A bounded, read-only window onto the repo's branch history. Laid out by core/commit-graph.ts. */
        fetchCommitGraph: (owner: string, repo: string) => Promise<CommitGraphData>
        /**
         * Rejects (leaving the stored list untouched) when a newly added repo fails the write-permission
         * preflight. Resolves with the verdict for each newly registered repo, whose `unverified` grants
         * the caller should surface — a pass is not proof of write access.
         *
         * `base` is the list the edit was computed from; core applies only what changed between the two to
         * the list stored now, so a stale mirror cannot revert another process's change (issue #73).
         */
        setRepos: (repos: RepoRef[], base?: RepoRef[]) => Promise<RepoWorkflowCapability[]>
        getRepos: () => Promise<RepoRef[]>
        autoTriggerStatus: (owner: string, repo: string) => Promise<AutoTriggerStatus>
        refreshRepo: (owner: string, repo: string) => Promise<GithubTask[]>
      }
      workflow: {
        enqueue: (title: string, repo: RepoRef, autoAdvance?: boolean) => Promise<QueuedTask>
        enqueueFromIssue: (
          owner: string,
          repo: string,
          issueNumber: number,
          autoAdvance?: boolean,
        ) => Promise<QueuedTask>
        list: () => Promise<QueuedTask[]>
        retry: (taskId: string, runOverride?: RunOverride) => Promise<QueuedTask>
        advance: (taskId: string, runOverride?: RunOverride) => Promise<QueuedTask>
        setAutoAdvance: (taskId: string, autoAdvance: boolean) => Promise<QueuedTask>
        clearCompleted: () => Promise<void>
        /** Whether unattended work is halted because the stored queue is unreadable, and why. */
        recoveryRequired: () => Promise<QueueRecoveryState>
        /** Discards an unreadable stored queue and releases the engine. Core decides the outcome. */
        confirmQueueRecovery: () => Promise<QueueRecoveryOutcome>
        /** Rewrites the stored queue from the one this process holds, conditionally. See MaoApp.resaveStoredQueue. */
        resaveQueue: () => Promise<QueueRecoveryOutcome>
        /** Clears Electron's own persistence marker after explicit operator reconciliation. Restart is still required. */
        clearPersistenceBroken: () => Promise<void>
      }
      ui: {
        getTheme: () => Promise<ThemePreference>
        setTheme: (theme: ThemePreference) => Promise<void>
        getDesign: () => Promise<DesignId>
        setDesign: (design: DesignId) => Promise<void>
        /**
         * The stored preference, normalised by the store: a value no picker can show arrives as 'system'.
         * The renderer still resolves it with `resolveUiLanguage()`, which never trusts it blindly.
         */
        getLanguage: () => Promise<LanguagePreference>
        setLanguage: (language: LanguagePreference) => Promise<void>
      }
    }
  }
}

export {}
