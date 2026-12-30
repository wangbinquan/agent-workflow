// RFC-744: a PostgreSQL database that was upgraded has to open again with the program it was upgraded from. That program
// compares the database with the catalog stored in the last history row, so the upgrade asks its history for the catalogs of
// the server's major. This file holds what needs no server; the upgrade itself is `rfc744-postgresql-older-binary-reopen`.
//   - the production binding hands the major on (it dropped it: `history: () => persistenceHistory()`, and no row had one);
//   - SQLite rows stay as they were, without a catalog;
//   - the startup question "which version is installed" reads a number, not megabytes of artifacts;
//   - every version after v0.20.x's is expand-only: any other makes the older program refuse the database;
//   - the release gate still opens the upgraded database with the real older program. The gate's own cases run only at night
//     and on a release, so this file holds on every push that the steps are called where they belong, that each check
//     records a name a passed case must have, that their older program is the release that wrote the home, and that a case
//     knows the candidate's version however --candidate-ref names it;
//   - a failure of those steps names the program it happened with. The case's own daemon is another one, the candidate that
//     ran before, and a nightly summary that describes it sends the reader to the wrong log.
// Not held, here or by a real run with good programs: a check whose body was emptied and that still records its name.
import { afterEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { persistenceHead, persistenceHistory } from '@/bootstrap/persistenceHead'
import { persistenceSchema, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/composition/schema'
import {
  currentSqlitePath,
  prepareEpoch2DatabaseProviderRuntime,
} from '@/platform/persistence/databaseProviderRuntime'
import { compileContract } from '@/platform/persistence/schema/contract'
import { index } from '@/platform/persistence/schema/dsl'
import { readInstalledSchemaVersion } from '@/platform/persistence/schema/history/apply'
import { readPostgresqlCatalogArtifact } from '@/platform/persistence/schema/history/artifacts'
import { createHistoryVersion } from '@/platform/persistence/schema/history/compiler'
import { sqliteHistoryConnection } from '@/platform/persistence/schema/history/connection'
import {
  deriveSchemaEdge,
  isExpandOnlyEdge,
  sameHistoryVersion,
} from '@/platform/persistence/schema/history/edgeDiff'
import { compileMetaTables } from '@/platform/persistence/schema/history/meta'
import type { HistoryVersion } from '@/platform/persistence/schema/history/types'
import { DaemonStartError } from '../../../scripts/release-upgrade/lib/daemon'
import type { DaemonOptions, OldDaemon } from '../../../scripts/release-upgrade/lib/daemon'
import { readRegistry } from '../../../scripts/release-upgrade/lib/io'
import type { PreparedScenario } from '../../../scripts/release-upgrade/scenario'
import {
  buildVerificationCases,
  DescribedFailure,
  inStep,
  namesItsProgram,
  postgresqlReopenCase,
  requiredReopenAssertions,
  withProgram,
} from '../../../scripts/release-upgrade/verify'
import { removeTempDirSync } from './fixtures/tempDir'
import {
  currentProgram,
  EPOCH2_HISTORY_DIRECTORY,
  olderOpens,
  programUpTo,
  type TestProgram,
} from './helpers/olderBinary'

/** The newest version v0.20.0 and v0.20.1 carry. */
const RELEASED = 20
const REPOSITORY = resolve(import.meta.dir, '../../..')
/** Reading the whole lineage with its catalogs takes seconds on a busy runner. */
const LINEAGE_TIMEOUT_MS = 60_000

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) removeTempDirSync(home)
})

describe('RFC-744 — the binding hands the PostgreSQL major on to the history', () => {
  test(
    'with a major every version carries that catalog, without one none does',
    () => {
      const plain = persistenceSchemaBinding.history.history!()
      expect(plain.length).toBeGreaterThan(RELEASED + 1)
      expect(plain.filter((version) => version.postgresqlCatalog !== undefined)).toEqual([])
      for (const major of [15, 18]) {
        const versions = persistenceSchemaBinding.history.history!(major)
        expect(
          versions.map((version) => [
            version.contract.version,
            version.postgresqlCatalog?.postgresqlMajor,
            version.postgresqlCatalog?.planDigest,
          ]),
        ).toEqual(
          plain.map((version) => [version.contract.version, major, version.postgresql.digest]),
        )
        // The catalog is an addition: the version is the same one.
        expect(
          versions.every((version, position) => sameHistoryVersion(version, plain[position]!)),
        ).toBe(true)
        const last = versions.at(-1)!
        expect(last.postgresqlCatalog).toEqual(
          readPostgresqlCatalogArtifact(EPOCH2_HISTORY_DIRECTORY, last, EPOCH2_META_TABLES, major),
        )
      }
    },
    LINEAGE_TIMEOUT_MS,
  )

  test('a major without catalogs is refused by name', () => {
    expect(() => persistenceSchemaBinding.history.history!(19)).toThrow(
      'schema-history catalog-postgresql-major: 19',
    )
  })
})

describe('RFC-744 — SQLite is untouched', () => {
  test(
    'the rows an upgrade writes have no catalog, and the older program still opens the database',
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'rfc744-sqlite-'))
      homes.push(home)
      const generationPointerPath = join(home, 'database-generation.json')
      const sqlitePath = join(home, 'db.sqlite')
      const start = async (program: TestProgram) => {
        const prepared = await prepareEpoch2DatabaseProviderRuntime({
          config: { provider: 'sqlite' },
          sqlitePath,
          generationPointerPath,
          operationsRoot: join(home, 'database-migrations'),
          contract: program.contract,
          liveSchema: program.liveSchema,
          sqliteOptions: {},
        })
        await prepared.runtime.close()
      }
      const rows = () => {
        const database = new Database(currentSqlitePath(generationPointerPath, sqlitePath), {
          readonly: true,
        })
        try {
          return (
            database
              .query('SELECT version, artifact_json FROM aw_meta_schema_history ORDER BY version')
              .all() as { version: number; artifact_json: string }[]
          ).map((row) => ({
            version: row.version,
            catalog: 'postgresqlCatalog' in (JSON.parse(row.artifact_json) as HistoryVersion),
          }))
        } finally {
          database.close()
        }
      }
      await start(programUpTo(RELEASED))
      expect(rows()).toEqual([{ version: RELEASED, catalog: false }])
      await start(currentProgram())
      const upgraded = persistenceHistory()
        .slice(RELEASED)
        .map((version) => ({ version: version.contract.version, catalog: false }))
      expect(rows()).toEqual(upgraded)
      await olderOpens(start(programUpTo(RELEASED)))
      expect(rows()).toEqual(upgraded)
    },
    LINEAGE_TIMEOUT_MS,
  )
})

describe('RFC-744 — the installed version is a number, not the rows', () => {
  test('rows, an empty table and no table', async () => {
    const database = new Database(':memory:')
    try {
      const connection = sqliteHistoryConnection(database)
      await expect(readInstalledSchemaVersion(connection)).rejects.toMatchObject({
        code: 'not-epoch-2-database',
      })
      for (const sql of compileMetaTables('sqlite')) database.exec(sql)
      // max() of nothing is NULL, and Number(null) would name the baseline.
      expect(await readInstalledSchemaVersion(connection)).toBe(-1)
      const insert = database.query(
        "INSERT INTO aw_meta_schema_history (version, contract_digest, sqlite_plan_digest, postgresql_plan_digest, applied_at, artifact_json) VALUES (?, '', '', '', 0, 'not a document: nobody parses it here')",
      )
      insert.run(0)
      expect(await readInstalledSchemaVersion(connection)).toBe(0)
      // Numeric, not textual: 9 < 10.
      insert.run(10)
      insert.run(9)
      expect(await readInstalledSchemaVersion(connection)).toBe(10)
    } finally {
      database.close()
    }
  })
})

/** One line per version that an older program would refuse, saying what to do before it can land. */
function refusedByOlderPrograms(versions: readonly HistoryVersion[]): readonly string[] {
  return versions.flatMap(({ contract }) => {
    if (contract.edge && isExpandOnlyEdge(contract.edge, contract.contract)) return []
    const name = `${String(contract.version).padStart(4, '0')}_${contract.slug}`
    return [
      `${name} (${contract.edge?.kind ?? 'no edge'}) is not expand-only: the older program will not open a database upgraded past it. ` +
        'Have the user confirm that this ability is given up first; then change together: this file ' +
        '(packages/backend/tests/rfc744-history-with-major.test.ts), the cases on PostgreSQL ' +
        '(packages/backend/tests/rfc744-postgresql-older-binary-reopen.test.ts), the release gate ' +
        '(scripts/release-upgrade/verify.ts) and the handbooks (docs/release-upgrade-rollback.md §3f, ' +
        'docs/crewstation-deployment.md, docs/disaster-recovery.md).',
    ]
  })
}

describe('RFC-744 — every version after v0.20.x is expand-only', () => {
  const indexed = (unique: boolean): HistoryVersion => {
    const probe = index('rfc744_probe', ['id'], { unique, nulls: 'distinct' })
    const tasks = persistenceSchema.tables.find((table) => table.id === 'tasks')!
    // One object for both lists: a registry's roster holds the very tables its contributions declare.
    const probed = { ...tasks, indexes: [...tasks.indexes, probe] }
    const extend = <T extends (typeof persistenceSchema.tables)[number]>(table: T) =>
      table.id === tasks.id ? probed : table
    const registry = {
      ...persistenceSchema,
      tables: persistenceSchema.tables.map(extend),
      contributions: persistenceSchema.contributions.map((contribution) => ({
        ...contribution,
        tables: contribution.tables.map(extend),
      })),
    }
    const previous = persistenceHead()
    return createHistoryVersion({
      registry,
      previous,
      slug: 'rfc744_probe',
      edge: deriveSchemaEdge('add-index', previous.contract.contract, compileContract(registry)),
    })
  }

  test('the older program can open a database upgraded to any of them', () => {
    const later = persistenceHistory().slice(RELEASED + 1)
    expect(later[0]?.contract.version).toBe(RELEASED + 1)
    expect(refusedByOlderPrograms(later)).toEqual([])
  })

  test('negative control: a unique index is reported with what to do, a plain one is not', () => {
    expect(refusedByOlderPrograms([indexed(false)])).toEqual([])
    const refused = refusedByOlderPrograms([indexed(true)])
    expect(refused).toHaveLength(1)
    expect(refused[0]).toContain('rfc744_probe (add-index) is not expand-only')
    expect(refused[0]).toContain('the older program will not open')
    expect(refused[0]).toContain('Have the user confirm')
    for (const [, path] of refused[0]!.matchAll(
      /((?:packages|scripts|docs)\/[\w./-]+\.(?:ts|md))/g,
    ))
      expect({ path, exists: existsSync(resolve(REPOSITORY, path!)) }).toEqual({
        path,
        exists: true,
      })
  })

  test('a sibling case that fails for the same reason says where that is written', async () => {
    // The same refusal has one code on PostgreSQL and another on SQLite.
    for (const code of ['non-expand-successor', 'binary-contract-mismatch'])
      await expect(
        olderOpens(Promise.reject(Object.assign(new Error('version 31'), { code }))),
      ).rejects.toThrow('the older program can open a database upgraded to any of them')
    // Any other refusal, and the answer of a start that succeeds, pass unchanged.
    const other = Object.assign(new Error('no catalog'), { code: 'catalog-artifact-missing' })
    await expect(olderOpens(Promise.reject(other))).rejects.toBe(other)
    expect(await olderOpens(Promise.resolve('up'))).toBe('up')
  })
})

describe('RFC-744 — the release gate keeps the steps with the real older program', () => {
  const registry = readRegistry()
  const release = (tag: string) => registry.releases.find((entry) => entry.tag === tag)!

  test('half-way before the candidate first starts, fully upgraded after doctor', () => {
    const source = readFileSync(resolve(REPOSITORY, 'scripts/release-upgrade/verify.ts'), 'utf8')
    const start = source.indexOf('export async function verifyCase(')
    const end = source.indexOf('if (import.meta.main)', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    // Without comment lines: a call that was commented out is a call that was removed.
    const flow = source
      .slice(start, end)
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//'))
      .join('\n')
    const only = (text: string): number => {
      expect({ text, count: flow.split(text).length - 1 }).toEqual({ text, count: 1 })
      return flow.indexOf(text)
    }
    const halfway = only('await verifyPostgresqlHalfway(')
    const reopen = only('await verifyPostgresqlReopen(')
    // The negative control stands first in the text, but its branch always returns or throws.
    const starts = [...flow.matchAll(/await start\('([^']+)'\)/g)].filter(
      (match) => match[1] !== 'release-upgrade-negative-control.log',
    )
    expect(starts.map((match) => match[1])).toContain('release-upgrade-candidate.log')
    expect(starts.filter((match) => match.index < halfway).map((match) => match[1])).toEqual([])
    expect(reopen).toBeGreaterThan(only("result.assertions.push('doctor-passed')"))
    // Before a case passes, what it recorded is compared with what such a case must record.
    const compared = only('assertRecorded(')
    const passed = only("result.status = 'passed'")
    expect(compared).toBeGreaterThan(reopen)
    expect(passed).toBeGreaterThan(compared)
    const comparison = flow.slice(compared, passed)
    expect(comparison).toContain('requiredReopenAssertions(options.variant, options.release, {')
    expect(comparison).toContain('candidateHead: options.candidateHead')
    expect(flow.slice(halfway, reopen)).toContain('(reopen, options.candidateHead)')
  })

  test('each check of the steps records its own name, and that name is required', () => {
    const source = readFileSync(resolve(REPOSITORY, 'scripts/release-upgrade/verify.ts'), 'utf8')
    const steps = source.slice(source.indexOf('async function verifyPostgresqlHalfway('))
    const recorded = [
      ...steps.matchAll(/\bchecked\(\s*([^,(]+)[,(]/g),
      ...steps.matchAll(/\brecordCheck\(result\.assertions, ([^,]+),/g),
    ].map((match) =>
      match[1]!
        .trim()
        // Steps 4 and 5 are shared with RFC-745's SQLite step, each with its own prefix.
        .replace('${step.assertion}', 'postgresql-reopen')
        .replace(/^['`]([\w-]+)(?::[^'`]*)?['`]$/, '$1'),
    )
    const required = requiredReopenAssertions('postgresql', release('v0.20.1'), {
      source: 20,
      candidateHead: 30,
      reached: 30,
    }).map((name) => name.split(':')[0]!)
    expect(recorded.sort()).toEqual(
      required
        // Two names are written by a function: where the upgrade stops, and what it went from and to.
        .map((name) =>
          name === 'postgresql-halfway'
            ? 'stop.assertion'
            : name === 'postgresql-reopen'
              ? 'label'
              : name,
        )
        .sort(),
    )
    expect(steps).toContain("assertion: 'postgresql-reopen',")
    expect(steps).toMatch(/label: async \(\) =>\s*postgresqlReopenLabel\(sourceVersion, /)
  })

  const binary = (tag: string): DaemonOptions['binary'] => ({
    path: `/fixture/${tag}`,
    tag,
    commit: tag,
    platform: 'linux-x86_64',
    kind: 'release-asset',
    evidenceLevel: 1,
    sha256: tag,
    verification: 'registry-sha256',
  })

  test('the steps apply to the plain PostgreSQL case, and their older program is the release that wrote the home', () => {
    const written = release('v0.20.1')
    const candidate: DaemonOptions = {
      home: '/fixture/home',
      // The candidate speaks the protocol of the newest registered release; it is not that release.
      release: { ...written, tag: 'candidate' },
      binary: binary('candidate'),
      logName: 'candidate.log',
    }
    const scenario = (releases: string[]) =>
      ({ manifest: { releases, binaries: releases.map(binary) } }) as unknown as PreparedScenario
    const input = {
      variant: 'postgresql' as const,
      release: written,
      scenario: scenario(['v0.20.0', 'v0.20.1']),
      fixture: { url: 'postgresql://fixture/database' },
      candidate,
      assertions: [] as string[],
    }
    expect(postgresqlReopenCase(input)).not.toBeNull()
    const reopen = postgresqlReopenCase(input)!
    expect(reopen.older).toEqual({ ...candidate, release: written, binary: binary('v0.20.1') })
    expect(reopen.candidate).toBe(candidate)
    expect(reopen.databaseUrl).toBe(input.fixture.url)
    // The names go to the very list the case is judged by.
    expect(reopen.assertions).toBe(input.assertions)

    expect(postgresqlReopenCase({ ...input, variant: 'postgresql-restricted-role' })).toBeNull()
    expect(postgresqlReopenCase({ ...input, variant: 'sqlite', fixture: undefined })).toBeNull()
    expect(postgresqlReopenCase({ ...input, release: release('v0.19.2') })).toBeNull()
    expect(() => postgresqlReopenCase({ ...input, fixture: undefined })).toThrow('no database')
    expect(() => postgresqlReopenCase({ ...input, scenario: scenario(['v0.20.0']) })).toThrow(
      'does not name the release that wrote its home',
    )
  })

  test('every case knows the schema version of the candidate, unless nobody can', async () => {
    const checkout = mkdtempSync(join(tmpdir(), 'rfc744-checkout-'))
    homes.push(checkout)
    const git = (...args: string[]): string => {
      const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid']
      const signing = ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false']
      const run = Bun.spawnSync(['git', ...identity, ...signing, ...args], { cwd: checkout })
      if (run.exitCode !== 0) throw new Error(`git ${args[0]}: ${run.stderr.toString()}`)
      return run.stdout.toString().trim()
    }
    const history = join(checkout, 'packages/backend/db/schema-history/epoch2')
    mkdirSync(history, { recursive: true })
    writeFileSync(join(history, '0031_fixture.contract.json'), '{}')
    git('init', '--quiet', '--initial-branch=main')
    git('commit', '--quiet', '--allow-empty', '-m', 'one')
    const former = git('rev-parse', 'HEAD')
    git('commit', '--quiet', '--allow-empty', '-m', 'two')
    const commit = git('rev-parse', 'HEAD')

    const releases = [release('v0.19.2'), release('v0.20.1')]
    const build = (source: { ref?: string; release?: (typeof releases)[number] }) =>
      buildVerificationCases({
        releases,
        variants: ['sqlite', 'chain', 'postgresql'],
        candidate: binary('candidate'),
        protocol: release('v0.20.1'),
        candidateSource: { ...source, checkout },
        binaryOptions: {},
        intermediate: release('v0.20.1'),
        expectFailure: false,
      })
    const { candidateHead, cases } = await build({})
    expect(candidateHead).toBe(31)
    expect(cases.map((entry) => [entry.release.tag, entry.variant, entry.candidateHead])).toEqual(
      releases.flatMap(({ tag }) =>
        ['sqlite', 'chain', 'postgresql'].map((variant) => [tag, variant, 31]),
      ),
    )
    // The newest published release stands between an older source and the candidate, not before itself.
    expect(
      cases
        .filter((entry) => entry.chain.length)
        .map((entry) => [entry.release.tag, entry.variant]),
    ).toEqual([['v0.19.2', 'chain']])

    // What --candidate-ref says is resolved before it is compared: another name of this commit is this checkout. Compared
    // as given, `--candidate-ref HEAD` leaves out the half-way steps, and the run passes.
    const heads = async (source: Parameters<typeof build>[0]) => {
      const built = await build(source)
      return [...new Set([built.candidateHead, ...built.cases.map((entry) => entry.candidateHead)])]
    }
    for (const ref of ['HEAD', 'main', commit, commit.slice(0, 12)])
      expect([ref, await heads({ ref })]).toEqual([ref, [31]])
    for (const ref of [former, 'no-such-branch'])
      expect([ref, await heads({ ref })]).toEqual([ref, [null]])
    expect(await heads({ release: release('v0.20.1') })).toEqual([RELEASED])

    // The command line hands over what it was given, and has no second way to the cases.
    const source = readFileSync(resolve(REPOSITORY, 'scripts/release-upgrade/verify.ts'), 'utf8')
    const main = source.slice(source.indexOf('if (import.meta.main)'))
    expect(main.split('buildVerificationCases(')).toHaveLength(2)
    expect(main).toMatch(
      /candidateSource: \{\s*release: candidateRelease,\s*ref: values\['candidate-ref'\],?\s*\}/,
    )
  })
})

describe('RFC-744 — a failure of the extra steps names the program it happened with', () => {
  /** What `describeFailure` answers follows from what was done to the program before, as with a real one. */
  function program(stopFails = false) {
    const calls: string[] = []
    const daemon = {
      home: '/fixture/home',
      token: 'token',
      // Signs in with the token of the home, so no request is made.
      release: { runtime: { capabilities: { auth: 'token' } } },
      async stop() {
        calls.push('stop')
        if (stopFails) throw new Error('did not stop cleanly')
      },
      async describeFailure(message: string) {
        const state = calls.includes('stop') ? 'was told to stop' : 'is still running'
        calls.push('describe')
        return `${message}\nolder program (pid 7) on port 4711 ${state}; see older.log`
      },
    } as unknown as OldDaemon
    return { calls, start: async () => daemon }
  }
  const options = {} as DaemonOptions
  const failure = (run: Promise<unknown>): Promise<Error> =>
    run.then(
      () => {
        throw new Error('it did not fail')
      },
      (error: Error) => error,
    )

  test('it is described while the program is still up, and the step in front keeps the mark', async () => {
    const cause = new Error('the projections differ')
    const { calls, start } = program(true)
    const error = await failure(
      inStep('reopen', () => withProgram(options, () => Promise.reject(cause), start)),
    )
    // The step comes first, then the check, then the program; a stop that fails as well is not the reason.
    expect(error.message).toBe(
      'reopen: the projections differ\nolder program (pid 7) on port 4711 is still running; see older.log',
    )
    expect(namesItsProgram(error)).toBe(true)
    expect(calls).toEqual(['describe', 'stop'])
    expect(error.cause).toBeInstanceOf(DescribedFailure)
    expect((error.cause as Error).cause).toBe(cause)
  })

  test('a stop that fails is a failure of that program too; a run without one is only stopped', async () => {
    const stuck = program(true)
    const error = await failure(withProgram(options, async () => 1, stuck.start))
    expect(error.message).toStartWith('did not stop cleanly\nolder program (pid 7) on port 4711 ')
    expect(namesItsProgram(error)).toBe(true)

    const good = program()
    expect(await withProgram(options, async () => 'done', good.start)).toBe('done')
    expect(good.calls).toEqual(['stop'])
  })

  test('a start that failed names its own port and log; any other failure outside a program does not', async () => {
    const refused = new DaemonStartError('ended on port 4711', true, 1, 'no catalog', 'older.log')
    const started = await failure(
      inStep('reopen', () =>
        withProgram(
          options,
          async () => undefined,
          () => Promise.reject(refused),
        ),
      ),
    )
    expect(started.message).toBe(`reopen: ${refused.message}`)
    expect(started.message).toContain('ended on port 4711; see older.log')
    expect(namesItsProgram(started)).toBe(true)

    const plain = await failure(inStep('reopen', () => Promise.reject(new Error('no answer'))))
    expect(plain.message).toBe('reopen: no answer')
    expect(namesItsProgram(plain)).toBe(false)
  })

  test('the end of a case leaves such a reason alone and describes its own daemon otherwise', () => {
    const source = readFileSync(resolve(REPOSITORY, 'scripts/release-upgrade/verify.ts'), 'utf8')
    const flow = source.slice(source.indexOf('export async function verifyCase('))
    const caught = flow.slice(flow.indexOf("result.status = 'passed'"), flow.indexOf('} finally {'))
    expect(caught).toMatch(
      /if \(namesItsProgram\(error\)\) \{?\s*result\.reason = message;?\s*\}?\s*else \{?\s*result\.reason = daemon \? await daemon\.describeFailure\(message\) : message\s/,
    )
    // Nothing else writes the reason there.
    expect(caught.split('result.reason')).toHaveLength(3)
  })
})
