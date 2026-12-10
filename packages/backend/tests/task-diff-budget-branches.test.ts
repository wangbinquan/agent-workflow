// Locks the 1 MiB budget branches of the multi-repository task diff (`taskDiffProjection`, RFC-066 PR-B T12; moved
// verbatim to task-execution's application by RFC-682).
//
// Why this file exists: the RFC-682 implementation gate (2026-12-10) mutated the header-overflow branch so that a
// header which no longer fits was written whole, past the budget; the mutant passed the backend suite, the RFC-682
// guard and the RFC-682 goldens, because no test reached that branch (the goldens' and `task-diff-multi-repo-truncation`'s
// diffs never leave less room than a header). The reads and the workspace are stubs: the projection decides the
// budget, so no database, git or filesystem is needed.
import { describe, expect, test } from 'bun:test'
import type { Task } from '@agent-workflow/shared'
import type { RepositoryWorkspaceReadQueries } from '@/modules/source-control/public/queries'
import { taskDiffProjection } from '@/modules/task-execution/application/taskRoutes/taskRouteQueries'

const MAX = 1024 * 1024
const header = (label: string) => `# === Repo: ${label} ===\n`

/** A two-member task whose members' diffs are the given texts (both members usable, neither read-only). */
async function diffOf(first: string, second: string) {
  const mounts = ['one', 'two'] as const
  const task = {
    id: 't',
    worktreePath: '/wt/t',
    baseCommit: null,
    repos: mounts.map((mountPath) => ({
      mountPath,
      worktreePath: `/wt/t/${mountPath}`,
      baseCommit: 'b'.repeat(40),
      readonly: false,
    })),
  } as unknown as Task
  const bodies: Record<string, string> = { '/wt/t/one': first, '/wt/t/two': second }
  const workspaceReads: RepositoryWorkspaceReadQueries = {
    exists: () => true,
    isGitWorkTree: async () => true,
    gitDiffSnapshot: async (path: string) => bodies[path] ?? '',
    worktreeDiff: async () => {
      throw new Error('the multi-repository branch never asks for the single-root diff')
    },
    isolationRoot: () => '/iso',
  } as unknown as RepositoryWorkspaceReadQueries
  return await taskDiffProjection({ reads: { loadTask: async () => task }, workspaceReads }, 't')
}

describe('task diff: the 1 MiB budget across members', () => {
  test('everything fits: both members with their headers, a newline closes each body', async () => {
    const result = await diffOf('first', 'second\n')
    expect(result).toEqual({
      diff: `${header('one')}first\n${header('two')}second\n`,
      baseCommit: null,
      truncated: false,
    })
  })

  test('a header that no longer fits is cut at the budget', async () => {
    // After the first member (header, body and its closing newline) five characters are left.
    const first = 'a'.repeat(MAX - header('one').length - 1 - 5)
    const result = await diffOf(first, 'second')
    expect(result.truncated).toBe(true)
    expect(result.diff).toHaveLength(MAX)
    expect(result.diff.endsWith(`\n${header('two').slice(0, 5)}`)).toBe(true)
  })

  test('a full budget stops before the next member', async () => {
    const first = 'a'.repeat(MAX - header('one').length - 1)
    const result = await diffOf(first, 'second')
    expect(result.truncated).toBe(true)
    expect(result.diff).toBe(`${header('one')}${first}\n`)
  })

  test('a body that overflows is cut at the budget', async () => {
    const result = await diffOf(`${'a'.repeat(599_999)}\n`, 'b'.repeat(600_000))
    expect(result.truncated).toBe(true)
    expect(result.diff).toHaveLength(MAX)
    expect(
      result.diff.startsWith(`${header('one')}${'a'.repeat(599_999)}\n${header('two')}b`),
    ).toBe(true)
  })
})
