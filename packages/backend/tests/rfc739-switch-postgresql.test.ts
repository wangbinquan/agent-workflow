// RFC-739 §4.3: the hosted half of the database openers on a real PostgreSQL server. A hosted job is given an empty database
// and keeps its journal in it, so what has to hold there is a matter of the server: the journal alone does not make the
// target occupied, one job at a time works on an operation, and the pool the job shares survives every use of it.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_CONFIG, PostgresqlDatabaseConfigSchema } from '@agent-workflow/shared'
import { SQL } from 'bun'
import { composeEpochSwitchMaterial } from '@/bootstrap/conversionRules'
import { composeLocalEpochSwitchDependencies } from '@/modules/system-operations/composition/localEpochSwitch'
import { createEpochSwitchJournal } from '@/modules/system-operations/domain/epochSwitch/model'
import type { HostedSwitchPlatform } from '@/modules/system-operations/infrastructure/crewstation/epochSwitchControl'
import {
  createOwnTargetJudge,
  openHostedJournal,
} from '@/modules/system-operations/infrastructure/crewstation/epochSwitchTargets'
import type { HostedEpochArtifacts } from '@/modules/system-operations/infrastructure/epochSwitch/metaJournal'
import { createExternalTargets } from '@/modules/system-operations/infrastructure/epochSwitch/externalTargets'
import { openHostedJobDatabases } from '@/modules/system-operations/infrastructure/epochSwitch/switchDatabases'
import { createTargetCatalogs } from '@/modules/system-operations/infrastructure/epochSwitch/targetCatalogs'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/infrastructure/persistence/migrationMetaTables'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { bytesDigest } from '@/platform/persistence/migration/conversion/digest'
import type { BootUpgradeCaptureInput } from '@/platform/persistence/migration/freeze/bootUpgradeEnvironment'
import type {
  ConversionTargetConnection,
  EpochSwitchArtifactPort,
  FrozenSourceHandle,
} from '@/platform/persistence/migration/run/types'
import { compileMetaTables } from '@/platform/persistence/schema/history/meta'
import { resolvePostgresqlTestUrlEnv, resolveTestProviders } from './helpers/eachProvider'
import { ensureMinDefaultTimeout } from './helpers/minDefaultTimeout'
import {
  createRfc395FixtureDatabase,
  type FixtureDatabase,
} from './helpers/rfc395FixturePostgresql'
import { fixtureDigest, plannedFixture } from './helpers/rfc395V3SwitchFixture'
import { hostedPlatform, hostedSwitchParts, operatedSwitch } from './helpers/epochSwitchProgram'

// Each case creates and drops two databases, and reads the packaged catalogs once: a few seconds on a busy runner.
ensureMinDefaultTimeout(60_000)

const OPERATION = 'dbm_e2_hosted_on_a_server'
const OWN = { kind: 'postgresql-target', profileRef: 'crewstation:target' } as const
const GENERATION = 'dbg_hosted_on_a_server'

if (resolveTestProviders(process.env).includes('postgresql'))
  describe('RFC-739 — a hosted job and its target [postgresql]', () => {
    const scratchRoot = mkdtempSync(join(tmpdir(), 'aw-rfc739-switch-postgresql-'))
    afterAll(() => rmSync(scratchRoot, { recursive: true, force: true }))

    const created: FixtureDatabase[] = []
    const createDatabase = async (url: string) => {
      const database = await createRfc395FixtureDatabase(url)
      created.push(database)
      return database.url
    }
    let sourceUrl = ''
    let targetUrl = ''
    beforeEach(async () => {
      const urlEnv = resolvePostgresqlTestUrlEnv(process.env)
      const url = urlEnv ? process.env[urlEnv] : undefined
      if (!url) throw new Error('these cases need a disposable PostgreSQL server')
      sourceUrl = await createDatabase(url)
      targetUrl = await createDatabase(url)
    })
    afterEach(async () => {
      for (const database of created.splice(0)) await database.drop()
    })

    /** The platform keeps the operation's artifacts; these cases write none. */
    const artifacts: HostedEpochArtifacts = {
      writeOnce: async (_operationId, name, bytes) => ({ path: name, digest: bytesDigest(bytes) }),
      read: async () => null,
    }
    const openJob = async (operationId = OPERATION) => {
      const databases = await openHostedJobDatabases({
        generationId: 'dbg_hosted_source',
        env: {
          CS_DATABASE_MIGRATION_SOURCE_URL: sourceUrl,
          CS_DATABASE_MIGRATION_TARGET_URL: targetUrl,
        },
      })
      const { connection } = databases
      const targets = createExternalTargets({
        databases,
        catalogs: createTargetCatalogs({
          artifacts: () => composeEpochSwitchMaterial().postgresqlCatalogs(),
          databases,
        }),
        source: { kind: 'postgresql-database', profileRef: 'crewstation:source' },
        judge: createOwnTargetJudge({ connection, operationId }),
      })
      let checks = 0
      const check = () => {
        checks++
        return targets.preflight({ provider: 'postgresql', location: OWN, sourceFingerprint: null })
      }
      const openJournal = () =>
        openHostedJournal({ databases, artifacts, scratchRoot, checkOwnTarget: check })
      return { databases, connection, targets, check, checks: () => checks, openJournal }
    }
    const journalTable = async (connection: Pick<ConversionTargetConnection, 'execute'>) =>
      (
        await connection.execute(
          "SELECT to_regclass('agent_workflow_meta.migration_operations') AS name",
        )
      )[0]!.name
    /** The first document of an operation of this job. */
    const operation = async () => {
      const planned = await plannedFixture()
      try {
        const { payload } = (await planned.deps.journal.read(planned.operationId))!
        return createEpochSwitchJournal({
          ...payload,
          operationId: OPERATION,
          deployment: 'crewstation',
          revision: 0,
          previousDigest: null,
        })
      } finally {
        planned.close()
      }
    }

    test('the first job creates its journal in the empty target; the target stays empty for this operation alone', async () => {
      const first = await openJob()
      try {
        expect(await journalTable(first.connection)).toBeNull()
        const journal = await first.openJournal()
        expect(first.checks()).toBe(1)
        expect(await journalTable(first.connection)).not.toBeNull()
        await journal.create(await operation())
        expect(await first.check()).toMatchObject({ empty: true, blocks: [] })
        // The check and an opening of the target leave the shared pool as they found it.
        const opened = await first.targets.open(OWN)
        await opened.close()
        expect(await first.check()).toMatchObject({ empty: true, blocks: [] })
      } finally {
        await first.databases.close()
      }

      // A later job finds the journal, so it does not ask whether the target is empty.
      const second = await openJob()
      try {
        const journal = await second.openJournal()
        expect(second.checks()).toBe(0)
        expect((await journal.read(OPERATION))?.payload.operationId).toBe(OPERATION)
        await second.connection.execute('CREATE TABLE public.somebody_elses (id integer)')
        const checked = await second.check()
        expect(checked.empty).toBe(false)
        expect(checked.blocks.map(({ code }) => code)).toEqual(['postgresql-target-not-empty'])
        await second.connection.execute('DROP TABLE public.somebody_elses')
      } finally {
        await second.databases.close()
      }

      // To the job of another operation the same database is occupied.
      const other = await openJob('dbm_e2_another_operation')
      try {
        expect(await other.check()).toMatchObject({ empty: false })
      } finally {
        await other.databases.close()
      }
    })

    test('a target with anything in it gets no journal', async () => {
      const job = await openJob()
      try {
        await job.connection.execute('CREATE TABLE public.somebody_elses (id integer)')
        await expect(job.openJournal()).rejects.toMatchObject({
          code: 'v3-hosted-target-not-empty-or-incompatible',
          category: 'target-not-empty',
        })
        expect(await journalTable(job.connection)).toBeNull()
      } finally {
        await job.databases.close()
      }
    })

    test('the target lets one job at a time work on an operation', async () => {
      const [one, two] = [await openJob(), await openJob()]
      try {
        const [held, waiting] = [await one.openJournal(), await two.openJournal()]
        const lock = await held.lockOperation(OPERATION)
        await expect(waiting.lockOperation(OPERATION)).rejects.toMatchObject({
          code: 'v3-operation-locked',
          category: 'owner-conflict',
          retryable: true,
        })
        await lock.release()
        await (await waiting.lockOperation(OPERATION)).release()
      } finally {
        await one.databases.close()
        await two.databases.close()
      }
    })

    const composeJob = (
      platform: Partial<HostedSwitchPlatform> = {},
      given: Pick<Parameters<typeof hostedSwitchParts>[0], 'env' | 'progress'> = {},
    ) =>
      hostedSwitchParts({
        sourceUrl,
        targetUrl,
        scratchRoot,
        platform: hostedPlatform({ artifacts, ...platform }),
        ...given,
      })

    // RFC-739 implementation gate: nothing noticed when the assembly of a job lost one of these. A job that does not close
    // its databases, asks the wrong place for a backup, or has no key for the addresses still composes.
    describe('what the assembly gives a job', () => {
      const SOURCE = { kind: 'postgresql-database', profileRef: 'crewstation:source' } as const
      /** A frozen source with nothing in it but these repositories. */
      const sourceWith = (
        repositories: readonly Readonly<Record<string, unknown>>[],
      ): FrozenSourceHandle =>
        ({
          preflight: {
            tables: [{ table: 'cached_repos' }],
            expectedAbsent: { includes: () => true },
          },
          reader: {
            assertUnchanged: async () => undefined,
            readChunk: async () => ({
              rows: repositories,
              decodedRows: repositories,
              lastKey: null,
            }),
          },
        }) as unknown as FrozenSourceHandle

      test('its two databases, until it is through, and somebody to tell how far it is', async () => {
        const progress = () => undefined
        const { dependencies, close } = await composeJob({}, { progress })
        const measured = await dependencies.measureCapacity!(SOURCE, scratchRoot).finally(close)
        expect(measured.sourceBytes).toBeGreaterThan(0)
        expect(dependencies.progress).toBe(progress)
        await expect(dependencies.measureCapacity!(SOURCE, scratchRoot)).rejects.toThrow()
      })

      test('what the platform keeps: the backups, the objects of the old installation, and the source itself', async () => {
        const asked: string[] = []
        const { dependencies, close } = await composeJob({
          downloadBackup: async (reference, destination) => {
            asked.push(`backup ${reference} into ${destination}`)
            throw new Error('the platform has no such backup')
          },
          objects: {
            stat: async (id) => {
              asked.push(`object ${id}`)
              return { id, size: 1, sha256: fixtureDigest } as never
            },
            open: () => Promise.reject(new Error('an object nobody listed is not read')),
          },
        })
        try {
          await expect(
            dependencies.unpackBackup!(
              'backup://epoch-1',
              '/job/unpacked',
              {} as EpochSwitchArtifactPort,
            ),
          ).rejects.toThrow('the platform has no such backup')
          const root = dependencies.defaultContentRoot
          const source = sourceWith([])
          const manifest = await dependencies.content.capture({
            source,
            root,
            destination: join(scratchRoot, 'listing.json'),
          })
          const inventory = await dependencies.content.open({ manifest, root, source })
          await expect(
            inventory.read({ codec: 'hosted-object-id', value: 'object-1' }),
          ).rejects.toThrow('content-unlisted-present')
          expect(asked).toEqual(['backup backup://epoch-1 into /job/unpacked', 'object object-1'])
          expect(
            await dependencies.retention.retain({ operationId: OPERATION, source: SOURCE }),
          ).toEqual(['crewstation:source'])
        } finally {
          await close()
        }
      })

      test('the word of the platform that nobody writes into the source any more', async () => {
        const asked: unknown[] = []
        let frozen = false
        const { dependencies, close } = await composeJob(
          {
            verifyFreeze: async (acknowledgement) => {
              asked.push(acknowledgement)
              return frozen
            },
          },
          { env: { CS_DATABASE_MIGRATION_FREEZE_REFERENCE: 'freeze-7' } },
        )
        try {
          const quiesce = () =>
            dependencies.quiesce.quiesce({ operationId: OPERATION, drainTimeoutMs: 1 })
          await expect(quiesce()).rejects.toMatchObject({ code: 'v3-hosted-freeze-required' })
          frozen = true
          expect(await quiesce()).toMatchObject({
            kind: 'platform-frozen',
            freezeReference: 'freeze-7',
          })
          const about = { operationId: OPERATION, reference: 'freeze-7' }
          expect(asked).toMatchObject([about, about])
        } finally {
          await close()
        }
      })

      test('the key its addresses of repositories are sealed with', async () => {
        const key = Buffer.alloc(32, 7)
        const url = 'https://example.test/team/repository.git'
        const { dependencies, close } = await composeJob(
          {},
          { env: { CS_DATABASE_MIGRATION_SOURCE_KEY: key.toString('base64') } },
        )
        try {
          const kept: Uint8Array[] = []
          await dependencies.conversion.bootUpgradeEnvironment!.capture({
            stage: 'plan',
            root: dependencies.defaultContentRoot,
            source: sourceWith([
              {
                id: 'repo-1',
                url_enc: `aw-legacy-url-hex-v1:${Buffer.from(url).toString('hex')}`,
                url_redacted: null,
              },
            ]),
            readArtifact: async () => null,
            writeArtifact: async (_name: string, bytes: Uint8Array) => void kept.push(bytes),
          } as unknown as BootUpgradeCaptureInput)
          expect(kept).toHaveLength(1)
          const { ciphertext } = JSON.parse(Buffer.from(kept[0]!).toString()) as {
            ciphertext: string
          }
          expect(createSecretBoxFromKey(key).unseal(ciphertext)).toBe(url)
        } finally {
          await close()
        }
      })
    })

    test('an installation on a server has a source once the server holds one, not before', async () => {
      const appHome = mkdtempSync(join(scratchRoot, 'home-'))
      const { installation } = composeLocalEpochSwitchDependencies(
        composeEpochSwitchMaterial(),
        operatedSwitch({
          appHome,
          config: {
            ...DEFAULT_CONFIG,
            database: PostgresqlDatabaseConfigSchema.parse({
              provider: 'postgresql',
              urlEnv: 'SOURCE_URL',
            }),
          },
          env: { SOURCE_URL: sourceUrl },
        }),
      )
      expect((await installation()).facts).toMatchObject({
        provider: 'postgresql',
        sourceExists: false,
        operation: null,
      })
      const connection = new SQL(sourceUrl)
      try {
        await connection.unsafe('CREATE SCHEMA agent_workflow')
        await connection.unsafe('CREATE TABLE agent_workflow.tasks (id text)')
      } finally {
        await connection.end()
      }
      expect((await installation()).facts.sourceExists).toBeTrue()
    })

    // What a rollback asks before it retires the target. No test rolled back a switch as either deployment assembles it.
    test('the state of a generation is read in the target, by a job and on a machine of its own alike', async () => {
      const { dependencies: ofJob, close } = await composeJob()
      const ofMachine = composeLocalEpochSwitchDependencies(
        composeEpochSwitchMaterial(),
        operatedSwitch({
          appHome: mkdtempSync(join(scratchRoot, 'home-')),
          config: DEFAULT_CONFIG,
          env: { TARGET_URL: targetUrl },
        }),
      )
      const target = new SQL(targetUrl)
      try {
        for (const sql of compileMetaTables('postgresql', EPOCH2_META_TABLES))
          await target.unsafe(sql)
        await target.unsafe(
          `INSERT INTO agent_workflow_meta.generations
             (generation_id, schema_epoch, role, state, provider, contract_digest, plan_digest, activation_receipt_digest, created_at)
           VALUES ($1, 2, 'converted', 'retired', 'postgresql', $2, $2, $2, 1)`,
          [GENERATION, fixtureDigest],
        )
        const recorded = { state: 'retired', activationReceiptDigest: fixtureDigest } as const
        const byName = { kind: 'postgresql-target', profileRef: 'env:TARGET_URL' } as const
        expect(await ofMachine.targetEvidence!(GENERATION, byName)).toEqual(recorded)
        expect(await ofJob.targetEvidence!(GENERATION, OWN)).toEqual(recorded)
        // The job reads with the pool it has, and still has it afterwards.
        expect(await ofJob.targetEvidence!('dbg_of_somebody_else', OWN)).toBeNull()
      } finally {
        await target.end()
        await close()
      }
    })
  })
