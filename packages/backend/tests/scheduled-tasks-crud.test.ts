// RFC-159 T3 (PR-3b) — scheduled-task CRUD service.
//
// Locks: create validates the launch body + gates the workflow at CREATE time
// (invisible/builtin → error) + rejects required-upload workflows + computes the
// initial next_run_at; update re-gates when the result is enabled + recomputes
// next_run_at + resets consecutive_failures; row corruption is caught.
import { patchWorkflowFixture } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { beforeEach, expect, test } from 'bun:test'
import type { StartTask } from '@agent-workflow/shared'
import { eq } from 'drizzle-orm'

import { buildActor, type Actor } from './helpers/auth/actor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import {
  deleteScheduledTask,
  getScheduledTask,
  listScheduledTasks,
} from './helpers/integrationTriggerResourceBinding'
import {
  createScheduledTaskWithIntegrationTriggerResources as createScheduledTask,
  updateScheduledTaskWithIntegrationTriggerResources as updateScheduledTask,
} from './helpers/integrationTriggerResourceBinding'
import { NotFoundError, ValidationError } from '../src/platform/errors/domainErrors'
import type { CreateWorkflow } from '@agent-workflow/shared'
import { createWorkflow } from './helpers/model/resourceWrites'

const DEF: CreateWorkflow['definition'] = { $schema_version: 1, inputs: [], nodes: [], edges: [] }
const UPLOAD_DEF: CreateWorkflow['definition'] = {
  $schema_version: 1,
  inputs: [{ key: 'file', label: 'File', kind: 'upload', required: true }],
  nodes: [],
  edges: [],
}
const REQUIRED_TEXT_DEF: CreateWorkflow['definition'] = {
  $schema_version: 1,
  inputs: [{ key: 'goal', label: 'Goal', kind: 'text', required: true }],
  nodes: [],
  edges: [],
}
const TRIGGER_DEF: CreateWorkflow['definition'] = {
  $schema_version: 5,
  inputs: [],
  nodes: [
    {
      id: 'trigger-agent',
      kind: 'agent-single',
      agentId: 'agent-never-reached',
      agentName: 'not-needed-before-trigger-preflight',
      promptTemplate: 'Handle {{trigger.webhook.comment_text}}',
    },
  ],
  edges: [],
}

function actor(id: string, role: 'admin' | 'user' = 'user'): Actor {
  return buildActor({
    user: { id, username: `u-${id}`, displayName: 'U', role, status: 'active' },
    source: 'session',
  })
}

const SPEC = { kind: 'daily', at: '09:00', timezone: 'America/New_York' } as const

describeEachProvider('RFC-159 scheduled-task CRUD', (harness) => {
  let db: PersistenceDb
  let wfId = ''
  beforeEach(async () => {
    db = harness.db
    const wf = await createWorkflow(
      db,
      { name: 'wf', description: '', definition: DEF },
      { ownerUserId: 'alice', actor: actor('alice') },
    )
    wfId = wf.id
  })

  function launchBody(id = wfId) {
    return {
      workflowId: id,
      name: 'nightly',
      repoUrl: 'https://git.invalid/repo.git',
      ref: 'main',
      inputs: {},
    }
  }

  test('create: validates body, gates workflow, computes next_run_at, owner=actor', async () => {
    const created = await createScheduledTask(
      db,
      {
        name: 'daily audit',
        launchKind: 'workflow' as const,
        launchPayload: launchBody(),
        scheduleSpec: SPEC,
        enabled: true,
      },
      { actor: actor('alice') },
    )
    expect(created.ownerUserId).toBe('alice')
    expect(created.enabled).toBe(true)
    expect(created.nextRunAt).toBeGreaterThan(Date.now())
    expect(created.consecutiveFailures).toBe(0)
    expect(created.launchPayload).not.toBe(null)
    expect((created.launchPayload as StartTask).workflowId).toBe(wfId)
  })

  test('create: disabled schedule has null next_run_at', async () => {
    const created = await createScheduledTask(
      db,
      {
        name: 'x',
        launchKind: 'workflow' as const,
        launchPayload: launchBody(),
        scheduleSpec: SPEC,
        enabled: false,
      },
      { actor: actor('alice') },
    )
    expect(created.enabled).toBe(false)
    expect(created.nextRunAt).toBeNull()
  })

  test('create: invalid launch body → ValidationError (StartTaskSchema enforced)', async () => {
    await expect(
      createScheduledTask(
        db,
        // no repo source → StartTaskSchema superRefine fails (still invalid despite inputs)
        {
          name: 'x',
          launchKind: 'workflow' as const,
          launchPayload: { workflowId: wfId, name: 'x', inputs: {} },
          scheduleSpec: SPEC,
          enabled: true,
        },
        { actor: actor('alice') },
      ),
    ).rejects.toThrow()
  })

  test('create: create-time launch gate — invisible workflow → 404 (R2-b)', async () => {
    const priv = await createWorkflow(
      db,
      { name: 'p', description: '', definition: DEF },
      { ownerUserId: 'bob' },
    )
    await patchWorkflowFixture(db, { id: priv.id }, { visibility: 'private' })
    await expect(
      createScheduledTask(
        db,
        {
          name: 'x',
          launchKind: 'workflow' as const,
          launchPayload: launchBody(priv.id),
          scheduleSpec: SPEC,
          enabled: true,
        },
        { actor: actor('alice') },
      ),
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  test('create: workflow with a REQUIRED upload input → scheduled-task-upload-required', async () => {
    const up = await createWorkflow(
      db,
      { name: 'up', description: '', definition: UPLOAD_DEF },
      { ownerUserId: 'alice', actor: actor('alice') },
    )
    let err: unknown
    try {
      await createScheduledTask(
        db,
        {
          name: 'x',
          launchKind: 'workflow' as const,
          launchPayload: launchBody(up.id),
          scheduleSpec: SPEC,
          enabled: true,
        },
        { actor: actor('alice') },
      )
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(ValidationError)
    expect((err as ValidationError).code).toBe('scheduled-task-upload-required')
  })

  test('create: missing required workflow input → workflow-inputs-invalid', async () => {
    const required = await createWorkflow(
      db,
      {
        name: 'required-input',
        description: '',
        definition: REQUIRED_TEXT_DEF,
      },
      { ownerUserId: 'alice', actor: actor('alice') },
    )
    let err: unknown
    try {
      await createScheduledTask(
        db,
        {
          name: 'x',
          launchKind: 'workflow' as const,
          launchPayload: launchBody(required.id),
          scheduleSpec: SPEC,
          enabled: true,
        },
        { actor: actor('alice') },
      )
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(ValidationError)
    expect((err as ValidationError).code).toBe('workflow-inputs-invalid')
  })

  test('RFC-292: create rejects a trigger-dependent workflow before persisting the schedule', async () => {
    const triggerWorkflow = await createWorkflow(
      db,
      { name: 'trigger-only', description: '', definition: TRIGGER_DEF },
      { ownerUserId: 'alice', actor: actor('alice') },
    )
    await expect(
      createScheduledTask(
        db,
        {
          name: 'cannot-run-without-webhook',
          launchKind: 'workflow' as const,
          launchPayload: launchBody(triggerWorkflow.id),
          scheduleSpec: SPEC,
          enabled: true,
        },
        { actor: actor('alice') },
      ),
    ).rejects.toMatchObject({ code: 'trigger-context-missing' })
    expect(await listScheduledTasks(db)).toEqual([])
  })

  test('update: re-enabling recomputes next_run_at and resets consecutive_failures', async () => {
    const created = await createScheduledTask(
      db,
      {
        name: 'x',
        launchKind: 'workflow' as const,
        launchPayload: launchBody(),
        scheduleSpec: SPEC,
        enabled: false,
      },
      { actor: actor('alice') },
    )
    const { scheduledTasks } = tablesOf(db)
    // simulate a prior failure streak on the disabled row
    await db
      .update(scheduledTasks)
      .set({ consecutiveFailures: 5 })
      .where(eq(scheduledTasks.id, created.id))
    const updated = await updateScheduledTask(
      db,
      created.id,
      { enabled: true },
      { actor: actor('alice') },
    )
    expect(updated.enabled).toBe(true)
    expect(updated.nextRunAt).toBeGreaterThan(Date.now())
    expect(updated.consecutiveFailures).toBe(0)
  })

  test('update: disabling clears next_run_at', async () => {
    const created = await createScheduledTask(
      db,
      {
        name: 'x',
        launchKind: 'workflow' as const,
        launchPayload: launchBody(),
        scheduleSpec: SPEC,
        enabled: true,
      },
      { actor: actor('alice') },
    )
    const updated = await updateScheduledTask(
      db,
      created.id,
      { enabled: false },
      { actor: actor('alice') },
    )
    expect(updated.nextRunAt).toBeNull()
  })

  test('RFC-292: payload replacement cannot park a trigger-dependent schedule while disabled', async () => {
    const created = await createScheduledTask(
      db,
      {
        name: 'x',
        launchKind: 'workflow' as const,
        launchPayload: launchBody(),
        scheduleSpec: SPEC,
        enabled: false,
      },
      { actor: actor('alice') },
    )
    const triggerWorkflow = await createWorkflow(
      db,
      { name: 'trigger-update', description: '', definition: TRIGGER_DEF },
      { ownerUserId: 'alice', actor: actor('alice') },
    )
    await expect(
      updateScheduledTask(
        db,
        created.id,
        { launchPayload: launchBody(triggerWorkflow.id) },
        { actor: actor('alice') },
      ),
    ).rejects.toMatchObject({ code: 'trigger-context-missing' })
    expect((await getScheduledTask(db, created.id))?.launchPayload).toMatchObject({
      workflowId: wfId,
    })
  })

  test('update: unknown id → NotFoundError', async () => {
    await expect(
      updateScheduledTask(db, 'nope', { name: 'y' }, { actor: actor('alice') }),
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  test('delete removes the row; list reflects it', async () => {
    const created = await createScheduledTask(
      db,
      {
        name: 'x',
        launchKind: 'workflow' as const,
        launchPayload: launchBody(),
        scheduleSpec: SPEC,
        enabled: true,
      },
      { actor: actor('alice') },
    )
    expect((await listScheduledTasks(db)).length).toBe(1)
    await deleteScheduledTask(db, created.id)
    expect(await getScheduledTask(db, created.id)).toBeNull()
    expect((await listScheduledTasks(db)).length).toBe(0)
  })

  test('corrupt JSON degrades the field instead of throwing (RFC-165 F18/N3)', async () => {
    // Pre-RFC-165 this threw `scheduled-task-row-corrupt` and ONE bad row took
    // down the whole list. Now the bad column degrades to null + a per-field
    // migrationError while the row stays readable / repairable / deletable.
    const created = await createScheduledTask(
      db,
      {
        name: 'x',
        launchKind: 'workflow' as const,
        launchPayload: launchBody(),
        scheduleSpec: SPEC,
        enabled: true,
      },
      { actor: actor('alice') },
    )
    const { scheduledTasks } = tablesOf(db)
    await db
      .update(scheduledTasks)
      .set({ scheduleSpec: '{bad json' })
      .where(eq(scheduledTasks.id, created.id))
    const got = await getScheduledTask(db, created.id)
    expect(got).not.toBe(null)
    expect(got!.scheduleSpec).toBe(null)
    expect(got!.launchPayload).not.toBe(null) // healthy column untouched
    expect(got!.migrationError?.scheduleSpec ?? '').toContain('invalid-json')
    // …and it does not take down the LIST either.
    const all = await listScheduledTasks(db)
    expect(all.some((s) => s.id === created.id)).toBe(true)
  })
})
