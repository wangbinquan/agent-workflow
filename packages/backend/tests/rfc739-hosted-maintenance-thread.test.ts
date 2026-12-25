// RFC-739 — what a hosted daemon tells its maintenance thread, and what every database write of that thread is checked against.
// Until then the assembly root of the thread decoded the one and wrote the other out.
import { expect, test } from 'bun:test'
import { PostgresqlDatabaseConfigSchema } from '@agent-workflow/shared'
import {
  createHostedMaintenanceWrites,
  readHostedMaintenanceConfiguration,
  writeHostedMaintenanceConfiguration,
} from '@/modules/system-operations/infrastructure/crewstation/maintenanceThread'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

const fence = { epoch: 3, leaseId: 'lease', instanceId: 'instance' }
const database = (poolMax: number) =>
  PostgresqlDatabaseConfigSchema.parse({
    provider: 'postgresql',
    urlEnv: 'CS_DATABASE_URL',
    poolMax,
  })

test('the thread reads what the daemon wrote, with at most two connections of its own', () => {
  for (const [given, used] of [
    [8, 2],
    [2, 2],
    [1, 1],
  ] as const) {
    const text = writeHostedMaintenanceConfiguration({
      database: database(given),
      generationId: 'generation',
      fence,
    })
    expect(JSON.parse(text).database.poolMax).toBe(given)
    expect(readHostedMaintenanceConfiguration(text)).toEqual({
      version: 1,
      database: database(used),
      generationId: 'generation',
      fence,
    })
  }
})

test('nothing else crosses the threads, and a thread is never started with less than it needs', () => {
  const given = { database: database(8), generationId: 'generation', fence }
  const written = JSON.parse(writeHostedMaintenanceConfiguration(given)) as Record<string, unknown>
  expect(Object.keys(written).sort()).toEqual(['database', 'fence', 'generationId', 'version'])
  for (const wrong of [
    { database: { provider: 'sqlite' as const } },
    { generationId: '' },
    { fence: { ...fence, epoch: 0 } },
    { fence: { ...fence, leaseId: '' } },
    { fence: { ...fence, instanceId: '' } },
  ])
    expect(() => writeHostedMaintenanceConfiguration({ ...given, ...wrong })).toThrow()
  // Any name will do, as long as there is one.
  const short = { generationId: 'g', fence: { epoch: 1, leaseId: 'l', instanceId: 'i' } }
  expect(
    readHostedMaintenanceConfiguration(writeHostedMaintenanceConfiguration({ ...given, ...short })),
  ).toMatchObject(short)
  for (const wrong of [{ version: 2 }, { secret: 'value' }, { fence: { ...fence, other: 1 } }])
    expect(() =>
      readHostedMaintenanceConfiguration(JSON.stringify({ ...written, ...wrong })),
    ).toThrow()
})

test('a write is checked against the installation first, then against the authority the thread was started under', async () => {
  const tx = {} as PersistenceDb
  const asked: string[] = []
  const frozen = new Error('the database is being restored')
  const writes = (barrier: () => Promise<void>) =>
    createHostedMaintenanceWrites({
      barrier: {
        async beforeWrite(given) {
          expect(given).toBe(tx)
          asked.push('installation')
          await barrier()
        },
      },
      fence: {
        async assertHeld(given, expected) {
          expect(given).toBe(tx)
          expect(expected).toBe(fence)
          asked.push('authority')
        },
      },
      held: fence,
    })
  await writes(async () => {}).assertHeld(tx)
  expect(asked).toEqual(['installation', 'authority'])
  asked.length = 0
  await expect(writes(() => Promise.reject(frozen)).assertHeld(tx)).rejects.toBe(frozen)
  expect(asked).toEqual(['installation'])
})
