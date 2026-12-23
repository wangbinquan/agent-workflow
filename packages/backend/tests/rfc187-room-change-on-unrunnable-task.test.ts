// RFC-187 F2 — a change in the workgroup room (a message, a delivery, a new roster) is saved and wakes the parked or
// interrupted task. A task that cannot run again keeps its status and its reason: its pull request was closed, its
// workspace was reclaimed, or its folder is gone from disk.
//
// The wake used to go through the ordinary resume, which refuses exactly those three. When the room got its own
// admission the refusals were lost: the task became `pending`, no driver could take it up, and after a few seconds it was
// `interrupted` again with "room-wake-exhausted" in place of the reason the user had been shown — or it ran in a folder that
// was not there and failed. This file goes through the application's routes, so the folder check is the one production asks.

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { WorkgroupRuntimeConfig } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { createSession } from './helpers/auth/sessionStore'
import { patchTaskFixture, readTaskFixtures, taskFixture, workflowFixture } from './helpers/model'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import { createUser } from './helpers/userFixture'

const STOPPED_AT = 1_700_000_000_000
const REASON = {
  errorSummary: 'daemon-shutdown',
  errorMessage: 'The daemon stopped while the task was running.',
} as const

describeEachProviderHttpApplication(
  'RFC-187 — a room change on a task that cannot run again',
  {
    token: 'a'.repeat(64),
    opencodeVersion: '1.14.25',
    dbVersion: 1,
    tempPrefix: 'aw-rfc187-room-wake-',
  },
  (scope) => {
    let db: PersistenceDb
    let owner: { id: string; token: string }
    let taskId: string
    let root: string
    let worktree: string

    const roster = (): WorkgroupRuntimeConfig => ({
      workgroupId: 'wg1',
      workgroupName: 'squad',
      mode: 'leader_worker',
      leaderMemberId: 'm-lead',
      switches: { shareOutputs: true, directMessages: false, blackboard: false },
      maxRounds: 10,
      completionGate: false,
      instructions: '',
      goal: 'g',
      members: [
        {
          id: 'm-lead',
          memberType: 'agent',
          agentName: 'planner',
          userId: null,
          displayName: 'planner',
          roleDesc: '',
        },
        {
          id: 'm-pm',
          memberType: 'human',
          agentName: null,
          userId: owner.id,
          displayName: 'pm',
          roleDesc: '',
        },
      ],
    })

    const send = async (method: string, path: string, body: unknown): Promise<Response> =>
      (await scope.open()).app.request(`/api/workgroup-tasks/${taskId}${path}`, {
        method,
        headers: { Authorization: `Bearer ${owner.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })

    async function humanCard(): Promise<string> {
      const { workgroupAssignments } = tablesOf(db)
      const id = ulid()
      await insertOne(db, workgroupAssignments, {
        id,
        taskId,
        round: 1,
        source: 'leader',
        assigneeMemberId: 'm-pm',
        title: 'decide',
        briefMd: 'which one',
        status: 'dispatched',
        createdAt: STOPPED_AT,
        updatedAt: STOPPED_AT,
      })
      return id
    }

    const messageKinds = async (): Promise<string[]> => {
      const { workgroupMessages } = tablesOf(db)
      const rows = await db
        .select({ kind: workgroupMessages.kind })
        .from(workgroupMessages)
        .where(eq(workgroupMessages.taskId, taskId))
      return rows.map((row) => row.kind).sort()
    }

    /** Each sends one room change and proves it was saved. */
    const CHANGES: Readonly<Record<string, () => Promise<void>>> = {
      'a message': async () => {
        expect((await send('POST', '/messages', { body: 'please go on' })).status).toBe(201)
        expect(await messageKinds()).toEqual(['chat'])
      },
      'a delivery': async () => {
        const card = await humanCard()
        const response = await send('POST', `/assignments/${card}/deliver`, { body: 'the first' })
        expect(response.status).toBe(201)
        expect(await messageKinds()).toEqual(['delivery'])
        const { workgroupAssignments } = tablesOf(db)
        const [row] = await db
          .select({ status: workgroupAssignments.status })
          .from(workgroupAssignments)
          .where(eq(workgroupAssignments.id, card))
        expect(row?.status).toBe('delivered')
      },
      'a new configuration': async () => {
        expect((await send('PUT', '/config', { maxRounds: 30 })).status).toBe(200)
        expect(await messageKinds()).toEqual(['system'])
        const [task] = await readTaskFixtures(db, { id: taskId })
        expect(JSON.parse(task?.workgroupConfigJson ?? '{}')).toMatchObject({ maxRounds: 30 })
      },
      // The last human leaves: besides the ordinary wake there is one right after it (and a later one).
      'a roster without humans': async () => {
        const response = await send('PUT', '/config', { removeMemberIds: ['m-pm'] })
        expect(response.status).toBe(200)
        expect(await messageKinds()).toEqual(['system'])
      },
    }

    /** What makes the task impossible to run again. */
    const OBSTACLES: Readonly<Record<string, () => Promise<void>>> = {
      'its pull request was closed': async () => {
        await patchTaskFixture(db, { id: taskId }, { sourceTerminationFence: 'closed' })
      },
      'its workspace is being reclaimed': async () => {
        await patchTaskFixture(db, { id: taskId }, { workspacePruningAt: STOPPED_AT })
      },
      'its workspace was reclaimed': async () => {
        await patchTaskFixture(db, { id: taskId }, { workspacePrunedAt: STOPPED_AT })
      },
      'its folder is gone from disk': async () => {
        rmSync(worktree, { recursive: true })
      },
    }

    const taskRow = async () => {
      const [task] = await readTaskFixtures(db, { id: taskId })
      if (task === undefined) throw new Error('the task is gone')
      const { status, errorSummary, errorMessage, finishedAt, lifecycleEventRevision } = task
      return { status, errorSummary, errorMessage, finishedAt, lifecycleEventRevision }
    }
    const admitted = async (): Promise<string[]> => {
      const { taskExecutionIntents } = tablesOf(db)
      const rows = await db
        .select({ kind: taskExecutionIntents.kind })
        .from(taskExecutionIntents)
        .where(eq(taskExecutionIntents.taskId, taskId))
      return rows.map((row) => row.kind)
    }

    beforeEach(async () => {
      db = scope.harness.db
      root = mkdtempSync(join(tmpdir(), 'aw-rfc187-worktree-'))
      worktree = join(root, 'wt')
      mkdirSync(worktree)
      const user = await createUser(db, {
        username: 'owner187',
        displayName: 'owner187',
        role: 'user',
        password: 'longEnoughPassword',
      })
      owner = { id: user.id, token: (await createSession({ db, userId: user.id })).token }
      const workflowId = ulid()
      taskId = ulid()
      await workflowFixture(db, { id: workflowId, name: `wf-${workflowId}`, definition: '{}' })
      await taskFixture(db, {
        id: taskId,
        name: 'room187',
        workflowId,
        workflowSnapshot: '{"$schema_version":1,"inputs":[],"nodes":[],"edges":[]}',
        repoPath: root,
        worktreePath: worktree,
        baseBranch: 'main',
        branch: `agent-workflow/${taskId}`,
        status: 'interrupted',
        ...REASON,
        inputs: '{}',
        startedAt: STOPPED_AT,
        finishedAt: STOPPED_AT,
        ownerUserId: owner.id,
        workgroupId: 'wg1',
        workgroupConfigJson: JSON.stringify(roster()),
      })
    })
    afterEach(() => rmSync(root, { recursive: true, force: true }))

    for (const [change, send] of Object.entries(CHANGES)) {
      test(`${change} wakes a task that can run`, async () => {
        await send()
        expect(await admitted()).toEqual(['gate-continuation'])
        expect(await taskRow()).not.toMatchObject(REASON)
      })
      for (const [obstacle, put] of Object.entries(OBSTACLES))
        test(`${change} is saved and the task stays as it was: ${obstacle}`, async () => {
          await put()
          const before = await taskRow()
          expect(before).toMatchObject({ status: 'interrupted', ...REASON })
          await send()
          expect(await admitted()).toEqual([])
          expect(await taskRow()).toEqual(before)
        })
    }
  },
)
