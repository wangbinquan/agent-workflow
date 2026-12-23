// RFC-096 / RFC-412 — the parent of an automatic commit row is the newest finished top-level run of the node it follows; the
// detail page groups the commit under it.
//
// RFC-735: until now only a text lock held this pick (scheduler-audit-s13); no behaviour test noticed a pick of the oldest run
// or of a fan-out child.
import { expect, test } from 'bun:test'
import type { WorkflowNode } from '@agent-workflow/shared'
import { runAutoCommitPush } from '@/modules/task-execution/engine/node/commit-push/runCommitPush'
import type { AutoCommitPushPorts } from '@/modules/task-execution/application/ports/commitPush'
import { createLogger } from '@/platform/logging/logger'

type DoneRun = Awaited<ReturnType<AutoCommitPushPorts['history']['listDoneNodeRuns']>>[number]

/** The parents the commit attempts of one finished node are given. */
async function commitParents(rows: readonly DoneRun[]): Promise<(string | null)[]> {
  const parents: (string | null)[] = []
  const ports = {
    task: { id: 'task-1', branch: 'agent-workflow/task-1', baseBranch: 'main' },
    repos: [{ mountPath: '', repoPath: '/repo', worktreePath: '/worktree', baseBranch: 'main' }],
    repoGroupName: null,
    signal: undefined,
    history: { listDoneNodeRuns: async () => rows },
    runtime: { internal: async () => ({}) },
    commitAgent: { nodeId: (nodeId: string) => `commit:${nodeId}` },
    repository: { statusPorcelain: async () => ({ stdout: ' M changed.txt' }) },
    config: { repositoryPublicationTransport: {}, excludePatterns: async () => [] },
    effects: {
      runCommitPush: async (request: { parentNodeRunId: string | null }) => {
        parents.push(request.parentNodeRunId)
        return {}
      },
    },
  } as unknown as AutoCommitPushPorts
  const node = { id: 'writer', kind: 'agent-single', agentName: 'writer' } as WorkflowNode
  await runAutoCommitPush(ports, node, 0, createLogger('auto-commit-push-parent'))
  return parents
}

test('the newest top-level run is the parent: not an older one, not a newer fan-out child', async () => {
  const status = 'done'
  const older = { id: 'older', seq: 1, parentNodeRunId: null, status }
  const newer = { id: 'newer', seq: 3, parentNodeRunId: null, status }
  const child = { id: 'child', seq: 4, parentNodeRunId: 'newer', status }
  expect(await commitParents([older, newer, child])).toEqual(['newer'])
  expect(await commitParents([child, newer, older])).toEqual(['newer'])
})

test('a node without a finished run gives a commit without a parent', async () => {
  expect(await commitParents([])).toEqual([null])
})
