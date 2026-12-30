// RFC-739 — what the hosted workspace parents follow of the running CrewStation release: a scratch owner's parent belongs to
// one release, a durable owner's parent follows the task image the release declares. The assembly root hands the capability reads
// over as they are; until then it decided both itself. A maintenance thread follows no release.
import { uncheckedRounds } from './helpers/jobOutcomes'
import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { composeRepositoryWorkspacePorts } from '@/bootstrap/repositoryWorkspacePorts'
import { composeCrewStationWorkspaceOwner } from '@/modules/source-control/composition'
import {
  releaseTaskImageOf,
  runningReleaseOf,
  type WorkspaceReleaseCapabilities,
  type WorkspaceReleaseFacts,
} from '@/modules/source-control/infrastructure/crewstation/workspaceRelease'
import { createDatabaseHostedExecutionControl } from '@/modules/system-operations/infrastructure/hostedExecutionControl'
import { sha256Hex } from '@/platform/contracts/hash'
import type {
  BusinessOperation,
  CrewStationBusinessExecution,
} from '@/platform/crewstation/businessExecution'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { describeEachProvider } from './helpers/eachProvider'

/** Capabilities that answer each read with the next of `answers`; an `Error` is a platform that does not answer. */
function capabilitiesOf(
  initial: WorkspaceReleaseFacts,
  ...answers: (WorkspaceReleaseFacts | Error)[]
): WorkspaceReleaseCapabilities & { reads: number } {
  return {
    initial,
    reads: 0,
    async read() {
      this.reads += 1
      const answer = answers.shift()
      if (answer === undefined) throw new Error('unexpected capability read')
      if (answer instanceof Error) throw answer
      return answer
    },
  }
}
const down = new Error('platform is down')
const unavailable = { releaseId: 'unavailable' }

describe('the running release', () => {
  test('a release the daemon started with is never asked for again', async () => {
    const capabilities = capabilitiesOf({ releaseId: 'release-1' })
    const release = runningReleaseOf(capabilities)
    expect([await release(), await release()]).toEqual(['release-1', 'release-1'])
    expect(capabilities.reads).toBe(0)
  })

  test('an unknown release is asked for until the platform answers, then kept', async () => {
    const capabilities = capabilitiesOf(unavailable, down, { releaseId: 'release-1' })
    const release = runningReleaseOf(capabilities)
    expect(await release()).toBeNull()
    expect(await release()).toBe('release-1')
    expect(await release()).toBe('release-1')
    expect(capabilities.reads).toBe(2)
  })
})

describe('the task image durable parents follow', () => {
  test('the declared image, read anew every time, once the platform can upgrade a parent', async () => {
    const facts = { releaseId: 'release-1' }
    const image = releaseTaskImageOf(
      capabilitiesOf(
        facts,
        { ...facts, taskRuntimeImageVersionId: 'image-1' },
        { ...facts, runtimeImageUpgrade: 1 },
        { ...facts, runtimeImageUpgrade: 1, taskRuntimeImageVersionId: null },
        { ...facts, runtimeImageUpgrade: 1, taskRuntimeImageVersionId: 'image-1' },
        { ...facts, runtimeImageUpgrade: 1, taskRuntimeImageVersionId: 'image-2' },
      ),
    )
    const answers: (string | null)[] = []
    for (let read = 0; read < 5; read++) answers.push(await image())
    expect(answers).toEqual([null, null, null, 'image-1', 'image-2'])
  })

  test('a platform that does not answer is a failure, not a release without an image', async () => {
    await expect(releaseTaskImageOf(capabilitiesOf(unavailable, down))()).rejects.toBe(down)
  })
})

describeEachProvider('RFC-739 the composed workspace owner', (harness) => {
  const lease = { epoch: 1, leaseId: 'lease', instanceId: 'instance' }
  const unused = async (): Promise<never> => {
    throw new Error('unexpected platform operation')
  }
  /** The owner a deployment composes, over a platform that does what `platform` adds to plain running parents. */
  async function composed(
    capabilities: WorkspaceReleaseCapabilities | null,
    platform: Partial<CrewStationBusinessExecution> = {},
  ) {
    const { db } = harness
    const control = createDatabaseHostedExecutionControl({ db })
    for (const phase of ['preparing', 'active'] as const)
      await control.write({
        ...lease,
        owner: lease.instanceId,
        phase,
        expiresAt: Date.now() + 60_000,
      })
    const parent = {
      id: 'parent',
      state: 'running',
      resourceState: 'ready',
      generation: 1,
    } as const
    const api: CrewStationBusinessExecution = {
      createTask: async () => parent,
      getTask: async () => parent,
      closeTask: unused,
      resumeTask: unused,
      finalizeTask: unused,
      pauseTask: unused,
      listSubtasks: async () => [],
      createMaterial: unused,
      submitSubtask: unused,
      getSubtask: unused,
      cancelSubtask: unused,
      events: unused,
      streamEvents: () => {
        throw new Error('unexpected event stream')
      },
      readFile: unused,
      listFiles: unused,
      ...platform,
    }
    return composeCrewStationWorkspaceOwner({
      taskPorts: composeRepositoryWorkspacePorts(db),
      db,
      api,
      fence: { current: () => lease, assertHeld: (tx, value) => control.assertHeld(tx, value) },
      secretBox: createSecretBoxFromKey(Buffer.alloc(32, 39)),
      installation: 'project/service',
      taskContractVersion: 'aw-task-v1',
      capabilities,
    })
  }
  /** The request key of the parent a scratch owner gets. */
  async function scratchParentKey(capabilities: WorkspaceReleaseCapabilities | null) {
    const { db } = harness
    const owner = await composed(capabilities)
    await owner.workspaces.ensure('system:shared')
    const { hostedTaskWorkspaces } = tablesOf(db)
    const [row] = await db
      .select({ requestKey: hostedTaskWorkspaces.requestKey })
      .from(hostedTaskWorkspaces)
      .where(eq(hostedTaskWorkspaces.taskId, 'system:shared'))
    return row!.requestKey
  }
  // Both the installation and the release are named by a digest.
  const parent = `aw-task:${sha256Hex('project/service').slice(0, 20)}:system:shared`

  test("a daemon's scratch parent belongs to the running release", async () => {
    expect(await scratchParentKey(capabilitiesOf({ releaseId: 'release-1' }))).toBe(
      `${parent}@${sha256Hex('release-1').slice(0, 16)}`,
    )
  })

  test("a maintenance thread's does not name one", async () => {
    expect(await scratchParentKey(null)).toBe(parent)
  })

  /** The images that the background pass asks for, for a durable parent that has been paused on `image-1` for long. */
  async function imagesAskedFor(capabilities: WorkspaceReleaseCapabilities | null) {
    const { db } = harness
    let image = 'image-1'
    const asked: string[] = []
    const owner = await composed(capabilities, {
      getTask: async (id) => ({
        id,
        state: 'paused',
        resourceState: 'released',
        generation: 1,
        runtimeImage: { versionId: image },
      }),
      upgradeRuntimeImage: async (_id, request) => {
        image = request.runtimeImageVersionId ?? 'none named'
        asked.push(image)
        return { operationId: 'upgrade', state: 'succeeded' } as BusinessOperation
      },
      getOperation: unused,
    })
    const { hostedTaskWorkspaces } = tablesOf(db)
    await insertOne(db, hostedTaskWorkspaces, {
      taskId: 'development:shared',
      requestKey: 'aw-task:installation:development:shared',
      businessTaskId: 'durable-parent',
      state: 'ready',
      createdAt: 0,
      updatedAt: 0,
    })
    // An upgrade asks a second time who uses the volumes, right before it: the third question belongs to a later pass.
    const stop = new AbortController()
    let questions = 0
    const activity = {
      activeVolumeOwners: async () => {
        if (++questions === 3) stop.abort()
        return new Set<string>()
      },
    }
    await owner.lifecycleOwner(activity, { intervalMs: 1 }).run(stop.signal, uncheckedRounds())
    return asked
  }

  test('a durable parent is moved to the task image the running release declares', async () => {
    const facts = { releaseId: 'release-1', runtimeImageUpgrade: 1 } as const
    const declares = { ...facts, taskRuntimeImageVersionId: 'image-2' }
    expect(await imagesAskedFor(capabilitiesOf(facts, declares))).toEqual(['image-2'])
  })

  test('a maintenance thread moves none: it follows no release', async () => {
    expect(await imagesAskedFor(null)).toEqual([])
  })
})
