import { StrictMode } from 'react'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import App from '../App'
import CommitGraph from './CommitGraph'
import { createElectronApiStub } from '../test/electron-api-stub'
import type { CommitGraphData, GraphCommit } from '../../core/commit-graph'
import type { RepoRef } from '../../core/workflow-engine'
import { MESSAGES, type Messages } from '../i18n'

const repo: RepoRef = { owner: 'acme', repo: 'widgets' }

function commit(sha: string, parents: string[], message: string, minute: number): GraphCommit {
  return {
    sha,
    parents,
    message,
    author: 'Octo Cat',
    date: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
    url: `https://github.com/acme/widgets/commit/${sha}`,
  }
}

const graph: CommitGraphData = {
  defaultBranch: 'main',
  branches: [
    { name: 'main', sha: 'merge000' },
    { name: 'workflow/7-fix', sha: 'feat0000' },
  ],
  commits: [
    commit('base0000', [], 'Initial commit', 1),
    commit('feat0000', ['base0000'], 'Fix the widget', 2),
    commit('merge000', ['base0000', 'feat0000'], 'Merge pull request #8', 3),
  ],
  omittedBranches: 0,
  branchListComplete: true,
  historyTruncated: false,
  truncatedCommits: [],
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe('CommitGraph', () => {
  it('lists commits newest first with their branch labels, short SHA and a link to GitHub', async () => {
    const stub = createElectronApiStub()
    stub.fetchCommitGraph.mockResolvedValue(graph)
    render(<CommitGraph messages={MESSAGES.en} repo={repo} />)

    const list = await screen.findByRole('list', { name: 'Commit graph for acme/widgets' })
    const rows = within(list).getAllByRole('listitem')
    expect(rows.map((row) => within(row).getByRole('link').textContent)).toEqual([
      'Merge pull request #8',
      'Fix the widget',
      'Initial commit',
    ])
    expect(within(rows[0]).getByText('main')).toBeInTheDocument()
    expect(within(rows[1]).getByText('workflow/7-fix')).toBeInTheDocument()
    expect(within(rows[0]).getByText('merge00')).toBeInTheDocument()
    expect(within(rows[0]).getByRole('link').getAttribute('href')).toBe(
      'https://github.com/acme/widgets/commit/merge000',
    )
    expect(screen.getByText('3 commits · 2 branches')).toBeInTheDocument()
    expect(stub.fetchCommitGraph).toHaveBeenCalledWith('acme', 'widgets')
  })

  it('stamps each commit with its time of day, not only its date', async () => {
    // Local-time ISO strings, so both commits fall on one calendar day in whatever zone the test runs.
    const stub = createElectronApiStub()
    stub.fetchCommitGraph.mockResolvedValue({
      ...graph,
      branches: [{ name: 'main', sha: 'late0000' }],
      commits: [
        { ...commit('early000', [], 'Morning fix', 0), date: '2026-03-04T10:05:00' },
        { ...commit('late0000', ['early000'], 'Evening merge', 0), date: '2026-03-04T17:45:00' },
      ],
    })
    render(<CommitGraph messages={MESSAGES.en} repo={repo} />)

    const list = await screen.findByRole('list', { name: 'Commit graph for acme/widgets' })
    const [late, early] = within(list).getAllByRole('listitem')
    expect(late.textContent).toMatch(/17:45/)
    expect(early.textContent).toMatch(/10:05/)
  })

  it('shows the error when the graph cannot be loaded', async () => {
    const stub = createElectronApiStub()
    stub.fetchCommitGraph.mockRejectedValue(new Error('GitHub token is not set'))
    render(<CommitGraph messages={MESSAGES.en} repo={repo} />)
    expect(await screen.findByText('GitHub token is not set')).toBeInTheDocument()
  })

  it('says how many branches it left out instead of passing the window off as the whole history', async () => {
    const stub = createElectronApiStub()
    stub.fetchCommitGraph.mockResolvedValue({ ...graph, omittedBranches: 5, branchListComplete: false })
    render(<CommitGraph messages={MESSAGES.en} repo={repo} />)
    expect(await screen.findByText(/at least 5 more not drawn/)).toBeInTheDocument()
  })

  it('keeps a dashed stub for a merge parent outside the window visible beside its solid first-parent line', async () => {
    // Near the edge of the 100-commit window a PR merge often has its first parent loaded and its second not.
    const stub = createElectronApiStub()
    stub.fetchCommitGraph.mockResolvedValue({
      ...graph,
      branches: [{ name: 'main', sha: 'merge000' }],
      commits: [commit('base0000', [], 'Initial commit', 1), commit('merge000', ['base0000', 'outside0'], 'Merge pull request #9', 3)],
    })
    render(<CommitGraph messages={MESSAGES.en} repo={repo} />)
    const row = (await screen.findByText('Merge pull request #9')).closest('li')!
    const paths = [...row.querySelectorAll('svg path')]
    const dashed = paths.filter((path) => path.getAttribute('stroke-dasharray'))
    const solid = paths.filter((path) => !path.getAttribute('stroke-dasharray'))
    expect(dashed).toHaveLength(1)
    expect(solid.map((path) => path.getAttribute('d'))).not.toContain(dashed[0].getAttribute('d'))
    expect(screen.getByText('Dashed lines continue beyond the loaded history.')).toBeInTheDocument()
    expect(screen.queryByText(/more not drawn/)).toBeNull()
  })

  it('does not claim dashed lines when branches were left out but every root was loaded', async () => {
    const stub = createElectronApiStub()
    stub.fetchCommitGraph.mockResolvedValue({ ...graph, omittedBranches: 3 })
    render(<CommitGraph messages={MESSAGES.en} repo={repo} />)
    expect(await screen.findByText(/3 more not drawn/)).toBeInTheDocument()
    expect(screen.queryByText(/Dashed lines/)).toBeNull()
  })

  it('reloads on Refresh', async () => {
    const stub = createElectronApiStub()
    stub.fetchCommitGraph.mockResolvedValueOnce({ ...graph, commits: graph.commits.slice(0, 1) })
    const user = userEvent.setup()
    render(<CommitGraph messages={MESSAGES.en} repo={repo} />)
    await screen.findByText('Initial commit')
    expect(screen.queryByText('Fix the widget')).toBeNull()

    stub.fetchCommitGraph.mockResolvedValueOnce(graph)
    await user.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByText('Fix the widget')).toBeInTheDocument()
  })

  it('drops a slow answer for the previous repository after a project switch', async () => {
    const stub = createElectronApiStub()
    const slow = deferred<CommitGraphData>()
    stub.fetchCommitGraph.mockImplementationOnce(() => slow.promise)
    const other: CommitGraphData = { ...graph, commits: [commit('other000', [], 'Other repo commit', 9)], branches: [] }
    stub.fetchCommitGraph.mockResolvedValueOnce(other)

    const { rerender } = render(<CommitGraph messages={MESSAGES.en} repo={repo} />)
    rerender(<CommitGraph messages={MESSAGES.en} repo={{ owner: 'acme', repo: 'gadgets' }} />)
    await screen.findByText('Other repo commit')

    slow.resolve(graph)
    await stub.fetchCommitGraph.mock.results[0].value
    // Let the stale continuation run, then confirm it changed nothing.
    await new Promise((r) => setTimeout(r, 0))
    expect(screen.queryByText('Merge pull request #8')).toBeNull()
    expect(screen.getByText('Other repo commit')).toBeInTheDocument()
  })
})

describe('CommitGraph in another language', () => {
  it('words the counts, the cut-off notes and the list in the UI language', async () => {
    const stub = createElectronApiStub()
    stub.fetchCommitGraph.mockResolvedValue({
      ...graph,
      branches: [{ name: 'main', sha: 'merge000' }],
      commits: [commit('base0000', [], 'Initial commit', 1), commit('merge000', ['base0000', 'outside0'], 'Merge pull request #9', 3)],
      omittedBranches: 4,
      branchListComplete: false,
    })
    render(<CommitGraph messages={MESSAGES.ko} repo={repo} />)

    const text = MESSAGES.ko.commitGraph
    expect(await screen.findByRole('list', { name: text.listLabel('acme/widgets') })).toBeInTheDocument()
    expect(screen.getByText(text.counts(2, 1))).toBeInTheDocument()
    expect(screen.getByText(text.omittedBranches(1, 4, false))).toBeInTheDocument()
    expect(screen.getByText(text.truncated)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: text.refresh })).toBeInTheDocument()
    // Commit messages, branch names and authors are GitHub's, and stay as written.
    expect(screen.getByText('Merge pull request #9')).toBeInTheDocument()
  })

  it('stamps commit times in the UI language, with the OS region first, and follows a switch', async () => {
    // Node's ICU, which jsdom uses, writes these exactly; a bare formatter would ignore the language.
    const stub = createElectronApiStub()
    stub.fetchCommitGraph.mockResolvedValue({
      ...graph,
      branches: [{ name: 'main', sha: 'late0000' }],
      commits: [{ ...commit('late0000', [], 'Evening merge', 0), date: '2026-03-04T17:45:00' }],
    })
    const british: Messages = { ...MESSAGES.en, dateLocales: ['en-GB', 'en'] }
    const { rerender } = render(<CommitGraph messages={british} repo={repo} />)

    const row = (await screen.findByText('Evening merge')).closest('li')!
    expect(row.textContent).toContain('04/03/2026, 17:45')

    rerender(<CommitGraph messages={MESSAGES.ko} repo={repo} />)
    expect(row.textContent).toContain('2026. 03. 04. 17:45')
    expect(row.textContent).not.toContain('04/03/2026')
  })
})

describe('App Graph tab', () => {
  it('opens the selected project graph from its own tab', async () => {
    const stub = createElectronApiStub([repo])
    stub.fetchCommitGraph.mockResolvedValue(graph)
    const user = userEvent.setup()
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    )
    const graphTab = await screen.findByRole('button', { name: 'Graph' })
    // The board is the default tab; the graph is up to 22 REST calls and must not load until asked for.
    expect(stub.fetchCommitGraph).not.toHaveBeenCalled()
    await user.click(graphTab)
    expect(await screen.findByRole('list', { name: 'Commit graph for acme/widgets' })).toBeInTheDocument()
    expect(stub.fetchCommitGraph).toHaveBeenCalledWith('acme', 'widgets')
  })
})
