// RFC-655 (RFC-294 S17 batch 2) — locks code-capability's four foreign-table reads closed.
//
// The capability matrix used to read integration's `webhookEndpoints`, `codeHostConnections` and `webhookTriggers` and
// source-control's `cachedRepos` itself. RFC-655 moves the three integration statements into integration
// (`createCodeHostFactQueries`), adds `redactedUrl` to source-control's repository identity read, and has bootstrap
// (`composeCodeHistoryCodeHostPorts`) bind both into code-capability's ports. This guard:
//   · keeps the four (table, file) keys out of the crossing set and out of the module ledger, and code-capability's
//     sources free of the four tables (since RFC-661 the rfc317 gate's INITIAL_DEBT no longer holds their hashes either);
//   · locks the wiring: the port record is a required argument, the daemon hands the bootstrap record, the bootstrap
//     record binds each port to the right owner method, and the three import none of each other (RFC-732 merged
//     code-capability into development-automation as two families; the rule is about those files, not the module);
//   · proves on both providers that the owner reads return what the removed statements returned (inlined below as the
//     oracle) and that the matrix facts still follow every filter — enabled endpoints only, triggers by endpoint and
//     `code-round` (enabled or not), the repository URL breaking a two-provider tie, a missing repository reading null.
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { and, asc, eq } from 'drizzle-orm'
import moduleDebt from './fixtures/rfc395-module-table-ownership-debt.json'
import {
  importEdges,
  packageSrcUnits,
  sourceUnit,
  tableOwnershipCrossings,
  targetModule,
} from './architecture/census'
import { isCapabilityFamilyFile } from './architecture/capabilityFamilies'
import { referencedPersistenceTables } from './architecture/tableOwnership'
import { persistenceSchema } from '@/bootstrap/persistenceSchema'
import { composeCodeHistoryCodeHostPorts } from '@/bootstrap/codeHistoryCodeHost'
import { composeCodeHistoryQueries } from '@/modules/development-automation/composition/codeHistoryQueries'
import { createCapabilityMatrixRead } from '@/modules/development-automation/infrastructure/code-history/capabilityMatrixRead'
import { createAgentExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createUnboundCodeHistoryReader } from './helpers/codeHistory'
import { describeEachProvider } from './helpers/eachProvider'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = 'packages/backend/src/'
const MODULES = `${SRC}modules/`

const BATCH = [
  ['cachedRepos', 'development-automation/infrastructure/code-history/repoEndpointRead.ts'],
  ['codeHostConnections', 'development-automation/infrastructure/code-history/repoEndpointRead.ts'],
  ['webhookEndpoints', 'development-automation/infrastructure/code-history/repoEndpointRead.ts'],
  ['webhookTriggers', 'development-automation/infrastructure/code-history/capabilityMatrixRead.ts'],
] as const
const FOREIGN_TABLES = new Set<string>(BATCH.map(([table]) => table))
const key = (entry: { readonly table: string; readonly file: string }) =>
  `${entry.table}|${entry.file}`
const BATCH_KEYS = BATCH.map(([table, file]) => key({ table, file }))

const TABLES = persistenceSchema.tables.map((table) => table.schemaSymbol)
const OWNERS = Object.fromEntries(
  persistenceSchema.tables.map((table) => [table.schemaSymbol, table.owner]),
)
const TABLE_IDS = Object.fromEntries(
  persistenceSchema.tables.map((table) => [table.schemaSymbol, table.id]),
)
const units = packageSrcUnits(REPO_ROOT, 'backend')
const crossings = (corpus: typeof units) =>
  tableOwnershipCrossings({
    units: corpus,
    tables: TABLES,
    owners: OWNERS,
    tableIds: TABLE_IDS,
  }).map(key)
const read = (rel: string) => readFileSync(resolve(REPO_ROOT, rel), 'utf8')
const unitAt = (path: string) => {
  const unit = units.find((candidate) => candidate.path === path)
  expect([path, unit === undefined]).toEqual([path, false])
  return unit!
}

// Compile-time: the port record is required where the matrix is built (no optional fallback that would quietly read
// "no endpoint" and turn every cell into `code-host-unconfigured`).
type RequiredArgument<
  Args extends readonly unknown[],
  Prefix extends readonly unknown[],
> = Prefix extends Args ? 'optional' : 'required'
type HistoryArgs = Parameters<typeof composeCodeHistoryQueries>
type MatrixArgs = Parameters<typeof createCapabilityMatrixRead>

const FACT_OWNERS: ReadonlySet<string> = new Set(['integration', 'source-control'])
const moduleOf = (path: string) => /^packages\/backend\/src\/modules\/([^/]+)\//.exec(path)?.[1]

describe('RFC-655 — the four code-capability crossings stay closed', () => {
  test('corpus floor: the scan really reads the backend sources', () => {
    expect(units.length).toBeGreaterThanOrEqual(701)
  })

  test('none of the four pairs is a live crossing, the ledger holds none, and code-capability reads none of the tables', () => {
    const live = new Set(crossings(units))
    expect(BATCH_KEYS.filter((pair) => live.has(pair))).toEqual([])
    const ledger = new Set(moduleDebt.entries.map(key))
    expect(BATCH_KEYS.filter((pair) => ledger.has(pair))).toEqual([])
    const codeCapability = units.filter((unit) =>
      unit.path.startsWith(`${MODULES}development-automation/`),
    )
    expect(codeCapability.length).toBeGreaterThanOrEqual(50)
    expect(
      codeCapability.flatMap((unit) =>
        referencedPersistenceTables(unit, persistenceSchema.tables)
          .filter((table) => FOREIGN_TABLES.has(table))
          .map((table) => `${table}|${unit.path}`),
      ),
    ).toEqual([])
    expect(
      existsSync(
        resolve(
          REPO_ROOT,
          `${MODULES}development-automation/infrastructure/code-history/repoEndpointRead.ts`,
        ),
      ),
    ).toBe(false)
  })

  test('positive control: the owners read their own tables, which the scan sees and does not count', () => {
    const facts = unitAt(`${MODULES}integration/infrastructure/codeHostFactQueries.ts`)
    expect([...referencedPersistenceTables(facts, persistenceSchema.tables)].sort()).toEqual([
      'codeHostConnections',
      'webhookEndpoints',
      'webhookTriggers',
    ])
    const identity = unitAt(`${MODULES}source-control/infrastructure/repositoryIdentityQueries.ts`)
    expect(referencedPersistenceTables(identity, persistenceSchema.tables)).toEqual(['cachedRepos'])
    expect(crossings([facts, identity])).toEqual([])
  })

  test('negative control: a foreign table re-added to the matrix read, or moved verbatim into a sibling, is reported', () => {
    // One scan for the four probes and the move (each scan reads the whole corpus).
    const path = `${MODULES}development-automation/infrastructure/code-history/capabilityMatrixRead.ts`
    const original = unitAt(path)
    const mutated = sourceUnit(
      path,
      original.text +
        `\nimport { tablesOf as rfc655Tables } from '@/platform/persistence/sessionTables'\n` +
        [...FOREIGN_TABLES]
          .map(
            (table) => `export const rfc655${table} = (db: never) => rfc655Tables(db).${table}\n`,
          )
          .join(''),
    )
    const moved = sourceUnit(
      `${MODULES}development-automation/infrastructure/code-history/repoEndpointRead.ts`,
      "import { tablesOf } from '@/platform/persistence/sessionTables'\n" +
        'export const endpoints = (db: never) => tablesOf(db).webhookEndpoints\n',
    )
    const movedKey =
      'webhookEndpoints|development-automation/infrastructure/code-history/repoEndpointRead.ts'
    const live = new Set(crossings([...units.filter((unit) => unit.path !== path), mutated, moved]))
    expect(
      [
        ...[...FOREIGN_TABLES].map((table) =>
          key({
            table,
            file: 'development-automation/infrastructure/code-history/capabilityMatrixRead.ts',
          }),
        ),
        movedKey,
      ].filter((pair) => !live.has(pair)),
    ).toEqual([])
    expect(moduleDebt.entries.map(key)).not.toContain(movedKey)
  })
})

describe('RFC-655 — bootstrap binds the owners into code-capability’s ports', () => {
  test('the port record is a required argument of both constructors', () => {
    const history: RequiredArgument<HistoryArgs, [HistoryArgs[0], HistoryArgs[1], HistoryArgs[2]]> =
      'required'
    const matrix: RequiredArgument<MatrixArgs, [MatrixArgs[0], MatrixArgs[1]]> = 'required'
    expect([history, matrix]).toEqual(['required', 'required'])
    expect(read(`${MODULES}development-automation/composition/codeHistoryQueries.ts`)).toContain(
      'matrix: createCodeMatrixQuery(createCapabilityMatrixRead(db, agents, codeHost)),',
    )
  })

  test('the matrix resolves the endpoint and reads triggers through the ports, triggers only for a resolved endpoint', () => {
    const matrix = read(
      `${MODULES}development-automation/infrastructure/code-history/capabilityMatrixRead.ts`,
    )
    expect(matrix).toContain(
      'const endpoint = await resolveRepoEndpoint(codeHost.endpoints, repoId)',
    )
    expect(matrix).toMatch(
      /const triggers = endpoint\.ok\s*\?\s*await codeHost\.triggers\.listCodeRoundTriggers\(endpoint\.endpointId\)\s*:\s*\[\]/,
    )
  })

  test('the daemon hands the bootstrap record, and the record binds each port to its owner method', () => {
    // Anchored to the whole initializer (the statement that follows included), so the record cannot be swapped for a
    // stand-in behind the real call text (implementation gate, RFC-655 §9). RFC-730: the code-workspace reads that
    // followed it left (the task insight snapshot is bound where workspace-insight is composed), so the next statement is
    // the task-execution participant bindings.
    expect(read(`${SRC}bootstrap/daemonHttpComposition.ts`)).toMatch(
      /const codeHistoryQueries = composeCodeHistoryQueries\(\s*input\.db,\s*createAgentExecutionQueries\(input\.db\),\s*input\.codeHistory,\s*composeCodeHistoryCodeHostPorts\(input\.db\),\s*\)\n {2}\/\/ RFC-482 \/ RFC-485: [^\n]*\n {2}const taskExecutionParticipants = composeTaskExecutionParticipantBindings\(/,
    )
    const binding = read(`${SRC}bootstrap/codeHistoryCodeHost.ts`)
    for (const line of [
      "import { createCodeHostFactQueries } from '@/modules/integration/composition'",
      "import { createRepositoryIdentityQueries } from '@/modules/source-control/composition'",
      'listEnabledEndpoints: () => codeHostFacts.listEnabledEndpoints(),',
      'readRepoUrl: (repoId: string) => repositories.redactedUrl(repoId),',
      'listConnections: () => codeHostFacts.listConnections(),',
    ])
      expect([line, binding.includes(line)]).toEqual([line, true])
    expect(binding).toMatch(
      /listCodeRoundTriggers: \(endpointId: string\) =>\s*codeHostFacts\.listCodeRoundTriggers\(endpointId\),/,
    )
  })

  test('the capability-template and code-history files, integration and source-control import none of each other', () => {
    const family = units.filter((unit) => isCapabilityFamilyFile(unit.path))
    expect(family.length).toBeGreaterThanOrEqual(50)
    const owners = units.filter((unit) => FACT_OWNERS.has(moduleOf(unit.path) ?? ''))
    expect(owners.length).toBeGreaterThanOrEqual(230)
    const edgesTo = (from: typeof units, forbidden: (context: string, rest: string) => boolean) =>
      from.flatMap((unit) =>
        importEdges(unit)
          .filter((edge) => {
            const target = targetModule(edge)
            return target !== null && forbidden(target.context, target.rest)
          })
          .map((edge) => `${unit.path} -> ${edge.specifier}`),
      )
    expect(edgesTo(family, (context) => FACT_OWNERS.has(context))).toEqual([])
    // An import names the target without its extension; the family test takes a file.
    expect(
      edgesTo(owners, (context, rest) => isCapabilityFamilyFile(`${MODULES}${context}/${rest}.ts`)),
    ).toEqual([])
  })
})

const NOW = 1_700_000_000_000
const REPO = 'group/app'

async function seedEndpoint(
  db: PersistenceDb,
  id: string,
  provider: 'gitlab' | 'github',
  enabled: boolean,
) {
  const { webhookEndpoints } = tablesOf(db)
  await insertOne(db, webhookEndpoints, {
    id,
    name: id,
    provider,
    urlToken: `aw_whk_${id}`,
    secretEnc: 'sealed',
    enabled,
  })
}

async function seedConnection(db: PersistenceDb, provider: 'gitlab' | 'github', baseUrl: string) {
  const { codeHostConnections } = tablesOf(db)
  await insertOne(db, codeHostConnections, {
    provider,
    baseUrl,
    repositoryUrlPrefixesJson: '[]',
    tokenEnc: 'sealed',
    tokenHint: 'abcd',
    connectionGeneration: `gen-${provider}`,
    updatedAt: NOW,
  })
}

async function seedRepo(db: PersistenceDb, id: string, urlRedacted: string | null) {
  const { cachedRepos } = tablesOf(db)
  await insertOne(db, cachedRepos, {
    id,
    urlHash: `hash-${id}`,
    urlRedacted,
    localPath: `/tmp/rfc655/${id}`,
    lastFetchedAt: NOW,
    createdAt: NOW,
  })
}

async function seedTrigger(
  db: PersistenceDb,
  input: {
    readonly id: string
    readonly endpointId: string
    readonly capability: string
    readonly events: readonly string[]
    readonly launchKind?: 'code-round' | 'workflow'
    readonly enabled?: boolean
  },
) {
  const { webhookTriggers } = tablesOf(db)
  await insertOne(db, webhookTriggers, {
    id: input.id,
    name: input.id,
    endpointId: input.endpointId,
    ownerUserId: 'u-rfc655',
    enabled: input.enabled ?? true,
    repoScope: JSON.stringify({ kind: 'paths', paths: [REPO] }),
    eventTypes: JSON.stringify(input.events),
    launchKind: input.launchKind ?? 'code-round',
    launchRefId: input.capability,
    launchPayload: JSON.stringify({ capability: input.capability }),
    autoRegisterRepos: false,
  })
}

async function seedCell(db: PersistenceDb, capability: string) {
  const { repoCapabilityConfig } = tablesOf(db)
  await insertOne(db, repoCapabilityConfig, {
    id: `cell-${capability}`,
    repoId: REPO,
    capability,
    templateId: null,
    enabled: true,
    createdAt: NOW,
    updatedAt: NOW,
  })
}

const byId = <T extends { readonly id: string }>(rows: readonly T[]) =>
  [...rows].sort((a, b) => a.id.localeCompare(b.id))

describeEachProvider(
  'RFC-655 — the owner reads return what the removed statements returned',
  (harness) => {
    test('endpoints, connections, triggers and the repository URL match the removed SQL, one statement each', async () => {
      const db = harness.db
      await seedEndpoint(db, 'ep-gitlab', 'gitlab', true)
      await seedEndpoint(db, 'ep-github', 'github', true)
      await seedEndpoint(db, 'ep-off', 'gitlab', false)
      await seedConnection(db, 'gitlab', 'https://gitlab.example.com/api/v4')
      await seedConnection(db, 'github', 'https://api.github.com')
      await seedRepo(db, REPO, 'https://github.com/group/app.git')
      await seedRepo(db, 'group/no-url', null)
      await seedTrigger(db, {
        id: 'tr-round',
        endpointId: 'ep-github',
        capability: 'ci-fix',
        events: ['pipeline_failed'],
      })
      await seedTrigger(db, {
        id: 'tr-round-off',
        endpointId: 'ep-github',
        capability: 'mr-review',
        events: ['mr_opened'],
        enabled: false,
      })
      await seedTrigger(db, {
        id: 'tr-workflow',
        endpointId: 'ep-github',
        capability: 'mr-review',
        events: ['mr_opened'],
        launchKind: 'workflow',
      })
      await seedTrigger(db, {
        id: 'tr-other',
        endpointId: 'ep-gitlab',
        capability: 'ci-fix',
        events: ['mr_opened'],
      })

      const { webhookEndpoints, codeHostConnections, webhookTriggers, cachedRepos } = tablesOf(db)
      // The removed statements (code-capability/infrastructure/repoEndpointRead.ts and capabilityMatrixRead.ts at
      // 792d77559), verbatim.
      const endpointOracle = await db
        .select({ id: webhookEndpoints.id, provider: webhookEndpoints.provider })
        .from(webhookEndpoints)
        .where(eq(webhookEndpoints.enabled, true))
      const connectionOracle = await db
        .select({
          provider: codeHostConnections.provider,
          baseUrl: codeHostConnections.baseUrl,
          repositoryUrlPrefixesJson: codeHostConnections.repositoryUrlPrefixesJson,
        })
        .from(codeHostConnections)
      const triggerOracle = await db
        .select({
          id: webhookTriggers.id,
          launchRefId: webhookTriggers.launchRefId,
          repoScope: webhookTriggers.repoScope,
          eventTypes: webhookTriggers.eventTypes,
        })
        .from(webhookTriggers)
        .where(
          and(
            eq(webhookTriggers.endpointId, 'ep-github'),
            eq(webhookTriggers.launchKind, 'code-round'),
          ),
        )
        // The removed read had no order, and PostgreSQL moved every edited trigger (RFC-733 implementation gate).
        .orderBy(asc(webhookTriggers.createdAt), asc(webhookTriggers.id))
      const urlOracle = async (repoId: string) => {
        const [repo] = await db
          .select({ urlRedacted: cachedRepos.urlRedacted })
          .from(cachedRepos)
          .where(eq(cachedRepos.id, repoId))
          .limit(1)
        return repo?.urlRedacted ?? null
      }

      const ports = composeCodeHistoryCodeHostPorts(db)
      const recording = harness.recordStatements()
      try {
        const endpoints = await ports.endpoints.listEnabledEndpoints()
        const connections = await ports.endpoints.listConnections()
        const triggers = await ports.triggers.listCodeRoundTriggers('ep-github')
        const urls = [
          await ports.endpoints.readRepoUrl(REPO),
          await ports.endpoints.readRepoUrl('group/no-url'),
          await ports.endpoints.readRepoUrl('group/missing'),
        ]
        expect(recording.selects()).toHaveLength(6)
        expect(endpoints).toEqual(endpointOracle)
        expect(byId(endpoints)).toEqual([
          { id: 'ep-github', provider: 'github' },
          { id: 'ep-gitlab', provider: 'gitlab' },
        ])
        expect(connections).toEqual(connectionOracle)
        expect(connections.map((row) => row.provider).sort()).toEqual(['github', 'gitlab'])
        expect(triggers).toEqual(triggerOracle)
        // Enabled or not, only this endpoint's `code-round` triggers.
        expect(byId(triggers).map((row) => row.id)).toEqual(['tr-round', 'tr-round-off'])
        expect(urls).toEqual([
          await urlOracle(REPO),
          await urlOracle('group/no-url'),
          await urlOracle('group/missing'),
        ])
        expect(urls).toEqual(['https://github.com/group/app.git', null, null])
      } finally {
        recording.stop()
      }
    })

    test('the matrix facts follow every filter through the composed record', async () => {
      const db = harness.db
      // Two providers have endpoints, so the repository's URL has to break the tie (github); a disabled second github
      // endpoint must not make the choice ambiguous.
      await seedEndpoint(db, 'ep-gitlab', 'gitlab', true)
      await seedEndpoint(db, 'ep-github', 'github', true)
      await seedEndpoint(db, 'ep-github-off', 'github', false)
      await seedConnection(db, 'gitlab', 'https://gitlab.example.com/api/v4')
      await seedConnection(db, 'github', 'https://api.github.com')
      await seedRepo(db, REPO, 'https://github.com/group/app.git')
      // ci-fix: a disabled `code-round` trigger on the chosen endpoint still counts, and carries the wake source.
      await seedTrigger(db, {
        id: 'tr-ci',
        endpointId: 'ep-github',
        capability: 'ci-fix',
        events: ['pipeline_failed'],
        enabled: false,
      })
      // mr-review: only a workflow trigger on the chosen endpoint — not a code-round trigger.
      await seedTrigger(db, {
        id: 'tr-workflow',
        endpointId: 'ep-github',
        capability: 'mr-review',
        events: ['mr_opened'],
        launchKind: 'workflow',
      })
      // mr-comment-fix: only a code-round trigger on the other provider's endpoint.
      await seedTrigger(db, {
        id: 'tr-gitlab',
        endpointId: 'ep-gitlab',
        capability: 'mr-comment-fix',
        events: ['mr_note'],
      })
      for (const capability of ['ci-fix', 'mr-review', 'mr-comment-fix'])
        await seedCell(db, capability)

      const read = createCapabilityMatrixRead(
        db,
        createAgentExecutionQueries(db),
        composeCodeHistoryCodeHostPorts(db),
      )
      const recording = harness.recordStatements()
      let rows: Awaited<ReturnType<typeof read.loadForRepo>>
      try {
        rows = await read.loadForRepo(REPO)
        // cells, endpoints, repository URL + connections (the tie), triggers — no template or agent to read.
        expect(recording.selects()).toHaveLength(5)
      } finally {
        recording.stop()
      }
      const facts = Object.fromEntries(
        rows.map((row) => [
          row.capability,
          {
            codeHostConfigured: row.facts.codeHostConfigured,
            hasTrigger: row.facts.hasTrigger,
            hasWakeSource: row.facts.hasWakeSource,
          },
        ]),
      )
      expect(facts).toEqual({
        'ci-fix': { codeHostConfigured: true, hasTrigger: true, hasWakeSource: true },
        'mr-review': { codeHostConfigured: true, hasTrigger: false, hasWakeSource: false },
        'mr-comment-fix': { codeHostConfigured: true, hasTrigger: false, hasWakeSource: false },
      })

      // The same route answer through the composed history queries (the daemon's shape).
      const matrix = await composeCodeHistoryQueries(
        db,
        createAgentExecutionQueries(db),
        createUnboundCodeHistoryReader(),
        composeCodeHistoryCodeHostPorts(db),
      ).matrix.forRepo(REPO)
      expect(
        matrix
          .filter((row) => row.issues.some((issue) => issue.code === 'code-host-unconfigured'))
          .map((row) => row.capability),
      ).toEqual([])
    })

    test('without the repository URL the tie cannot break: every cell reads code-host-unconfigured and no trigger is read', async () => {
      const db = harness.db
      await seedEndpoint(db, 'ep-gitlab', 'gitlab', true)
      await seedEndpoint(db, 'ep-github', 'github', true)
      await seedConnection(db, 'gitlab', 'https://gitlab.example.com/api/v4')
      await seedConnection(db, 'github', 'https://api.github.com')
      await seedTrigger(db, {
        id: 'tr-ci',
        endpointId: 'ep-github',
        capability: 'ci-fix',
        events: ['pipeline_failed'],
      })
      await seedCell(db, 'ci-fix')
      const read = createCapabilityMatrixRead(
        db,
        createAgentExecutionQueries(db),
        composeCodeHistoryCodeHostPorts(db),
      )
      const recording = harness.recordStatements()
      try {
        const [row] = await read.loadForRepo(REPO)
        expect([row?.facts.codeHostConfigured, row?.facts.hasTrigger]).toEqual([false, false])
        // cells, endpoints, repository URL + connections; the missing repository reads null and no trigger read follows.
        expect(recording.selects()).toHaveLength(4)
      } finally {
        recording.stop()
      }
    })
  },
)
