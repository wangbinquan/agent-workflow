// Epoch-2 keeps provider-neutral seeding; config upgrades are B conversion rules.
import { expect, test } from 'bun:test'
import { DEFAULT_CONFIG } from '@agent-workflow/shared'
import { initializeRuntimeRegistryBoot } from '@/modules/runtime-management/composition/runtimeRegistry'
import { recordedLog } from './helpers/recordedLog'

test('seeding runs once, with the configuration of this start, and finishes before ordinary boot continues', async () => {
  const events: unknown[] = []
  const log = recordedLog()
  await initializeRuntimeRegistryBoot({
    operations: {
      async seedBuiltinRuntimes(configuration) {
        await Bun.sleep(1)
        events.push(['seed', configuration === DEFAULT_CONFIG])
      },
    },
    configuration: { read: async () => DEFAULT_CONFIG },
    log,
  })
  events.push('continue')
  expect(events).toEqual([['seed', true], 'continue'])
  expect(log.lines).toEqual([])
})
test('a failed seeding is said once and does not stop the start; an unreadable configuration does', async () => {
  const log = recordedLog()
  const operations = {
    async seedBuiltinRuntimes() {
      throw new Error('seed-failed')
    },
  }
  await initializeRuntimeRegistryBoot({
    operations,
    configuration: { read: () => DEFAULT_CONFIG },
    log,
  })
  expect(log.lines).toEqual([
    {
      level: 'warn',
      message: 'builtin runtime seed on boot failed',
      fields: { error: 'seed-failed' },
    },
  ])
  const unreadable = new Error('configuration-unreadable')
  await expect(
    initializeRuntimeRegistryBoot({
      operations,
      configuration: {
        read: async () => {
          throw unreadable
        },
      },
      log,
    }),
  ).rejects.toBe(unreadable)
  expect(log.lines).toHaveLength(1)
})
