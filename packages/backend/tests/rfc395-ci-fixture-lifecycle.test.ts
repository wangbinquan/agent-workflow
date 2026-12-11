// RFC-395 CIP-A: templates preserve all rows/DDL, and timeout cleanup releases real session locks.
// RFC-624: selecting the first template before allocation skips only the unused empty generation.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SQL } from 'bun'
import { resolvePostgresqlTestUrlEnv, resolveTestProviders } from './helpers/eachProvider'
import { Rfc395FixtureGeneration } from './helpers/rfc395FixtureGeneration'
import { createV1FixtureResolver, describeV1Providers } from './helpers/rfc395V1Harness'
import {
  createRfc395FixtureDatabase,
  type FixtureDatabase,
} from './helpers/rfc395FixturePostgresql'

describe('RFC-624 initial allocation keys and installation admission', () => {
  test('the initial key is lazy and repeated or concurrent requests share one verified result', async () => {
    let reads = 0
    let release!: (value: { key: string; version: number }) => void
    const pending = new Promise<{ key: string; version: number }>((resolve) => {
      release = resolve
    })
    const resolver = createV1FixtureResolver('head', () => {
      reads++
      return pending
    })
    expect(reads).toBe(0)
    const first = resolver.initialKey!()
    const concurrent = resolver.initialKey!()
    expect(concurrent).toBe(first)
    expect(reads).toBe(1)
    release({ key: 'verified-head', version: 1 })
    expect(await first).toBe('verified-head')
    expect(await concurrent).toBe('verified-head')
    expect(await resolver.initialKey!()).toBe('verified-head')
    expect(reads).toBe(1)
  })

  test('separate suite instances never share their initial key cache', async () => {
    let reads = 0
    const load = async () => ({ key: `verified-${++reads}`, version: reads })
    const first = createV1FixtureResolver('head', load)
    const second = createV1FixtureResolver('head', load)
    expect(await first.initialKey!()).toBe('verified-1')
    expect(await second.initialKey!()).toBe('verified-2')
    expect(await first.initialKey!()).toBe('verified-1')
    expect(reads).toBe(2)
  })

  test('a rejected initial lookup is shared while pending and retried on the next request', async () => {
    let reads = 0
    const resolver = createV1FixtureResolver('root', async (which) => {
      reads++
      if (reads === 1) throw new Error('source verification failed')
      return { key: `verified-${which}`, version: reads }
    })
    const first = resolver.initialKey!()
    const concurrent = resolver.initialKey!()
    expect(concurrent).toBe(first)
    await expect(first).rejects.toThrow('source verification failed')
    await expect(concurrent).rejects.toThrow('source verification failed')
    expect(reads).toBe(1)
    expect(await resolver.initialKey!()).toBe('verified-root')
    expect(await resolver.initialKey!()).toBe('verified-root')
    expect(reads).toBe(2)
  })

  test('every install re-verifies its requested version even after the initial key is cached', async () => {
    const versions: string[] = []
    const resolver = createV1FixtureResolver('head', async (which) => {
      versions.push(which)
      if (versions.length === 3) throw new Error('changed source rejected at installation')
      return { key: `verified-${which}`, version: versions.length }
    })
    expect(await resolver.initialKey!()).toBe('verified-head')
    expect(await resolver.forInstall('head')).toEqual({ key: 'verified-head', version: 2 })
    await expect(resolver.forInstall('head')).rejects.toThrow(
      'changed source rejected at installation',
    )
    expect(await resolver.forInstall('pre-seq')).toEqual({ key: 'verified-pre-seq', version: 4 })
    expect(await resolver.initialKey!()).toBe('verified-head')
    expect(versions).toEqual(['head', 'head', 'head', 'pre-seq'])
  })

  test('the default harness never resolves an initial key and still verifies every install', async () => {
    const versions: string[] = []
    const resolver = createV1FixtureResolver(undefined, async (which) => {
      versions.push(which)
      return { key: `verified-${which}`, version: versions.length }
    })
    expect(resolver.initialKey).toBeUndefined()
    expect(versions).toEqual([])
    expect(await resolver.forInstall('head')).toEqual({ key: 'verified-head', version: 1 })
    expect(await resolver.forInstall('root')).toEqual({ key: 'verified-root', version: 2 })
    expect(versions).toEqual(['head', 'root'])
  })
})

const urlEnv = resolvePostgresqlTestUrlEnv(process.env)
const sourceUrl = urlEnv ? process.env[urlEnv] : undefined
for (const provider of resolveTestProviders(process.env))
  describe(`RFC-395 immutable fixture templates [${provider}]`, () => {
    let root: string
    let generation: Rfc395FixtureGeneration
    let builds = 0
    const allocations: { name: string; template: string | undefined }[] = []
    const drops: string[] = []
    let holdAllocation: ((database: FixtureDatabase) => Promise<void>) | undefined
    let releaseAllocation: (() => void) | undefined
    const table = provider === 'sqlite' ? 'fixture_rows' : 'agent_workflow.fixture_rows'
    const identity = async () =>
      provider === 'sqlite'
        ? generation.sqlite.filename
        : String((await generation.native.execute('SELECT current_database() AS name'))[0]!.name)
    const installRows = async () => {
      if (provider === 'postgresql') await generation.native.execute('CREATE SCHEMA agent_workflow')
      await generation.native.execute(
        `CREATE TABLE ${table} (id integer PRIMARY KEY, value text NOT NULL)`,
      )
      await generation.native.execute(`INSERT INTO ${table} VALUES (1, 'original')`)
    }
    const expectEmpty = async () => {
      expect(await generation.native.execute('SELECT 7 AS value')).toEqual([{ value: 7 }])
      expect(
        await generation.native.execute(
          provider === 'sqlite'
            ? "SELECT name FROM sqlite_master WHERE type='table'"
            : "SELECT table_name FROM information_schema.tables WHERE table_schema IN ('public', 'agent_workflow') AND table_type='BASE TABLE'",
        ),
      ).toEqual([])
    }
    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), 'aw-r395-fixture-regression-'))
      generation = new Rfc395FixtureGeneration(provider, root, sourceUrl, async (url, template) => {
        // Observe real CREATE/DROP operations; all SQL and database contents remain native.
        const database = await createRfc395FixtureDatabase(url, template)
        allocations.push({ name: database.name, template: template?.name })
        const hold = holdAllocation
        holdAllocation = undefined
        await hold?.(database)
        return {
          ...database,
          async drop() {
            await database.drop()
            drops.push(database.name)
          },
        }
      })
    }, 5_000)
    beforeEach(() => generation.reset(), 5_000)
    afterEach(async () => {
      releaseAllocation?.()
      releaseAllocation = undefined
      holdAllocation = undefined
      await generation.closeCurrent()
    }, 5_000)
    afterAll(async () => {
      try {
        await generation.close()
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }, 5_000)
    for (const mutation of ['rows', 'schema'])
      test(`${mutation} mutations cannot change the next clone or replay installation`, async () => {
        await generation.install('baseline', async () => {
          builds++
          if (provider === 'postgresql')
            await generation.native.execute('CREATE SCHEMA agent_workflow')
          await generation.native.execute(
            `CREATE TABLE ${table} (id integer PRIMARY KEY, value text NOT NULL)`,
          )
          await generation.native.execute(`INSERT INTO ${table} VALUES (1, 'original')`)
        })
        expect(builds).toBe(1)
        expect(await generation.native.execute(`SELECT * FROM ${table}`)).toEqual([
          { id: 1, value: 'original' },
        ])
        if (mutation === 'rows')
          await generation.native.execute(`INSERT INTO ${table} VALUES (2, 'changed')`)
        else await generation.native.execute(`ALTER TABLE ${table} ADD COLUMN changed text`)
        // A second installation in the same test must upgrade the current data, not reset it.
        await generation.install('next-version', async () => {
          await generation.native.execute(`UPDATE ${table} SET value='upgraded' WHERE id=1`)
        })
        expect(
          (await generation.native.execute(`SELECT value FROM ${table} WHERE id=1`))[0]!.value,
        ).toBe('upgraded')
        expect(await generation.native.execute(`SELECT id FROM ${table} ORDER BY id`)).toEqual(
          mutation === 'rows' ? [{ id: 1 }, { id: 2 }] : [{ id: 1 }],
        )
      })
    test('default reset still exposes an independent usable empty database after a cached install', async () => {
      await expectEmpty()
      await generation.install('default-empty-contract', installRows)
      const installedIdentity = await identity()
      await generation.reset()
      expect(await identity()).not.toBe(installedIdentity)
      await expectEmpty()
      if (provider === 'postgresql')
        expect(await generation.runtime.providerPool().unsafe('SELECT 11 AS value')).toEqual([
          { value: 11 },
        ])
      else expect(generation.sqlite.query('SELECT 11 AS value').get()).toEqual({ value: 11 })
      await generation.native.execute('CREATE TABLE direct_access (id integer PRIMARY KEY)')
      await generation.native.execute('INSERT INTO direct_access VALUES (1)')
      expect(await generation.native.execute('SELECT * FROM direct_access')).toEqual([{ id: 1 }])
    })
    test('explicit cold and warm reset preserve clone isolation and consume the first install only once', async () => {
      const key = 'explicit-initial-baseline'
      let installations = 0
      await generation.reset(key)
      await expectEmpty()
      const coldIdentity = await identity()
      await generation.install(key, async () => {
        installations++
        await installRows()
      })
      expect(installations).toBe(1)
      expect(await identity()).toBe(coldIdentity)
      const allocationsBefore = allocations.length
      const dropsBefore = drops.length
      await generation.reset(key)
      const warmIdentity = await identity()
      expect(warmIdentity).not.toBe(coldIdentity)
      expect(await generation.native.execute(`SELECT * FROM ${table}`)).toEqual([
        { id: 1, value: 'original' },
      ])
      if (provider === 'postgresql') {
        expect(allocations.slice(allocationsBefore)).toEqual([
          { name: warmIdentity, template: expect.any(String) },
        ])
        expect(drops.slice(dropsBefore)).toEqual([coldIdentity])
      }
      const beforeAcknowledgement = { allocations: allocations.length, drops: drops.length }
      await generation.install(key, async () => {
        installations++
        await installRows()
      })
      expect(installations).toBe(1)
      expect(await identity()).toBe(warmIdentity)
      expect({ allocations: allocations.length, drops: drops.length }).toEqual(
        beforeAcknowledgement,
      )
      await generation.native.execute(`INSERT INTO ${table} VALUES (2, 'retained')`)
      await generation.native.execute(`ALTER TABLE ${table} ADD COLUMN changed text`)
      for (const nextKey of [key, 'another-version']) {
        await generation.install(nextKey, async () => {
          installations++
          await generation.native.execute(`UPDATE ${table} SET value='upgraded' WHERE id=1`)
        })
        expect(await identity()).toBe(warmIdentity)
        expect(
          await generation.native.execute(`SELECT id, value FROM ${table} ORDER BY id`),
        ).toEqual([
          { id: 1, value: 'upgraded' },
          { id: 2, value: 'retained' },
        ])
        expect(await generation.native.execute(`SELECT changed FROM ${table} WHERE id=1`)).toEqual([
          { changed: null },
        ])
      }
      expect(installations).toBe(3)
      expect({ allocations: allocations.length, drops: drops.length }).toEqual(
        beforeAcknowledgement,
      )
      await generation.reset(key)
      expect(await identity()).not.toBe(warmIdentity)
      expect(await generation.native.execute(`SELECT * FROM ${table}`)).toEqual([
        { id: 1, value: 'original' },
      ])
      await expect(generation.native.execute(`SELECT changed FROM ${table}`)).rejects.toThrow()
      await generation.install(key, async () => {
        throw new Error('a warm template must not replay installation')
      })
    })
    for (const cached of [false, true])
      test(`wrong initial key rejects before mutation or allocation (${cached ? 'warm' : 'cold'})`, async () => {
        const key = `initial-key-${cached}`
        if (cached) await generation.install(key, installRows)
        await generation.reset(key)
        const originalIdentity = await identity()
        const before = { allocations: allocations.length, drops: drops.length }
        let wrongInstallations = 0
        await expect(
          generation.install('wrong-key', async () => {
            wrongInstallations++
            await generation.native.execute('CREATE TABLE wrong_installation (id integer)')
          }),
        ).rejects.toThrow(`initial fixture key mismatch: expected ${key}, received wrong-key`)
        expect(wrongInstallations).toBe(0)
        expect(await identity()).toBe(originalIdentity)
        expect({ allocations: allocations.length, drops: drops.length }).toEqual(before)
        await expect(
          generation.native.execute('SELECT * FROM wrong_installation'),
        ).rejects.toThrow()
        if (cached)
          expect(await generation.native.execute(`SELECT * FROM ${table}`)).toEqual([
            { id: 1, value: 'original' },
          ])
        else await expectEmpty()
        let matchingInstallations = 0
        await generation.install(key, async () => {
          matchingInstallations++
          await installRows()
        })
        expect(matchingInstallations).toBe(cached ? 0 : 1)
        expect(await identity()).toBe(originalIdentity)
        expect(await generation.native.execute(`SELECT * FROM ${table}`)).toEqual([
          { id: 1, value: 'original' },
        ])
      })
    test('a failed cold initial install can retry the declared key without replacing the database', async () => {
      const key = 'failed-initial-install'
      await generation.reset(key)
      const originalIdentity = await identity()
      await expect(
        generation.install(key, async () => {
          throw new Error('initial installation failed')
        }),
      ).rejects.toThrow('initial installation failed')
      await expect(
        generation.install('different-key', async () => {
          throw new Error('wrong callback must not run')
        }),
      ).rejects.toThrow('initial fixture key mismatch')
      await generation.install(key, installRows)
      expect(await identity()).toBe(originalIdentity)
      expect(await generation.native.execute(`SELECT * FROM ${table}`)).toEqual([
        { id: 1, value: 'original' },
      ])
    })
    test('cleanup drains a late installation before the next generation can start', async () => {
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      const running = generation.install('cancelled-installation', async () => {
        await held
        await generation.native.execute('CREATE TABLE late_installation (id integer)')
      })
      const outcome = running.then(
        () => 'completed',
        () => 'cancelled',
      )
      const closing = generation.closeCurrent()
      release()
      expect(await outcome).toBe('cancelled')
      await closing
      await generation.reset()
      await expect(generation.native.execute('SELECT * FROM late_installation')).rejects.toThrow()
    })
    if (provider === 'postgresql') {
      test('cleanup drains a pending warm allocation and drops its clone after cancellation', async () => {
        const key = 'late-warm-clone'
        await generation.install(key, installRows)
        const template = allocations.at(-1)!.name
        await generation.closeCurrent()
        const held = new Promise<void>((resolve) => {
          releaseAllocation = resolve
        })
        let allocated!: (database: FixtureDatabase) => void
        const allocation = new Promise<FixtureDatabase>((resolve) => {
          allocated = resolve
        })
        holdAllocation = async (database) => {
          allocated(database)
          await held
        }
        const resetting = generation.reset(key)
        const outcome = resetting.then(
          () => 'completed',
          (error: unknown) => (error as Error).message,
        )
        const observer = new SQL(sourceUrl!, { max: 1, idleTimeout: 0 })
        let closing: Promise<void> | undefined
        try {
          const clone = await Promise.race([
            allocation,
            resetting.then(() => {
              throw new Error('warm reset completed without reaching the real allocation barrier')
            }),
          ])
          expect(allocations.at(-1)).toEqual({ name: clone.name, template })
          expect(() => generation.install(key, installRows)).toThrow('already in progress')
          let closed = false
          closing = generation.closeCurrent().then(() => {
            closed = true
          })
          expect(() => generation.reset(key)).toThrow('already in progress')
          expect(
            await observer.unsafe('SELECT datname FROM pg_database WHERE datname=$1', [clone.name]),
          ).toEqual([{ datname: clone.name }])
          expect(closed).toBe(false)
          expect(() => generation.runtime).toThrow('Not a live PostgreSQL fixture')
          releaseAllocation!()
          expect(await outcome).toBe('RFC-395 fixture setup was cancelled')
          await closing
          expect(drops).toContain(clone.name)
          expect(
            await observer.unsafe('SELECT datname FROM pg_database WHERE datname=$1', [clone.name]),
          ).toEqual([])
          expect(
            await observer.unsafe('SELECT datname FROM pg_database WHERE datname=$1', [template]),
          ).toEqual([{ datname: template }])
          await generation.reset(key)
          await generation.install(key, async () => {
            throw new Error('cancelling a clone must preserve its immutable template')
          })
          expect(await generation.native.execute(`SELECT * FROM ${table}`)).toEqual([
            { id: 1, value: 'original' },
          ])
        } finally {
          releaseAllocation?.()
          await resetting.catch(() => undefined)
          await closing?.catch(() => undefined)
          await observer.close()
        }
      })
      test('cleanup cancels in-flight SQL and releases a reserved migrator lock before database DROP', async () => {
        const runtime = generation.runtime
        const connection = await runtime.providerPool().reserve()
        const [identity] = await connection.unsafe(
          'SELECT current_database() AS name, pg_backend_pid() AS pid',
        )
        // A driver decorator must still reject real SQL/constraint mutations, never return canned rows.
        await connection.unsafe('CREATE TEMP TABLE cia_real_driver (id integer PRIMARY KEY)')
        await connection.unsafe('INSERT INTO cia_real_driver VALUES (1)')
        await expect(
          Promise.resolve(connection.unsafe('INSERT INTO cia_real_driver VALUES (1)')),
        ).rejects.toMatchObject({ errno: '23505' })
        await expect(
          Promise.resolve(connection.unsafe('SELECT missing_column FROM cia_real_driver')),
        ).rejects.toMatchObject({ errno: '42703' })
        await connection.unsafe(
          "SELECT pg_advisory_lock(hashtextextended('rfc359-schema-upgrade', 0))",
        )
        const running = Promise.resolve(connection.unsafe('SELECT pg_sleep(60)')).then(
          () => 'completed',
          () => 'cancelled',
        )
        await runtime.close()
        expect(await running).toBe('cancelled')
        const observer = new SQL(sourceUrl!, { max: 1, idleTimeout: 0 })
        try {
          expect(
            await observer.unsafe('SELECT 1 FROM pg_database WHERE datname=$1', [identity!.name]),
          ).toHaveLength(1)
          expect(
            await observer.unsafe("SELECT 1 FROM pg_locks WHERE pid=$1 AND locktype='advisory'", [
              identity!.pid,
            ]),
          ).toHaveLength(0)
          const url = new URL(sourceUrl!)
          url.pathname = `/${String(identity!.name)}`
          const next = new SQL(url.toString(), { max: 1, idleTimeout: 0 })
          try {
            expect(
              (
                await next.unsafe(
                  "SELECT pg_try_advisory_lock(hashtextextended('rfc359-schema-upgrade', 0)) AS acquired",
                )
              )[0]!.acquired,
            ).toBe(true)
          } finally {
            await next.close()
          }
        } finally {
          await observer.close()
          connection.release()
        }
      })
    }
  })

describe('RFC-691 T3c truncate pool reuse and fail-closed guards', () => {
  test("sourceMode: 'none' rejects combination with initialSourceVersion", () => {
    expect(() =>
      describeV1Providers('invalid-combo', () => {}, {
        sourceMode: 'none',
        initialSourceVersion: 'head',
      }),
    ).toThrow("cannot combine sourceMode: 'none' with initialSourceVersion")
  })

  if (resolveTestProviders(process.env).includes('postgresql') && sourceUrl) {
    describe('PostgreSQL persistent pool reuse and session cleanliness [postgresql]', () => {
      let root: string
      let generation: Rfc395FixtureGeneration
      const key = 'rfc691-truncate-reuse-baseline'

      const installEmptyBusinessSchema = async (gen: Rfc395FixtureGeneration) => {
        await gen.native.execute('CREATE SCHEMA agent_workflow')
        await gen.native.execute('CREATE SCHEMA agent_workflow_meta')
        await gen.native.execute(
          'CREATE TABLE agent_workflow.items (id serial PRIMARY KEY, label text NOT NULL)',
        )
        await gen.native.execute(
          'CREATE TABLE agent_workflow_meta.marker (id integer PRIMARY KEY, note text NOT NULL)',
        )
        await gen.native.execute("INSERT INTO agent_workflow_meta.marker VALUES (1, 'baseline')")
      }

      beforeAll(() => {
        root = mkdtempSync(join(tmpdir(), 'aw-r691-truncate-reuse-'))
        generation = new Rfc395FixtureGeneration(
          'postgresql',
          root,
          sourceUrl,
          createRfc395FixtureDatabase,
          'truncate',
        )
      }, 15_000)

      afterAll(async () => {
        try {
          await generation.close()
        } finally {
          rmSync(root, { recursive: true, force: true })
        }
      }, 30_000)

      const clientPids = async (): Promise<number[]> => {
        const rows = await generation.native.execute(
          `SELECT pid FROM pg_catalog.pg_stat_activity
           WHERE datname = current_database() AND backend_type = 'client backend'
           ORDER BY pid`,
        )
        return rows.map((row) => Number(row.pid))
      }

      test('reuses DB and backend PID cleanly across normal tests while resetting rows and sequences, and fails closed on temp tables, advisory locks, explicit close, and meta mutations', async () => {
        // Cold install of empty business schema + populated meta table.
        await generation.reset(key)
        await generation.install(key, () => installEmptyBusinessSchema(generation))
        const dbName1 = String(
          (await generation.native.execute('SELECT current_database() AS name'))[0]!.name,
        )
        const pids1 = await clientPids()
        expect(pids1.length).toBeGreaterThanOrEqual(1)
        // Issue a parameterized query so Bun.SQL caches a prepared statement on the pooled connection.
        expect(await generation.runtime.providerPool().unsafe('SELECT $1::int AS n', [42])).toEqual(
          [{ n: 42 }],
        )
        await generation.native.execute("INSERT INTO agent_workflow.items (label) VALUES ('dirty')")
        await generation.closeCurrent()

        // 1. Positive control: clean reuse preserves DB name AND exact pool backend PIDs while resetting rows & sequence,
        // and keeps Bun.SQL's prepared-statement cache intact across resets.
        await generation.reset(key)
        await generation.install(key, () => {
          throw new Error('warm truncate reuse must not replay install')
        })
        const dbName2 = String(
          (await generation.native.execute('SELECT current_database() AS name'))[0]!.name,
        )
        const pids2 = await clientPids()
        expect(dbName2).toBe(dbName1)
        expect(pids2).toEqual(pids1)
        expect(await generation.runtime.providerPool().unsafe('SELECT $1::int AS n', [99])).toEqual(
          [{ n: 99 }],
        )
        expect(await generation.native.execute('SELECT * FROM agent_workflow.items')).toEqual([])
        const nextId = Number(
          (
            await generation.native.execute(
              "INSERT INTO agent_workflow.items (label) VALUES ('after-reset') RETURNING id",
            )
          )[0]!.id,
        )
        expect(nextId).toBe(1)

        // 2. Negative control: CREATE TEMP TABLE forces fail-closed pool close & recreate.
        await generation.native.execute('CREATE TEMP TABLE r691_temp_leak (id integer)')
        await generation.closeCurrent()
        await generation.reset(key)
        await generation.install(key, () => {
          throw new Error('temp table pool recycle must still reuse intact DB')
        })
        const pidsAfterTemp = await clientPids()
        expect(pidsAfterTemp.some((pid) => pids2.includes(pid))).toBe(false)
        await expect(generation.native.execute('SELECT * FROM r691_temp_leak')).rejects.toThrow()

        // 3. Negative control: session advisory lock forces fail-closed pool close & recreate.
        await generation.native.execute(
          "SELECT pg_advisory_lock(hashtextextended('rfc691-advisory-leak', 0))",
        )
        await generation.closeCurrent()
        await generation.reset(key)
        await generation.install(key, () => {
          throw new Error('advisory lock pool recycle must still reuse intact DB')
        })
        const pidsAfterLock = await clientPids()
        expect(pidsAfterLock.some((pid) => pidsAfterTemp.includes(pid))).toBe(false)
        const observerUrl = new URL(sourceUrl)
        observerUrl.pathname = `/${dbName1}`
        const observer = new SQL(observerUrl.toString(), { max: 1, idleTimeout: 0 })
        try {
          expect(
            (
              await observer.unsafe(
                "SELECT pg_try_advisory_lock(hashtextextended('rfc691-advisory-leak', 0)) AS ok",
              )
            )[0]!.ok,
          ).toBe(true)
        } finally {
          await observer.close()
        }

        // 4. Negative control: explicit runtime.close() forces fail-closed pool recreate.
        await generation.runtime.close()
        await generation.closeCurrent()
        await generation.reset(key)
        await generation.install(key, () => {
          throw new Error('explicit runtime.close() must recycle pool cleanly')
        })
        const pidsAfterClose = await clientPids()
        expect(pidsAfterClose.some((pid) => pidsAfterLock.includes(pid))).toBe(false)
        expect(await generation.native.execute('SELECT 1 AS alive')).toEqual([{ alive: 1 }])

        // 5. Negative control: mutating agent_workflow_meta NEVER truncates meta — falls back to fresh DB clone.
        await generation.native.execute(
          "UPDATE agent_workflow_meta.marker SET note = 'mutated' WHERE id = 1",
        )
        await generation.closeCurrent()
        await generation.reset(key)
        await generation.install(key, () => {
          throw new Error('meta drift fallback must clone immutable template')
        })
        const dbNameAfterMetaDrift = String(
          (await generation.native.execute('SELECT current_database() AS name'))[0]!.name,
        )
        expect(dbNameAfterMetaDrift).not.toBe(dbName1)
        expect(
          await generation.native.execute(
            'SELECT note FROM agent_workflow_meta.marker WHERE id = 1',
          ),
        ).toEqual([{ note: 'baseline' }])

        // 6. Negative control: non-sha256 key is NOT shared across independent generation instances.
        const secondGen = new Rfc395FixtureGeneration(
          'postgresql',
          root,
          sourceUrl,
          createRfc395FixtureDatabase,
          'truncate',
        )
        try {
          await secondGen.reset(key)
          await secondGen.install(key, async () => {
            await secondGen.native.execute('CREATE SCHEMA agent_workflow')
            await secondGen.native.execute(
              'CREATE TABLE agent_workflow.different_table (id integer PRIMARY KEY)',
            )
            await secondGen.native.execute('INSERT INTO agent_workflow.different_table VALUES (42)')
          })
          const secondDb1 = String(
            (await secondGen.native.execute('SELECT current_database() AS name'))[0]!.name,
          )
          await secondGen.closeCurrent()
          await secondGen.reset(key)
          await secondGen.install(key, () => {
            throw new Error(
              'second non-empty template must clone instead of reusing first baseline',
            )
          })
          const secondDb2 = String(
            (await secondGen.native.execute('SELECT current_database() AS name'))[0]!.name,
          )
          expect(secondDb2).not.toBe(secondDb1)
          expect(
            await secondGen.native.execute('SELECT id FROM agent_workflow.different_table'),
          ).toEqual([{ id: 42 }])
        } finally {
          await secondGen.close()
        }
      }, 60_000)
    })
  }
})
