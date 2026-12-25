import { readAgentFixtures, readWorkflowFixtures } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { expect, test } from 'bun:test'
import { composeCapabilityTemplateDemoSeedParticipant } from '@/modules/development-automation/composition/capabilityTemplateDemoSeed'
import {
  composeDemoResourceCatalogSeedParticipant,
  DEMO_AGENT_ID,
  offerDemoResources,
} from '@/modules/resource-catalog/composition/demoResourceCatalogSeed'
import type { InstallationSeedCompletionPort } from '@/modules/system-operations/application/ports/installationSeedCompletion'
import { offerDemoContent } from '@/modules/system-operations/composition/installationSeedCompletion'
import { describeEachProvider } from './helpers/eachProvider'
import { recordedLog } from './helpers/recordedLog'

describeEachProvider('RFC-370 selected installation seed completion', (harness) => {
  /** The two owners' offers, in the order of the start; a test may put another in the place of the second. */
  const offerings = (
    templates = async () => {
      await composeCapabilityTemplateDemoSeedParticipant(harness.db).ensure({
        agentId: DEMO_AGENT_ID,
      })
    },
  ) => ({
    offers: [
      () => offerDemoResources(composeDemoResourceCatalogSeedParticipant(harness.db)),
      templates,
    ],
    log: recordedLog(),
  })
  const snapshot = async () => {
    const { capabilityTemplates } = tablesOf(harness.db)
    return {
      agents: await readAgentFixtures(harness.db),
      workflows: await readWorkflowFixtures(harness.db),
      templates: await harness.db.select().from(capabilityTemplates),
    }
  }

  for (const offered of [true, false]) {
    test(`awaits selected ${offered ? 'completed' : 'fresh'} fact before calling any owner`, async () => {
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const recorded: number[] = []
      const completion: InstallationSeedCompletionPort = {
        async hasCompleted() {
          expect(this).toBe(completion)
          entered.resolve()
          await release.promise
          return offered
        },
        async recordCompleted(at) {
          expect(this).toBe(completion)
          recorded.push(at)
        },
      }
      const before = await snapshot()
      let settled = false
      const result = offerDemoContent({ ...offerings(), completion }).then((value) => {
        settled = true
        return value
      })
      try {
        await entered.promise
        expect(settled).toBe(false)
        expect(await snapshot()).toEqual(before)
        expect(recorded).toEqual([])
      } finally {
        release.resolve()
      }
      expect(await result).toEqual(
        offered ? { seeded: false, reason: 'already-offered' } : { seeded: true },
      )
      if (offered) {
        expect(await snapshot()).toEqual(before)
        expect(recorded).toEqual([])
      } else {
        expect((await snapshot()).agents.map((row) => row.id)).toContain(DEMO_AGENT_ID)
        expect(recorded).toHaveLength(1)
        expect(recorded[0]).toBeGreaterThan(0)
      }
    })
  }

  test('records completion only after both real owners and awaits durable acknowledgement', async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let completed = false
    const completion: InstallationSeedCompletionPort = {
      hasCompleted: () => completed,
      async recordCompleted() {
        expect((await snapshot()).agents.map((row) => row.id)).toContain(DEMO_AGENT_ID)
        expect((await snapshot()).templates).toHaveLength(1)
        entered.resolve()
        await release.promise
        completed = true
      },
    }
    let settled = false
    const result = offerDemoContent({ ...offerings(), completion }).then((value) => {
      settled = true
      return value
    })
    try {
      await entered.promise
      expect(settled).toBe(false)
      expect(completed).toBe(false)
    } finally {
      release.resolve()
    }
    expect(await result).toEqual({ seeded: true })
    const before = await snapshot()
    expect(await offerDemoContent({ ...offerings(), completion })).toEqual({
      seeded: false,
      reason: 'already-offered',
    })
    expect(await snapshot()).toEqual(before)
  })

  test('partial owner failure leaves completion absent and retries the original owner sequence', async () => {
    let completeCount = 0
    const completion: InstallationSeedCompletionPort = {
      hasCompleted: () => completeCount > 0,
      recordCompleted: async () => {
        completeCount += 1
      },
    }
    expect(
      await offerDemoContent({
        ...offerings(async () => {
          throw new Error('second owner unavailable')
        }),
        completion,
      }),
    ).toEqual({ seeded: false, reason: 'error' })
    expect(completeCount).toBe(0)
    expect((await snapshot()).agents.map((row) => row.id)).toContain(DEMO_AGENT_ID)
    expect((await snapshot()).templates).toEqual([])
    expect(await offerDemoContent({ ...offerings(), completion })).toEqual({ seeded: true })
    expect(completeCount).toBe(1)
    expect((await snapshot()).agents).toHaveLength(1)
    expect((await snapshot()).workflows).toHaveLength(2)
    expect((await snapshot()).templates).toHaveLength(1)
  })

  test('selected read failure propagates before owner writes', async () => {
    const before = await snapshot()
    const failure = new Error('installation completion unavailable')
    await expect(
      offerDemoContent({
        ...offerings(),
        completion: {
          hasCompleted: async () => {
            throw failure
          },
          recordCompleted: () => {
            throw new Error('must not mark completion')
          },
        },
      }),
    ).rejects.toBe(failure)
    expect(await snapshot()).toEqual(before)
  })

  test('selected completion failure propagates and permits an idempotent owner retry', async () => {
    const failure = new Error('completion acknowledgement unavailable')
    await expect(
      offerDemoContent({
        ...offerings(),
        completion: {
          hasCompleted: async () => false,
          recordCompleted: async () => {
            throw failure
          },
        },
      }),
    ).rejects.toBe(failure)
    const before = await snapshot()
    let recorded = 0
    expect(
      await offerDemoContent({
        ...offerings(),
        completion: {
          hasCompleted: async () => false,
          recordCompleted: async () => {
            recorded += 1
          },
        },
      }),
    ).toEqual({ seeded: true })
    expect(recorded).toBe(1)
    expect(await snapshot()).toEqual(before)
  })
})
