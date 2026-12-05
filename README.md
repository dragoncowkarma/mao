# MAO

[![CI](https://github.com/dragoncowkarma/mao/actions/workflows/ci.yml/badge.svg)](https://github.com/dragoncowkarma/mao/actions/workflows/ci.yml)

Electron dev-toolkit that lets AI agents drive a GitHub workflow — **issue → PR → review → merge** — end to end, with a maker-checker safeguard so the same AI never reviews its own work.

## Features

- **BYOK / CLI adapter** — plug in an API key (Anthropic or OpenAI-compatible) or a locally installed CLI (`claude`, `codex`, etc.) as an AI provider, via a common `AiProvider` interface. Each provider can optionally carry a `model` and an informational `effort` (low/medium/high) shown next to its work throughout the UI.
- **Maker-checker cross-verification** — the AI that handled a task's previous pipeline stage is automatically excluded from the next one, so no agent reviews or merges its own work.
- **Project sidebar** — every registered `owner/repo` is a project in the left sidebar; selecting one opens straight into its Board (issues/PRs), with Queue and per-project Settings as tabs alongside it. Global settings (GitHub token, AI providers) live in their own section, separate from per-project config (auto-trigger on/off, poll interval).
- **UI language** — English or 한국어, switchable from the language menu at the bottom of the sidebar or from Global settings, with no restart. "System" (the default) follows the OS's preferred languages and falls back to English; `mao config set-language <system|en|ko>` sets the same preference from the CLI. Messages that come from core or GitHub (store reports, permission errors, task errors, issue text) are shown as written.
- **Kanban board** — GitHub Issues/PRs synced live (manual "Refresh" button plus a "synced Xs ago" indicator), sorted urgent-first then latest-updated. Cards driven by an active workflow task show their live pipeline stage/status (queued, running, paused, failed, done) at a glance.
- **Automated pipeline** — `issue → pr → review → merge`, driven by registered AI agents:
  - **issue**: an agent drafts the issue body and files it on GitHub.
  - **pr**: a CLI agent gets a real local git checkout and edits actual project files; the diff is committed, pushed, and opened as a PR (falls back to a notes-only PR if the agent made no real edits, or if the provider is API-only).
  - **review**: an agent leaves a real PR review comment.
  - **merge**: blocked until GitHub Actions checks / commit statuses report success — merges and comments once they do.
- **Per-stage transparency** — the Queue view shows which agent/model/effort ran each completed stage plus its exact prompt and output (expandable), and while a stage is in flight shows a live "currently working" indicator with the in-progress prompt.
- **Manual task control** — each task can run fully automatically or with "auto-advance" turned off, in which case it pauses after every stage until you click "Run next stage" — useful for reviewing a stage's output before letting the pipeline continue.
- **Auto-trigger** — polls every registered repo for new open issues and enqueues them automatically (tracked via a `workflow-active` label so nothing gets processed twice). Each repo can independently disable auto-trigger or set its own poll interval from its project Settings tab.
- **Multi-repo** — register any number of `owner/repo` pairs; each queued task carries its own repo.
- **Persistence & retry** — the workflow queue survives app restarts (interrupted tasks resume), and failed tasks can be retried from the same stage with one click.
- **Queue cleanup** — finished tasks are capped (oldest dropped past 50) and can be cleared manually.
- **Autonomous Swarm CLI** — `mao swarm` coordinates Worker, Reviewer, revision, and Maintainer
  lifecycles across isolated worktrees, with persistent process tracking, bounded crash retry,
  provider cooldowns, and preservation-first cleanup.

## Getting started

```bash
npm install
npm run dev          # Electron + Vite dev server with hot reload
```

### Building

```bash
npm run build         # fast unpacked build → release/mac (or platform equivalent), for local testing
npm run dist           # full distributable: dmg + zip (mac)
npx electron-builder --win zip --linux AppImage --publish=never   # cross-build win/linux from a mac host
```

### Headless CLI and autonomous Swarm

```bash
npm run build:cli
node dist-cli/index.cjs --help
node dist-cli/index.cjs swarm --repo-root /path/to/repo --status
node dist-cli/index.cjs swarm --repo-root /path/to/repo --dry-run --once
```

The Swarm command requires `git`, an authenticated `gh` CLI, and the AI CLIs named by
the repository's role tags. The native TypeScript engine is included in `dist-cli/index.cjs`;
Python and separate script assets are unnecessary. Dispatch requires POSIX process groups.
Existing `.agents/.process_registry.json` records migrate on read, including provider cooldowns;
`--reset` explicitly discards that dispatch history. It can perform real Git/GitHub writes unless `--dry-run` or `--status`
is supplied. Runtime worktrees, logs, prompts, and the process registry stay inside the target
repository's ignored `.worktrees/` and `.agents/` paths.
The first real run records those runtime patterns only in the target checkout's local
`.git/info/exclude`; it does not edit the repository's shared `.gitignore`. `--status`
and `--dry-run` leave both the checkout and its Git metadata unchanged. `--once` polls once
and waits up to 50 minutes for its dispatched agents to complete. At the limit it stops owned
groups and exits non-zero; SIGINT/SIGTERM also terminate owned groups.

### Model catalog

The model pickers and Swarm's role tags start from a built-in model list and merge in what each CLI
reports itself: `agy models`, `codex debug models`, and for Claude the Anthropic Models API (with a saved
Anthropic-format API key) or Claude Code's model settings. The result is cached in `model-catalog.json`
in the data directory, never in `config.json`, and the GUI, `mao run` and `mao swarm` refresh it every 24
hours (`MAO_MODEL_CATALOG_TTL_HOURS`; `0` leaves refreshing to you). A refresh only lists models — it runs
and bills none — and a missing CLI, an offline machine or an unreadable answer keeps the cached and
built-in lists in use. **Settings → Model catalog → Refresh model lists** refreshes on demand, as does:

```bash
node dist-cli/index.cjs providers models          # what the pickers and Swarm accept now
node dist-cli/index.cjs providers refresh-models  # ask every CLI again (--provider codex for one)
```

### Settings

Open the app and fill in the **Settings** panel:

- **GitHub token** — a personal access token with `repo` scope (add `workflow` scope too if you want the app pushing to `.github/workflows/*`).
- **Repositories** — one or more `owner`/`repo` pairs to poll and run workflows against.
- **AI providers** — add at least one, ideally two (for real cross-verification to have somewhere to route to):
  - **API (BYOK)**: pick Anthropic or an OpenAI-compatible format, paste an API key.
  - **CLI**: a locally installed command (e.g. `claude` with args `-p`, or `codex` with args `exec`). The app appends the right flags automatically to make each known CLI behave — see [Known CLI quirks](#known-cli-quirks) below.

All settings persist locally via `electron-store` (in the OS's app-data directory) — never committed to source.

## Architecture

```
core/
  ai/               Provider adapters shared by both frontends
  github-service.ts GitHub REST calls: issue/PR fetch, branch/commit/review/merge/CI-status
  git-workspace.ts  Local git clone/branch/commit/push (child_process, no Electron dep)
  workflow-engine.ts Core state machine: queue, stage progression, agent routing, CI gate
  swarm-runner.ts   Native autonomous Swarm entrypoint
  swarm/            Lifecycle, supervision, registry, transport/worktrees and provider resolution
  auto-trigger.ts   Per-repo polling scheduler
  store.ts          Shared persistence schema and FileStore
  ui-language.ts    GUI language list and how 'system' resolves against the OS
electron/
  ipc.ts            Thin IPC delegations to core services
  main.ts / preload.ts  Electron entry points
cli/
  index.ts          Headless `mao` commands backed by core services
src/
  App.tsx           Sidebar + project tabs (Board / Queue / Graph / Settings) shell; owns the UI language
  i18n/             Message catalogs: one module per component, en + ko
  components/
    Sidebar.tsx        Project list, add-repo, link to Global settings, language menu
    KanbanBoard.tsx    Issues/PRs for the selected project, with live workflow status badges
    WorkflowQueue.tsx  Task list for the selected project: agent/model/effort, prompts,
                       manual advance/pause controls
    ProjectSettings.tsx  Per-repo auto-trigger toggle, poll interval, remove
    GlobalSettings.tsx   Theme, design, language, GitHub token, AI providers (model/effort)
scripts/
  test-workflow.ts  Standalone harness — runs WorkflowEngine + GithubService outside Electron
```

`WorkflowEngine` and `GithubService` have zero Electron dependencies, so `scripts/test-workflow.ts` can drive the whole pipeline directly under plain Node (see below) — useful for testing without the UI.

## Unit tests

```bash
npm run test        # one vitest run per project, including native Swarm regressions:
                    #   core     — WorkflowEngine stage progression, maker-checker, retry,
                    #              CI gating and manual pause/advance, all against fakes
                    #   renderer — src/ mounted in jsdom (Testing Library) against a fake
                    #              preload bridge: project selection, repo add/remove, and
                    #              slow writes that must not steal a newer selection
```

Focused runs: `npx vitest run --project core` / `npx vitest run --project renderer`.

## Testing against a real repo

Copy the env template and fill in a **throwaway test repo** (the pipeline creates real issues/branches/PRs and can merge them):

```bash
# .env.test (gitignored — never commit real tokens)
TEST_GITHUB_OWNER=
TEST_GITHUB_REPO=
TEST_GITHUB_TOKEN=
TEST_TASK_TITLE=
TEST_AI_API_FORMAT=anthropic
TEST_AI_API_KEY=
TEST_AI_MODEL=
TEST_AI_CLI_COMMAND=
TEST_AI_CLI_ARGS=
TEST_AI2_NAME=
TEST_AI2_CLI_COMMAND=
TEST_AI2_CLI_ARGS=
```

Then run:

```bash
node --experimental-strip-types --env-file=.env.test scripts/test-workflow.ts
```

This drives one task through the full pipeline and prints its final state as JSON.

## Direction and roadmap

The 2026-11 project review, the proposed long-term roadmap, a benchmark of similar tools and a
user-needs analysis live in [`docs/strategy/`](docs/strategy/README.md) (written in Korean). They are
proposals until the maintainer adopts them.

## Known limitations

- **CLI agents are full coding agents, not pure text completions.** `claude`/`codex` sometimes respond with meta-commentary ("I can't find a PR to review...") instead of the requested text, especially at the `review`/`merge` stages, which don't run inside the actual repo checkout. The `pr` stage (which does run in a real checkout with `allowToolUse`) behaves best.
- **`allowToolUse` bypasses CLI safety prompts** (`claude --dangerously-skip-permissions`, `codex -s workspace-write`) so the agent can actually write files during the `pr` stage. This only applies to that one stage/path — API providers and the other stages never get elevated access.
- **No code signing.** Builds are unsigned; macOS Gatekeeper and Windows SmartScreen will warn on first launch. Distributing beyond personal/internal use needs an Apple Developer cert (notarization) and a Windows code-signing cert.
- **CI safeguard needs GitHub Actions (or any status-API integration) on the target repo.** If no CI is configured, the merge stage treats that as "nothing to wait for" and proceeds immediately.
