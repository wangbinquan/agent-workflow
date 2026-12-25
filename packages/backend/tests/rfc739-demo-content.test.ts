// RFC-739 (design §2.6): the samples of a fresh installation are offered once, one owner after the other. What the owners
// write, and that what a person deleted stays deleted, is in `rfc307-demo-seed` and `rfc370-installation-seed-completion`.
// Here is what the offer does between the owners and what the log says: a start is never held up by it.
import { describe, expect, test } from 'bun:test'
import { offerDemoResources } from '@/modules/resource-catalog/application/demoContent'
import type { DemoResourceCatalogSeedReceipt } from '@/modules/resource-catalog/application/ports/demoResourceCatalogSeed'
import { offerDemoContent } from '@/modules/system-operations/application/demoContent'
import { withLogLines } from './helpers/logLines'
import { recordedLog } from './helpers/recordedLog'

function installation() {
  let completedAt: number | null = null
  return {
    completedAt: () => completedAt,
    completion: {
      hasCompleted: () => completedAt !== null,
      recordCompleted: (at: number) => {
        completedAt = at
      },
    },
  }
}

describe('the samples of a fresh installation', () => {
  test('are offered once, one owner after the other, and the start says that they are there', async () => {
    const { completion, completedAt } = installation()
    const log = recordedLog()
    const made: string[] = []
    const start = () =>
      offerDemoContent({
        completion,
        offers: [
          async () => {
            await Promise.resolve()
            made.push('resources')
          },
          async () => void made.push('template'),
        ],
        log,
      })

    const before = Date.now()
    expect(await start()).toEqual({ seeded: true })
    expect(completedAt()).toBeGreaterThanOrEqual(before)
    expect(await start()).toEqual({ seeded: false, reason: 'already-offered' })
    expect(made).toEqual(['resources', 'template'])
    expect(log.lines).toEqual([
      { level: 'info', message: 'demo content seeded (delete it and it stays deleted)' },
    ])
  })

  test('a failed offer ends only the offers: the rest wait, and the next start makes all of them again', async () => {
    const { completion, completedAt } = installation()
    const log = recordedLog()
    const made: string[] = []
    let broken = true
    const start = () =>
      withLogLines('demo content seed failed', () =>
        offerDemoContent({
          completion,
          offers: [
            async () => void made.push('resources'),
            async () => {
              if (broken) throw new Error('the template cannot be written')
              made.push('template')
            },
            async () => void made.push('another owner'),
          ],
          log,
        }),
      )

    const failed = await start()
    expect(failed.result).toEqual({ seeded: false, reason: 'error' })
    expect(failed.lines).toMatchObject([
      { level: 'warn', service: 'demo-seed', error: 'the template cannot be written' },
    ])
    expect(made).toEqual(['resources'])
    expect(completedAt()).toBeNull()
    expect(log.lines).toEqual([])

    broken = false
    expect((await start()).result).toEqual({ seeded: true })
    expect(made).toEqual(['resources', 'resources', 'template', 'another owner'])
    expect(log.lines).toHaveLength(1)
  })
})

describe('a sample whose id something else already has', () => {
  const resources = (occupiedIdWarnings: DemoResourceCatalogSeedReceipt['occupiedIdWarnings']) => ({
    seed: async () => ({ createdAgent: true, createdWorkflowIds: [], occupiedIdWarnings }),
  })
  const left = 'demo resource id already occupied; sample skipped'

  test('is left out, and the log names it and what has the id', async () => {
    const taken = [
      {
        resourceType: 'agent',
        resourceId: 'aw-demo-reviewer',
        expectedName: '[demo] reviewer',
        occupiedBy: 'my reviewer',
      },
      {
        resourceType: 'workflow',
        resourceId: 'aw-demo-workflow-review',
        expectedName: '[demo] Review a change',
        occupiedBy: 'my workflow',
      },
    ] as const
    const { lines } = await withLogLines(left, () => offerDemoResources(resources(taken)))
    expect(lines).toMatchObject(
      taken.map((warning) => ({ level: 'warn', service: 'demo-seed', ...warning })),
    )
    expect(lines).toHaveLength(2)
  })

  test('is the exception: otherwise nothing is said', async () => {
    const { lines } = await withLogLines(left, () => offerDemoResources(resources([])))
    expect(lines).toEqual([])
  })
})
