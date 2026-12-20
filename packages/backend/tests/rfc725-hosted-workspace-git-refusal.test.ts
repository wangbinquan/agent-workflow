// RFC-725 design §0.1 — the hosted deployment's workspace git operations are an explicit refusal.
//
// Why this file exists: both deployments used to bind source-control's local git functions; on a hosted reference
// (`cs-workspace:…`) they failed — in the hosted service image (no git on PATH, `deploy/crewstation/Dockerfile`) with
// `ENOENT`, with git on PATH with `snapshot-missing` / `worktree-diff-failed`. RFC-725 binds an explicit refusal for the
// hosted root (and the maintenance worker, which drives no task). This locks the outcome each caller gets from it, which
// is the production branch of today: the zero-delta warning swallows it (no message, no log), a rollback act reports it
// as `rollback-failed` (not `snapshot-missing`, so nothing escalates as `snapshot-lost`), and the rollback pre-check
// propagates it; the refusal is a plain error, so an HTTP request that reaches it still answers `internal-error`.
// The failure text differs from today's (`Executable not found in $PATH: "git"`); every path that reaches it needs a
// historical pre-snapshot checkpoint, which no code writes since RFC-130 (design §1).
import { wsRef } from './helpers/workspaceRefs'
import { describe, expect, test } from 'bun:test'

import { DomainError } from '@/platform/errors/domainErrors'
import { createUnavailableWorkspaceGitOperations } from '@/modules/source-control/composition'
import { createHostedWorkspaceLocations } from '@/modules/source-control/infrastructure/crewstation/workspaceLocations'
import { rollbackNodeRunWorktrees } from '@/modules/task-execution/infrastructure/nodeRollback'
import { countCanonicalFilesChanged } from '@/modules/task-execution/infrastructure/local/canonicalDelta'
import { GateWorkspaceRollbackExecutorAdapter } from '@/modules/collaboration/infrastructure/gateWorkspaceRollbackExecutor'
import { validatedWorkspaceRollbackPlan } from '@/modules/collaboration/domain/workspaceRollbackPlan'
import { encodeReviewDecisionManifest } from '@/modules/collaboration/domain/reviewDecision'
import { createExecutionPermitRegistry } from '@/modules/task-execution/engine/kernel/permits'

const HOSTED = 'cs-workspace:01JR725HOSTED000000000000/'
const SNAPSHOT = 'a'.repeat(40)
const refusal = createUnavailableWorkspaceGitOperations('hosted')

async function rejection(work: () => Promise<unknown>) {
  try {
    await work()
  } catch (error) {
    return error
  }
  throw new Error('expected a rejection')
}

describe('RFC-725 hosted workspace git refusal', () => {
  test('every operation rejects with a plain error that names the operation and the workspace', async () => {
    for (const [operation, act] of [
      ['rollback', () => refusal.rollbackToSnapshot(wsRef(HOSTED), SNAPSHOT)],
      ['files-changed', () => refusal.filesChanged(wsRef(HOSTED), SNAPSHOT)],
      ['commit-exists', () => refusal.commitExists(wsRef(HOSTED), SNAPSHOT)],
    ] as const) {
      const error = await rejection(act)
      expect(error).toBeInstanceOf(Error)
      expect(error).not.toBeInstanceOf(DomainError)
      expect((error as { code?: unknown }).code).toBeUndefined()
      expect((error as Error).message).toBe(
        `workspace git operation '${operation}' is not available in the hosted realm (workspace '${HOSTED}')`,
      )
    }
  })

  test('a node rollback reports rollback-failed for the act and propagates the pre-check', async () => {
    const warnings: unknown[] = []
    const log = {
      warn: (message: string, fields?: unknown) => void warnings.push([message, fields]),
    }
    const target = {
      worktreePath: wsRef(HOSTED),
      repos: [{ worktreePath: wsRef(HOSTED), mountPath: '' }],
    }
    const run = { id: 'run-1', checkpoints: [{ mountPath: '', preSnapshot: SNAPSHOT }] }
    const outcome = await rollbackNodeRunWorktrees(target, run, {}, log, refusal)
    expect(outcome.attempted).toBe(false)
    expect(outcome.failures.map((failure) => failure.code)).toEqual(['rollback-failed'])
    expect(warnings.map((warning) => (warning as [string])[0])).toEqual([
      'node-run rollback failed',
    ])
    await expect(
      rollbackNodeRunWorktrees(target, run, { checkOnly: true }, log, refusal),
    ).rejects.toThrow("workspace git operation 'commit-exists' is not available")
  })

  test('the canonical delta rejects, so the zero-delta warning stays silent', async () => {
    await expect(
      countCanonicalFilesChanged([{ worktreePath: wsRef(HOSTED), baseCommit: SNAPSHOT }], refusal),
    ).rejects.toThrow("workspace git operation 'files-changed' is not available")
  })

  test('the review gate records the refused target as rollback-failed', async () => {
    const plan = validatedWorkspaceRollbackPlan({
      taskId: 'task-1',
      targets: [
        {
          sourceNodeRunId: 'run-1',
          worktreePath: HOSTED,
          worktreeDirName: '',
          snapshot: SNAPSHOT,
          ordinal: 0,
        },
      ],
    })
    const manifestJson = encodeReviewDecisionManifest({
      schemaVersion: 1,
      kind: 'review-decision',
      request: { schemaVersion: 1, gateKind: 'review', operationKind: 'decide' },
      sourceNodeRunIds: ['run-1'],
      rerunNodeRunIds: [],
      workspaceRollbackPlan: plan,
    } as never)
    const executor = new GateWorkspaceRollbackExecutorAdapter(
      { get: async () => ({ taskId: 'task-1', manifestJson }) as never },
      createExecutionPermitRegistry(),
      (worktreePath, snapshot) => refusal.rollbackToSnapshot(wsRef(worktreePath), snapshot),
    )
    const view = await executor.loadValidatedPlan({
      taskId: 'task-1',
      operationId: 'operation-1',
      planDigest: plan.digest,
    })
    const outcome = await executor.executeValidatedPlan(view)
    expect(outcome.rolledBack).toBe(false)
    expect(outcome.applicationEvidence).toBe('applied')
    expect(outcome.receipt.targets.map((target) => [target.ok, target.code])).toEqual([
      [false, 'rollback-failed'],
    ])
  })

  test('the hosted locations keep a native reference out of every volume', () => {
    const locations = createHostedWorkspaceLocations()
    // RFC-726: an unbound reference is `null` in the public signature, resolved as the empty reference was.
    expect(locations.resolve(null)).toEqual({ kind: 'host', path: '' })
    expect(locations.resolve(wsRef(`${HOSTED}worktrees/x`))).toEqual({
      kind: 'volume',
      owner: '01JR725HOSTED000000000000',
      path: '/work/worktrees/x',
      relative: 'worktrees/x',
    })
    expect<unknown>(locations.reference('01JR725HOSTED000000000000', '/work/runs/x')).toBe(
      `${HOSTED}runs/x`,
    )
  })
})
