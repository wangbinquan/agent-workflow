// RFC-202 / RFC-739 — a task that ends closes the questions and reviews that still wait on it, in the daemon as it runs.
//
// The sweep has behaviour tests of its own (`rfc202-lifecycle-exits`), and so has what the consumer of the task's end asks of it
// (`rfc739-task-lifecycle-consumers`). That the daemon joins the two was only read from its source until RFC-739
// (`rfc202-source-locks`): RFC-735 took the call out, and every test stayed green. Here the daemon is the program that
// `agent-workflow start` runs. The rows are what a task leaves that waits on people; the end is a cancel over HTTP.
import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { currentSqlitePath } from '@/platform/persistence/databaseProviderRuntime'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertClarifyRoundRaw } from './clarify-fixtures'
import { removeTempDirSync } from './fixtures/tempDir'
import {
  DAEMON_READY_TIMEOUT_MS,
  DAEMON_TEST_TIMEOUT_MS,
  firstAdministratorSession,
  stopIsolatedDaemon,
  waitForReady,
} from './helpers/daemonProcess'
import { eventually } from './helpers/eventually'
import { nodeRunFixture, readNodeRunFixtures, taskFixture, workflowFixture } from './helpers/model'
import { resolveBackendCliCommand } from './helpers/releaseUpgrade/cliCommand'
import { openDb } from './helpers/sqliteDatabase'

/** A task that waits on a question of an agent, on one to the designer of a connection, and on a review. */
async function seedWaitingTask(db: PersistenceDb, workspace: string) {
  const [workflowId, taskId] = [ulid(), ulid()]
  const now = Date.now()
  await workflowFixture(db, {
    id: workflowId,
    name: 'waits on people',
    definition: '{}',
    createdAt: now,
    updatedAt: now,
  })
  await taskFixture(db, {
    id: taskId,
    name: 'waits on people',
    workflowId,
    workflowSnapshot: '{}',
    repoPath: workspace,
    worktreePath: workspace,
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'awaiting_human',
    inputs: '{}',
    startedAt: now,
  })
  const waits = async (nodeId: string, status: 'awaiting_human' | 'awaiting_review') => {
    const id = ulid()
    await nodeRunFixture(db, {
      id,
      taskId,
      nodeId,
      status,
      retryIndex: 0,
      iteration: 0,
      startedAt: now,
    })
    return id
  }
  for (const [kind, nodeId] of [
    ['self', 'clarify'],
    ['cross', 'cross-clarify'],
  ] as const) {
    const nodeRunId = await waits(nodeId, 'awaiting_human')
    await insertClarifyRoundRaw(db, {
      id: ulid(),
      taskId,
      kind,
      askingNodeId: 'asker',
      askingNodeRunId: nodeRunId,
      ...(kind === 'cross' ? { designerNodeId: 'designer' } : {}),
      intermediaryNodeId: nodeId,
      intermediaryNodeRunId: nodeRunId,
      loopIter: 0,
      iteration: 0,
      questions: JSON.stringify([{ id: 'q1', question: 'which?' }]),
      status: 'awaiting_human',
      createdAt: now,
    })
  }
  await waits('review', 'awaiting_review')
  return taskId
}

test(
  'a canceled task leaves no question and no review waiting',
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'aw-ended-task-'))
    const workspace = join(home, 'workspace')
    mkdirSync(workspace)
    const daemon = Bun.spawn({
      cmd: [...resolveBackendCliCommand(), 'start', '--port', '0'],
      env: { ...(process.env as Record<string, string>), AGENT_WORKFLOW_HOME: home },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    try {
      const { url, token } = await waitForReady(
        daemon.stdout,
        DAEMON_READY_TIMEOUT_MS,
        daemon.stderr,
        daemon,
      )
      const session = await firstAdministratorSession(url, token)
      const db = openDb({
        path: currentSqlitePath(join(home, 'database-generation.json'), join(home, 'db.sqlite')),
      })
      try {
        const taskId = await seedWaitingTask(db, workspace)
        const answer = await fetch(new URL(`/api/tasks/${taskId}/cancel`, url), {
          method: 'POST',
          headers: { authorization: `Bearer ${session}`, 'content-type': 'application/json' },
          body: '{}',
        })
        expect([answer.status, await answer.text()]).toEqual([200, expect.any(String)])

        const { clarifyRounds } = tablesOf(db)
        const left = async () => ({
          rounds: (
            await db
              .select({ kind: clarifyRounds.kind, status: clarifyRounds.status })
              .from(clarifyRounds)
              .where(eq(clarifyRounds.taskId, taskId))
          )
            .map(({ kind, status }) => `${kind} ${status}`)
            .sort(),
          runs: (await readNodeRunFixtures(db, { taskId }))
            .map(({ nodeId, status, errorMessage }) => `${nodeId} ${status} ${errorMessage}`)
            .sort(),
        })
        // The cancel ends the run of a review itself. The two questions and their runs are left to the sweep, whose reason
        // says how the task ended: they show that the daemon runs it.
        expect(
          await eventually(
            left,
            ({ rounds, runs }) => ![...rounds, ...runs].some((row) => row.includes(' awaiting_')),
            { timeoutMs: 15_000, what: 'nothing waits any more' },
          ),
        ).toEqual({
          rounds: ['cross abandoned', 'self canceled'],
          runs: [
            'clarify canceled task-canceled',
            'cross-clarify canceled task-canceled',
            'review canceled canceled-by-user',
          ],
        })
      } finally {
        db.$client.close()
      }
    } finally {
      await stopIsolatedDaemon(home, daemon)
      removeTempDirSync(home)
    }
  },
  DAEMON_TEST_TIMEOUT_MS,
)
