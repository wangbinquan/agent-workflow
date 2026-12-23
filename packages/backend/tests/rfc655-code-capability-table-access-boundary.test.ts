// RFC-655 (RFC-294 S17 batch 2) — the capability matrix reads endpoints, connections, triggers and the repository URL from their owners.
//
// Behaviour on both providers: the owner reads return what the removed statements returned (inlined below as the oracle), and
// the matrix facts still follow every filter — enabled endpoints only, triggers by endpoint and `code-round` (enabled or not),
// the repository URL breaking a two-provider tie, a missing repository reading null. Source: the port record is a required
// argument and binds each port to the right owner method (`WIRING`, with a control).
// That no other module references the four tables is rfc317-table-ownership's rule.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { and, asc, eq } from 'drizzle-orm'
import { composeCodeHistoryCodeHostPorts } from '@/bootstrap/codeHistoryCodeHost'
import { composeCodeHistoryQueries } from '@/modules/development-automation/composition/codeHistoryQueries'
import { createCapabilityMatrixRead } from '@/modules/development-automation/infrastructure/code-history/capabilityMatrixRead'
import { createAgentExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { blindClauses, brokenPlaces, type PlacedLock } from '../../shared/tests/helpers/sourceLock'
import { createUnboundCodeHistoryReader } from './helpers/codeHistory'
import { describeEachProvider } from './helpers/eachProvider'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = 'packages/backend/src/'
const MODULES = `${SRC}modules/`
const read = (rel: string) => readFileSync(resolve(REPO_ROOT, rel), 'utf8')

// Compile-time: the port record is required where the matrix is built (no optional fallback that would quietly read
// "no endpoint" and turn every cell into `code-host-unconfigured`).
type RequiredArgument<
  Args extends readonly unknown[],
  Prefix extends readonly unknown[],
> = Prefix extends Args ? 'optional' : 'required'
type HistoryArgs = Parameters<typeof composeCodeHistoryQueries>
type MatrixArgs = Parameters<typeof createCapabilityMatrixRead>

const WIRING = {
  // the matrix resolves the endpoint and reads triggers through the ports, triggers only for a resolved endpoint
  capabilityMatrixRead: {
    at: `${MODULES}development-automation/infrastructure/code-history/capabilityMatrixRead.ts`,
    says: [
      'const endpoint = await resolveRepoEndpoint(codeHost.endpoints, repoId)',
      /const triggers = endpoint\.ok\s*\?\s*await codeHost\.triggers\.listCodeRoundTriggers\(endpoint\.endpointId\)\s*:\s*\[\]/,
    ],
  },
  // the daemon hands the bootstrap record, and the record binds each port to its owner method
  // Anchored to the whole initializer (the statement that follows included), so the record cannot be swapped for a
  // stand-in behind the real call text (implementation gate, RFC-655 §9). RFC-730: the code-workspace reads that
  // followed it left (the task insight snapshot is bound where workspace-insight is composed), so the next statement is
  // the task-execution participant bindings.
  daemonHttpComposition: {
    at: `${SRC}bootstrap/daemonHttpComposition.ts`,
    says: [
      /const codeHistoryQueries = composeCodeHistoryQueries\(\s*input\.db,\s*createAgentExecutionQueries\(input\.db\),\s*input\.codeHistory,\s*composeCodeHistoryCodeHostPorts\(input\.db\),\s*\)\n {2}\/\/ RFC-482 \/ RFC-485: [^\n]*\n {2}const taskExecutionParticipants = composeTaskExecutionParticipantBindings\(/,
    ],
  },
  codeHistoryCodeHost: {
    at: `${SRC}bootstrap/codeHistoryCodeHost.ts`,
    says: [
      'listEnabledEndpoints: () => codeHostFacts.listEnabledEndpoints(),',
      'readRepoUrl: (repoId: string) => repositories.redactedUrl(repoId),',
      'listConnections: () => codeHostFacts.listConnections(),',
      /listCodeRoundTriggers: \(endpointId: string\) =>\s*codeHostFacts\.listCodeRoundTriggers\(endpointId\),/,
    ],
  },
} satisfies Record<string, PlacedLock>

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

  test('the matrix resolves the endpoint and reads triggers through the ports bootstrap binds', () => {
    expect(brokenPlaces(read, WIRING)).toEqual([])
  })

  test('negative control: every clause of the table reports a text that breaks it', () => {
    expect(blindClauses(WIRING)).toEqual([])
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
