// RFC-666 (RFC-294 S17 batch 10) — six context pairs read or wrote one table of another; each statement is its owner's now.
//
// Behaviour on both providers: the owners run the removed statements (inlined below as the oracle) — same SQL and values, same
// rows and order, reads and writes on the handle they are given (visible inside an enclosing transaction, gone with its
// rollback), and the account write's replay order (the disabled owner's runtime tests end on the account write's transaction,
// at the transition's place). Source: every new dependency is required, and each consumer binds the port to the handle it
// holds — a closure over the root handle would compile too (`WIRING`, with a control).
// That no other module references the tables is rfc317-table-ownership's rule.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { and, desc, eq, sql } from 'drizzle-orm'
import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import { createPluginCachedPathReads } from '@/modules/resource-catalog/composition/intentApply'
import { createFusionSkillRows } from '@/modules/resource-catalog/composition/fusionSkillRows'
import { createMemoryScopeRows } from '@/modules/memory/composition/memoryScopeRows'
import {
  createRuntimeAvailabilityLookup,
  createRuntimeProfileRows,
} from '@/modules/runtime-management/composition/runtimeProfileRows'
import type { CreateIdentityAccessRuntimeInput } from '@/modules/identity-access/composition'
import type { DisabledOwnerRuntimeTests } from '@/modules/identity-access/application/ports/disabledOwnerRuntimeTests'
import {
  persistAccountOperations,
  persistUserAccessOperations,
  type createUserAccessTransactionRunner,
} from '@/modules/identity-access/infrastructure/userAccessPersistence'
import type { composeRealtimeRuntimeFor } from '@/modules/runtime-management/composition'
import { DrizzleRealtimeStore } from '@/modules/runtime-management/infrastructure/realtimeStore'
import type { composeIntentApplyArtifactLifecycle } from '@/modules/intent/composition/apply'
import type { createIntentApplyArtifactLifecycle } from '@/modules/intent/infrastructure/intentApplyArtifactLifecycle'
import type { composeIntentPersistence } from '@/modules/intent/composition/persistence'
import type {
  composeIntentMaintenanceCommandsForDatabase,
  composeIntentMaintenanceSnapshotQueriesFor,
} from '@/modules/intent/composition/maintenance'
import type {
  createAuthorizedIntentPersistence,
  createIntentPersistence,
} from '@/modules/intent/infrastructure/intentPersistence'
import type { IntentSqlPersistence } from '@/modules/intent/infrastructure/intentSqlPersistence'
import type { IntentRuntimeRow } from '@/modules/intent/application/ports/intentRuntimeRows'
import type {
  AgentMutationParticipantDependencies,
  createAgentMutationParticipant,
} from '@/modules/resource-catalog/infrastructure/agentMutationParticipant'
import type { createAgentRepository } from '@/modules/resource-catalog/infrastructure/agentRepository'
import type { createDigitalEmployeeAgentTemplateRepository } from '@/modules/resource-catalog/infrastructure/digitalEmployeeAgentTemplateCatalog'
import type { composeDigitalEmployeeAgentTemplateCatalogFor } from '@/modules/resource-catalog/composition/digitalEmployeeAgentTemplateCatalog'
import type { IntentApplyResourcePortFactoryDependencies } from '@/modules/resource-catalog/infrastructure/aggregateAdapters/intentApplyResourcePorts'
import type { PostgresqlResourcePackageMutationSessionFactoryInput } from '@/modules/resource-catalog/infrastructure/aggregateAdapters/postgresqlResourcePackageMutationParticipants'
import type { PostgresqlResourcePackageProviderDependencies } from '@/modules/resource-catalog/composition/postgresqlResourcePackageCatalog'
import type { createFusionPersistence } from '@/modules/knowledge-evolution/infrastructure/fusionRepository'
import type { FusionParticipants } from '@/modules/knowledge-evolution/composition/fusion'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { first, rawFirst, rawRows } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { blindClauses, brokenPlaces, type PlacedLock } from '../../shared/tests/helpers/sourceLock'
import { describeEachProvider, type ProviderDatabaseHarness } from './helpers/eachProvider'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = 'packages/backend/src/'
const T0 = 1_788_100_000_000
const read = (rel: string) => readFileSync(resolve(REPO_ROOT, SRC, rel), 'utf8')

// Compile-time: every new dependency is required (an optional one would compile at a construction site that forgot it
// and fail — or silently skip the owner's statement — only when an account is disabled, a memory channel subscribes, a
// plugin install rolls forward, a runtime resolves, an agent is written or a fusion is claimed). Effective under
// `bun run typecheck`.
type RequiredKey<T, K extends keyof T> =
  Pick<T, K> extends Required<Pick<T, K>> ? 'required' : 'optional'
type RequiredArgument<
  Args extends readonly unknown[],
  Prefix extends readonly unknown[],
> = Prefix extends Args ? 'optional' : 'required'
const REQUIRED: readonly 'required'[] = [
  'required' satisfies RequiredKey<CreateIdentityAccessRuntimeInput, 'runtimeTests'>,
  'required' satisfies RequiredArgument<
    Parameters<typeof createUserAccessTransactionRunner>,
    [never, never]
  >,
  'required' satisfies RequiredArgument<
    Parameters<typeof persistUserAccessOperations>,
    [never, never]
  >,
  'required' satisfies RequiredArgument<
    ConstructorParameters<typeof DrizzleRealtimeStore>,
    [never, never, never]
  >,
  'required' satisfies RequiredKey<Parameters<typeof composeRealtimeRuntimeFor>[0], 'memoryScopes'>,
  'required' satisfies RequiredKey<
    Parameters<typeof createIntentApplyArtifactLifecycle>[0],
    'pluginCachedPaths'
  >,
  'required' satisfies RequiredKey<
    Parameters<typeof composeIntentApplyArtifactLifecycle>[0],
    'pluginCachedPaths'
  >,
  'required' satisfies RequiredArgument<
    ConstructorParameters<typeof IntentSqlPersistence>,
    [never, never]
  >,
  'required' satisfies RequiredArgument<Parameters<typeof createIntentPersistence>, [never, never]>,
  'required' satisfies RequiredKey<
    Parameters<typeof createAuthorizedIntentPersistence>[0],
    'createRuntimeRows'
  >,
  'required' satisfies RequiredKey<
    Parameters<typeof composeIntentPersistence>[0],
    'createRuntimeRows'
  >,
  'required' satisfies RequiredKey<
    Parameters<typeof composeIntentMaintenanceSnapshotQueriesFor>[0],
    'createRuntimeRows'
  >,
  'required' satisfies RequiredKey<
    Parameters<typeof composeIntentMaintenanceCommandsForDatabase>[0],
    'createRuntimeRows'
  >,
  'required' satisfies RequiredKey<AgentMutationParticipantDependencies, 'runtimeLookup'>,
  'required' satisfies RequiredArgument<Parameters<typeof createAgentMutationParticipant>, [never]>,
  'required' satisfies RequiredKey<Parameters<typeof createAgentRepository>[0], 'runtimes'>,
  'required' satisfies RequiredArgument<
    Parameters<typeof createDigitalEmployeeAgentTemplateRepository>,
    [never]
  >,
  'required' satisfies RequiredArgument<
    Parameters<typeof composeDigitalEmployeeAgentTemplateCatalogFor>,
    [never, never]
  >,
  'required' satisfies RequiredKey<IntentApplyResourcePortFactoryDependencies, 'runtimeLookup'>,
  'required' satisfies RequiredKey<
    PostgresqlResourcePackageMutationSessionFactoryInput,
    'runtimeLookup'
  >,
  'required' satisfies RequiredKey<PostgresqlResourcePackageProviderDependencies, 'runtimeLookup'>,
  'required' satisfies RequiredKey<
    Parameters<typeof createFusionPersistence>[0],
    'createSkillRows'
  >,
  'required' satisfies RequiredKey<FusionParticipants, 'createSkillRows'>,
]

const WIRING = {
  // bootstrap hands the owners to every production root
  // The daemon's provider core: identity-access (account writes) and the realtime store (memory channel).
  providerCoreCreateIdentityAccessRuntime: {
    at: 'bootstrap/daemonModules/providerCore.ts',
    within: ['createIdentityAccessRuntime({', '\n  })'],
    compact: true,
    says: ['runtimeTests:composeDisabledOwnerRuntimeTests(),'],
  },
  providerCoreComposeRealtimeRuntimeFor: {
    at: 'bootstrap/daemonModules/providerCore.ts',
    within: ['composeRealtimeRuntimeFor({', '\n    })'],
    compact: true,
    says: ['memoryScopes:createMemoryScopeRows,'],
  },
  commandBootstrapsComposeResourcePackageRuntime: {
    at: 'bootstrap/commandBootstraps.ts',
    within: ['composeResourcePackageRuntime({', '\n  })'],
    compact: true,
    says: ['runtimeLookup:createRuntimeAvailabilityLookup,'],
  },
  // The daemon's intent bundle: persistence, maintenance snapshot, artifact lifecycle, apply resources.
  intentComposeIntentPersistence: {
    at: 'bootstrap/daemonModules/intent.ts',
    within: ['composeIntentPersistence({', '\n  })'],
    compact: true,
    says: ['createRuntimeRows:createRuntimeProfileRows,'],
  },
  intentComposeIntentMaintenanceSnapshotQueriesFor: {
    at: 'bootstrap/daemonModules/intent.ts',
    within: ['composeIntentMaintenanceSnapshotQueriesFor({', '\n  })'],
    compact: true,
    says: ['createRuntimeRows:createRuntimeProfileRows,'],
  },
  intentComposeIntentApplyArtifactLifecycle: {
    at: 'bootstrap/daemonModules/intent.ts',
    within: ['composeIntentApplyArtifactLifecycle({', '\n  })'],
    compact: true,
    says: ['pluginCachedPaths:createPluginCachedPathReads(db),'],
  },
  intentComposeIntentApplyResourceBinding: {
    at: 'bootstrap/daemonModules/intent.ts',
    within: ['composeIntentApplyResourceBinding({', '\n    })'],
    compact: true,
    says: ['runtimeLookup:createRuntimeAvailabilityLookup,'],
  },
  // The maintenance Worker (standalone and CrewStation share this graph).
  maintenanceWorkerGraphComposeIntentMaintenanceCommandsForDatabase: {
    at: 'bootstrap/maintenanceWorkerGraph.ts',
    within: ['composeIntentMaintenanceCommandsForDatabase({', '\n  })'],
    compact: true,
    says: ['createRuntimeRows:createRuntimeProfileRows,'],
  },
  maintenanceWorkerGraphComposeIntentApplyArtifactLifecycle: {
    at: 'bootstrap/maintenanceWorkerGraph.ts',
    within: ['composeIntentApplyArtifactLifecycle({', '\n      })'],
    compact: true,
    says: ['pluginCachedPaths:createPluginCachedPathReads(client),'],
  },
  // The daemon's resource catalog bundle (digital employee agent templates) and HTTP packages.
  resourceCatalogComposeDigitalEmployeeAgentTemplateCatalogFor: {
    at: 'bootstrap/daemonModules/resourceCatalog.ts',
    within: ['composeDigitalEmployeeAgentTemplateCatalogFor(', '\n  )'],
    compact: true,
    says: [
      'composeDigitalEmployeeAgentTemplateCatalogParticipant,',
      'createRuntimeAvailabilityLookup,',
    ],
  },
  daemonHttpCompositionComposeResourcePackageRuntime: {
    at: 'bootstrap/daemonHttpComposition.ts',
    within: ['composeResourcePackageRuntime({', '\n  })'],
    compact: true,
    says: ['runtimeLookup:createRuntimeAvailabilityLookup,'],
  },
  // The daemon's fusion bundle.
  fusionComposeFusionOperationsFor: {
    at: 'bootstrap/daemonModules/fusion.ts',
    within: ['composeFusionOperationsFor({', '\n  })'],
    compact: true,
    says: ['createSkillRows:createFusionSkillRows,'],
  },
  // the consumers bind the port to the handle they hold
  // The account write runner's transaction, at the transition's place in the replayed order.
  userAccessPersistence: {
    at: 'modules/identity-access/infrastructure/userAccessPersistence.ts',
    compact: true,
    says: [
      "if(operation.kind==='transition-disabled-owner'){awaitruntimeTests.end(tx,{userId:operation.userId,now:operation.now})continue}awaitpersistAccountOperation(tx,operation)",
      'awaitpersistUserAccessOperations(tx,buffered.operations,runtimeTests)',
    ],
  },
  realtimeStore: {
    at: 'modules/runtime-management/infrastructure/realtimeStore.ts',
    compact: true,
    says: ['returnawaitthis.memoryScopes(this.db).scope(memoryId)'],
  },
  // A row with an empty cached path is still checked; only a missing row skips the check.
  intentApplyArtifactLifecycle: {
    at: 'modules/intent/infrastructure/intentApplyArtifactLifecycle.ts',
    compact: true,
    says: [
      'constcachedPath=awaitinput.pluginCachedPaths.cachedPath(artifact.pluginId)if(cachedPath!==null&&!(awaitcontent.pluginExists(cachedPath)))',
    ],
  },
  intentSqlPersistence: {
    at: 'modules/intent/infrastructure/intentSqlPersistence.ts',
    compact: true,
    says: [
      'constrow=awaitthis.createRuntimeRows(this.database).byName(selected)',
      'constrows=awaitthis.createRuntimeRows(this.database).listByName()',
    ],
  },
  agentMutationParticipant: {
    at: 'modules/resource-catalog/infrastructure/agentMutationParticipant.ts',
    compact: true,
    says: ['construntimes=dependencies.runtimeLookup(transaction)'],
  },
  // The decision claim and the apply re-check read on their transactions, the identity on the root handle.
  fusionRepository: {
    at: 'modules/knowledge-evolution/infrastructure/fusionRepository.ts',
    compact: true,
    says: [
      'constlive=awaitreadySkillOn(tx,skillRows,target.skillId)',
      'constrow=awaitreadySkillOn(tx,skillRows,skillId)',
      'constrow=awaitreadySkillOn(db,skillRows,skillId)',
      'returnawaitskillRows(tx).grantLevel(skillId,actor.user.id)',
      // The access view's grant read stays on the view's transaction (implementation gate: `db` would compile too).
      'awaitgrantInTx(tx,skillRows,actor,skill.id)',
      '(awaitskillRows(db).fusionVersions(fusion.id)).filter(',
      'awaitassertClaimSkill(tx,skillRows,row,command.actor)',
      'awaitassertClaimSkill(tx,skillRows,currentFusion,command.actor)',
    ],
  },
  // The standalone CLI roots (users and packages) each build identity-access with the owner.
  standaloneIdentityAccess: {
    at: 'bootstrap/commandBootstraps.ts',
    says: [
      /(?:createIdentityAccessRuntime\(\{[^}]*runtimeTests: composeDisabledOwnerRuntimeTests\(\),[\s\S]*?){2}/,
    ],
    times: { 'createIdentityAccessRuntime({': 2 },
  },
  oidcIdentityCrossContext: {
    at: 'modules/identity-access/infrastructure/oidcIdentityCrossContext.ts',
    says: ['await persistAccountOperations(tx,'],
    never: ['persistUserAccessOperations('],
  },
  externalIdentityProvisioning: {
    at: 'modules/identity-access/infrastructure/externalIdentityProvisioning.ts',
    says: ['await persistAccountOperations(tx,'],
    never: ['persistUserAccessOperations('],
  },
} satisfies Record<string, PlacedLock>

describe('RFC-666 — wiring', () => {
  test('every new dependency is required', () => {
    expect(REQUIRED).toHaveLength(23)
  })

  test('the consumers bind the port to the handle they hold', () => {
    expect(brokenPlaces(read, WIRING)).toEqual([])
  })

  test('negative control: every clause of the table reports a text that breaks it', () => {
    expect(blindClauses(WIRING)).toEqual([])
  })
})

/** The removed statements, verbatim from HEAD `3ca99af9` (the oracle). */
const removed = {
  async endDisabledOwner(tx: PersistenceDb, userId: string, now: number) {
    const { mcpRuntimeTestSessions } = tablesOf(tx)
    await tx
      .update(mcpRuntimeTestSessions)
      .set({
        status: 'ending',
        endReason: 'access-revoked',
        idleDeadlineAt: null,
        sessionVersion: sql`${mcpRuntimeTestSessions.sessionVersion} + 1`,
        updatedAt: now,
      })
      .where(
        and(
          eq(mcpRuntimeTestSessions.ownerUserId, userId),
          eq(mcpRuntimeTestSessions.status, 'active'),
        ),
      )
  },
  async memoryScope(db: PersistenceDb, memoryId: string) {
    const { memories } = tablesOf(db)
    const rows = await db
      .select({ scopeType: memories.scopeType, scopeId: memories.scopeId })
      .from(memories)
      .where(eq(memories.id, memoryId))
      .limit(1)
    return rows[0] ?? null
  },
  async pluginRow(db: PersistenceDb, pluginId: string) {
    const { plugins } = tablesOf(db)
    return await first(
      db
        .select({ cachedPath: plugins.cachedPath })
        .from(plugins)
        .where(eq(plugins.id, pluginId))
        .limit(1),
    )
  },
  runtimeColumns(db: object) {
    const { runtimes } = tablesOf(db)
    return sql`
  ${runtimes.id} AS "id",
  ${runtimes.name} AS "name",
  ${runtimes.probeFence} AS "probeFence",
  ${runtimes.protocol} AS "protocol",
  ${runtimes.binaryPath} AS "binaryPath",
  ${runtimes.enabled} AS "enabled",
  ${runtimes.model} AS "model",
  ${runtimes.variant} AS "variant",
  ${runtimes.temperature} AS "temperature",
  ${runtimes.steps} AS "steps",
  ${runtimes.maxSteps} AS "maxSteps",
  ${runtimes.isSandbox} AS "isSandbox",
  ${runtimes.configDirEnv} AS "configDirEnv",
  ${runtimes.configDirName} AS "configDirName",
  ${runtimes.extraArgsJson} AS "extraArgsJson"
`
  },
  codecs: {
    probeFence: 'int',
    enabled: 'bool',
    temperature: 'real',
    steps: 'int',
    maxSteps: 'int',
    isSandbox: 'bool',
  } as const,
  async runtimeByName(db: PersistenceDb, selected: string) {
    const { runtimes } = tablesOf(db)
    return (
      (await rawFirst<IntentRuntimeRow>(
        db,
        sql`
        SELECT ${removed.runtimeColumns(db)} FROM ${runtimes}
        WHERE ${runtimes.name} = ${selected} LIMIT 1
      `,
        removed.codecs,
      )) ?? null
    )
  },
  async runtimeInventory(db: PersistenceDb) {
    const { runtimes } = tablesOf(db)
    return await rawRows<IntentRuntimeRow>(
      db,
      sql`
        SELECT ${removed.runtimeColumns(db)} FROM ${runtimes}
        ORDER BY ${runtimes.name}
      `,
      removed.codecs,
    )
  },
  async runtimeAvailability(transaction: PersistenceDb, name: string) {
    const { runtimes } = tablesOf(transaction)
    const row = await first(
      transaction
        .select({ enabled: runtimes.enabled })
        .from(runtimes)
        .where(eq(runtimes.name, name)),
    )
    return row === undefined ? null : Object.freeze({ enabled: row.enabled })
  },
  async readySkill(tx: PersistenceDb, skillId: string) {
    const { skills } = tablesOf(tx)
    return await first(
      tx
        .select()
        .from(skills)
        .where(and(eq(skills.id, skillId), eq(skills.reservationState, 'ready'))),
    )
  },
  async grant(tx: PersistenceDb, skillId: string, userId: string) {
    const { resourceGrants } = tablesOf(tx)
    const row = await first(
      tx
        .select({ level: resourceGrants.level })
        .from(resourceGrants)
        .where(
          and(
            eq(resourceGrants.resourceType, 'skill'),
            eq(resourceGrants.resourceId, skillId),
            eq(resourceGrants.userId, userId),
          ),
        ),
    )
    return row?.level ?? null
  },
  async fusionVersions(db: PersistenceDb, fusionId: string) {
    const { skillVersions } = tablesOf(db)
    return await db
      .select()
      .from(skillVersions)
      .where(eq(skillVersions.fusionId, fusionId))
      .orderBy(desc(skillVersions.versionIndex))
  },
}

/** Runs `body`, returning its value with the statements it executed (text and bound values). */
async function recorded<T>(harness: ProviderDatabaseHarness, body: () => Promise<T>) {
  const recording = harness.recordStatements()
  try {
    const value = await body()
    return {
      value,
      statements: recording.statements.map((statement) => ({
        sql: statement.sql,
        values: statement.values,
      })),
    }
  } finally {
    recording.stop()
  }
}

const touching = (statements: readonly { readonly sql: string }[], table: string) =>
  statements.filter((statement) => statement.sql.includes(table))

const HASH = 'a'.repeat(64)

async function seedUser(db: PersistenceDb, id: string, status: 'active' | 'disabled' | 'invited') {
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id,
    username: id,
    displayName: id,
    role: 'user',
    status,
    forcePasswordChange: false,
    createdAt: T0,
    updatedAt: T0,
  })
}

/** Two owners' runtime test sessions: active idle, active mid-turn, already ended. */
async function seedRuntimeTests(db: PersistenceDb) {
  await seedUser(db, 'rfc666-owner', 'active')
  await seedUser(db, 'rfc666-other', 'active')
  const { mcps, mcpRuntimeTestSessions } = tablesOf(db)
  // One live session per (MCP, owner): the owner's two live sessions test two MCPs.
  for (const id of ['rfc666-mcp', 'rfc666-mcp-2'])
    await insertOne(db, mcps, {
      id,
      name: id,
      description: '',
      type: 'remote',
      config: JSON.stringify({ url: 'https://example.test/mcp' }),
      enabled: true,
      ownerUserId: 'rfc666-owner',
      visibility: 'private',
      aclRevision: 0,
      createdAt: T0,
      updatedAt: T0,
    })
  const session = (id: string, ownerUserId: string, mcpId = 'rfc666-mcp') => ({
    id,
    mcpId,
    ownerUserId,
    clientCreateId: `create-${id}`,
    clientCreateDigest: HASH,
    mcpConfigHash: HASH,
    runtimeRowId: 'runtime-opencode',
    runtimeName: 'opencode',
    runtimeProtocol: 'opencode' as const,
    runtimeSnapshotJson: '{}',
    runtimeBinaryPath: '/mock/opencode',
    runtimeSessionId: `native-${id}`,
    turnSeq: 1,
    sessionVersion: 3,
    scratchRoot: `/tmp/${id}`,
    cleanupState: 'not-started' as const,
    createdAt: T0,
    updatedAt: T0,
  })
  await insertOne(db, mcpRuntimeTestSessions, {
    ...session('rfc666-idle', 'rfc666-owner'),
    status: 'active',
    nativeSessionState: 'ready',
    idleDeadlineAt: T0 + 600_000,
  })
  await insertOne(db, mcpRuntimeTestSessions, {
    ...session('rfc666-turn', 'rfc666-owner', 'rfc666-mcp-2'),
    status: 'active',
    nativeSessionState: 'ready',
    inFlightTurnId: 'rfc666-turn-1',
  })
  await insertOne(db, mcpRuntimeTestSessions, {
    ...session('rfc666-ended', 'rfc666-owner'),
    status: 'ended',
    endReason: 'user',
    endedAt: T0 + 1,
  })
  await insertOne(db, mcpRuntimeTestSessions, {
    ...session('rfc666-other-idle', 'rfc666-other'),
    status: 'active',
    nativeSessionState: 'ready',
    idleDeadlineAt: T0 + 600_000,
  })
}

async function sessionRows(db: PersistenceDb) {
  const { mcpRuntimeTestSessions } = tablesOf(db)
  return await db
    .select({
      id: mcpRuntimeTestSessions.id,
      status: mcpRuntimeTestSessions.status,
      endReason: mcpRuntimeTestSessions.endReason,
      idleDeadlineAt: mcpRuntimeTestSessions.idleDeadlineAt,
      sessionVersion: mcpRuntimeTestSessions.sessionVersion,
      updatedAt: mcpRuntimeTestSessions.updatedAt,
    })
    .from(mcpRuntimeTestSessions)
    .orderBy(mcpRuntimeTestSessions.id)
}

async function seedMemories(db: PersistenceDb) {
  const { memories } = tablesOf(db)
  const memory = (
    id: string,
    scopeType: 'repo' | 'global' | 'agent',
    scopeId: string | null,
    status: 'approved' | 'archived',
  ) => ({
    id,
    scopeType,
    scopeId,
    title: id,
    bodyMd: id,
    status,
    sourceKind: 'manual' as const,
    createdAt: T0,
  })
  await insertOne(db, memories, memory('rfc666-repo', 'repo', 'repo-1', 'approved'))
  await insertOne(db, memories, memory('rfc666-global', 'global', null, 'approved'))
  await insertOne(db, memories, memory('rfc666-archived', 'agent', 'agent-1', 'archived'))
}

async function seedPlugins(db: PersistenceDb) {
  const { plugins } = tablesOf(db)
  for (const [id, cachedPath] of [
    ['rfc666-plugin', '/plugins/rfc666/零/entry.ts'],
    ['rfc666-empty', ''],
  ] as const)
    await insertOne(db, plugins, {
      id,
      name: id,
      spec: `file:${id}`,
      sourceKind: 'file',
      cachedPath,
      optionsJson: '{}',
      enabled: true,
      installedAt: T0,
    })
}

/** Created out of name order: the inventory's order is the statement's, not the insertion's. */
async function seedRuntimes(db: PersistenceDb) {
  const { runtimes } = tablesOf(db)
  const runtime = (name: string, extra: Record<string, unknown>) => ({
    id: `rfc666-runtime-${name}`,
    name,
    protocol: 'opencode' as const,
    binaryPath: null,
    enabled: true,
    createdAt: T0,
    updatedAt: T0,
    ...extra,
  })
  await insertOne(
    db,
    runtimes,
    runtime('zeta', {
      protocol: 'claude-code',
      binaryPath: '/bin/zeta',
      model: 'm',
      variant: 'v',
      temperature: 0.25,
      steps: 7,
      maxSteps: 9,
      isSandbox: true,
      configDirEnv: 'ZETA_HOME',
      configDirName: '.zeta',
      extraArgsJson: '["--a","--b"]',
      probeFence: 4,
    }),
  )
  await insertOne(db, runtimes, runtime('alpha', { enabled: false }))
  await insertOne(db, runtimes, runtime('mid', {}))
}

async function seedSkills(db: PersistenceDb) {
  const { skills, skillVersions, resourceGrants } = tablesOf(db)
  for (const id of ['rfc666-reader', 'rfc666-writer', 'rfc666-agent-only'])
    await seedUser(db, id, 'active')
  for (const [id, reservationState] of [
    ['rfc666-skill', 'ready'],
    ['rfc666-reserving', 'reserving'],
  ] as const)
    await insertOne(db, skills, {
      id,
      name: id,
      description: `${id} description`,
      ownerUserId: 'rfc666-owner',
      visibility: 'private',
      contentVersion: 3,
      metaRevision: 2,
      aclRevision: 1,
      reservationState,
      createdAt: T0,
      updatedAt: T0,
    })
  // Out of version order; two sources; another fusion's version.
  for (const [versionIndex, source, fusionId] of [
    [2, 'fusion', 'rfc666-fusion'],
    [4, 'editor', 'rfc666-fusion'],
    [3, 'fusion', 'rfc666-fusion'],
    [5, 'fusion', 'rfc666-other-fusion'],
  ] as const)
    await insertOne(db, skillVersions, {
      id: `rfc666-version-${versionIndex}`,
      skillId: 'rfc666-skill',
      versionIndex,
      ...contentRowColumns(
        legacyContentRef(
          'skill-path',
          'local-file',
          `skills/rfc666-skill/versions/v${versionIndex}/files`,
        ),
      ),
      source,
      fusionId,
      authorUserId: 'rfc666-owner',
      createdAt: T0 + versionIndex,
    })
  for (const [resourceType, userId, level] of [
    ['skill', 'rfc666-reader', 'read'],
    ['skill', 'rfc666-writer', 'write'],
    ['agent', 'rfc666-agent-only', 'write'],
  ] as const)
    await insertOne(db, resourceGrants, {
      resourceType,
      resourceId: 'rfc666-skill',
      userId,
      addedBy: 'rfc666-owner',
      addedAt: T0,
      level,
    })
}

describeEachProvider(
  'RFC-666 — the owners run the removed statements',
  (harness) => {
    test('runtime tests of a disabled owner: same statement, values and rows; on the given transaction', async () => {
      const db = harness.db
      const oracle = harness.database(1)
      await seedRuntimeTests(db)
      await seedRuntimeTests(oracle.db)
      const actual = await recorded(harness, () =>
        databaseSessionFor(db).transaction(
          async (tx) =>
            await composeDisabledOwnerRuntimeTests().end(tx, {
              userId: 'rfc666-owner',
              now: T0 + 5,
            }),
        ),
      )
      const expected = await recorded(oracle, () =>
        databaseSessionFor(oracle.db).transaction(
          async (tx) => await removed.endDisabledOwner(tx, 'rfc666-owner', T0 + 5),
        ),
      )
      expect(touching(actual.statements, 'mcp_runtime_test_sessions')).toEqual(
        touching(expected.statements, 'mcp_runtime_test_sessions'),
      )
      expect(touching(actual.statements, 'mcp_runtime_test_sessions')).toHaveLength(1)
      expect(await sessionRows(db)).toEqual(await sessionRows(oracle.db))
      expect(
        (await sessionRows(db)).map((row) => [
          row.id,
          row.status,
          row.endReason,
          row.sessionVersion,
        ]),
      ).toEqual([
        ['rfc666-ended', 'ended', 'user', 3],
        ['rfc666-idle', 'ending', 'access-revoked', 4],
        ['rfc666-other-idle', 'active', null, 3],
        ['rfc666-turn', 'ending', 'access-revoked', 4],
      ])
      // Visible inside the enclosing transaction, gone with its rollback.
      await expect(
        databaseSessionFor(db).transaction(async (tx) => {
          await composeDisabledOwnerRuntimeTests().end(tx, { userId: 'rfc666-other', now: T0 + 6 })
          expect(
            (await sessionRows(tx)).find((row) => row.id === 'rfc666-other-idle'),
          ).toMatchObject({
            status: 'ending',
            endReason: 'access-revoked',
          })
          throw new Error('rfc666-rollback')
        }),
      ).rejects.toThrow('rfc666-rollback')
      expect((await sessionRows(db)).find((row) => row.id === 'rfc666-other-idle')).toMatchObject({
        status: 'active',
        endReason: null,
      })
    })

    test('the account write replays in order: the transition runs on its transaction after the earlier operations', async () => {
      const db = harness.db
      await seedRuntimeTests(db)
      await seedUser(db, 'rfc666-invited', 'invited')
      const calls: Array<{ readonly sameTransaction: boolean; readonly activated: unknown }> = []
      const { users } = tablesOf(db)
      const status = async (handle: PersistenceDb) =>
        (
          await handle
            .select({ status: users.status })
            .from(users)
            .where(eq(users.id, 'rfc666-invited'))
        )[0]?.status
      const watching = (tx: PersistenceDb): DisabledOwnerRuntimeTests => ({
        async end(transaction, input) {
          calls.push({ sameTransaction: transaction === tx, activated: await status(transaction) })
          await composeDisabledOwnerRuntimeTests().end(transaction, input)
        },
      })
      await databaseSessionFor(db).transaction(async (tx) => {
        await persistUserAccessOperations(
          tx,
          [
            { kind: 'activate-user', userId: 'rfc666-invited', now: T0 + 7 },
            { kind: 'transition-disabled-owner', userId: 'rfc666-owner', now: T0 + 7 },
          ],
          watching(tx),
        )
      })
      expect(calls).toEqual([{ sameTransaction: true, activated: 'active' }])
      expect((await sessionRows(db)).filter((row) => row.status === 'ending')).toHaveLength(2)
      // The transition keeps its place: staged before a later operation, it runs before it.
      await seedUser(db, 'rfc666-later', 'invited')
      const later: unknown[] = []
      await databaseSessionFor(db).transaction(async (tx) => {
        await persistUserAccessOperations(
          tx,
          [
            { kind: 'transition-disabled-owner', userId: 'rfc666-other', now: T0 + 7 },
            { kind: 'activate-user', userId: 'rfc666-later', now: T0 + 7 },
          ],
          {
            async end(transaction, input) {
              later.push(
                (
                  await transaction
                    .select({ status: users.status })
                    .from(users)
                    .where(eq(users.id, 'rfc666-later'))
                )[0]?.status,
              )
              await composeDisabledOwnerRuntimeTests().end(transaction, input)
            },
          },
        )
      })
      expect(later).toEqual(['invited'])
      // Restore the other owner's live session for the checks below.
      const { mcpRuntimeTestSessions } = tablesOf(db)
      await db
        .update(mcpRuntimeTestSessions)
        .set({ status: 'active', endReason: null, idleDeadlineAt: T0 + 600_000 })
        .where(eq(mcpRuntimeTestSessions.id, 'rfc666-other-idle'))
      // A failing owner statement rolls the account write back with it.
      await seedUser(db, 'rfc666-invited-2', 'invited')
      await expect(
        databaseSessionFor(db).transaction(async (tx) => {
          await persistUserAccessOperations(
            tx,
            [
              { kind: 'activate-user', userId: 'rfc666-invited-2', now: T0 + 8 },
              { kind: 'transition-disabled-owner', userId: 'rfc666-other', now: T0 + 8 },
            ],
            {
              end: async () => {
                throw new Error('rfc666-owner-failed')
              },
            },
          )
        }),
      ).rejects.toThrow('rfc666-owner-failed')
      expect(
        (
          await db
            .select({ status: users.status })
            .from(users)
            .where(eq(users.id, 'rfc666-invited-2'))
        )[0]?.status,
      ).toBe('invited')
      // OIDC sign-in and first-sighting provisioning replay account operations only: a transition fails the write.
      await seedUser(db, 'rfc666-invited-3', 'invited')
      await expect(
        databaseSessionFor(db).transaction(async (tx) => {
          await persistAccountOperations(tx, [
            { kind: 'activate-user', userId: 'rfc666-invited-3', now: T0 + 9 },
            { kind: 'transition-disabled-owner', userId: 'rfc666-other', now: T0 + 9 },
          ])
        }),
      ).rejects.toThrow('identity-access owner transitions replay only in the account write runner')
      expect(
        (
          await db
            .select({ status: users.status })
            .from(users)
            .where(eq(users.id, 'rfc666-invited-3'))
        )[0]?.status,
      ).toBe('invited')
      expect((await sessionRows(db)).find((row) => row.id === 'rfc666-other-idle')?.status).toBe(
        'active',
      )
    })

    test('memory scope: same statement, values and row; the realtime store reads it through the port', async () => {
      const db = harness.db
      await seedMemories(db)
      for (const id of ['rfc666-repo', 'rfc666-global', 'rfc666-archived', 'rfc666-missing']) {
        const actual = await recorded(harness, () => createMemoryScopeRows(db).scope(id))
        const expected = await recorded(harness, () => removed.memoryScope(db, id))
        expect([id, actual]).toEqual([id, expected])
      }
      const store = new DrizzleRealtimeStore(db, {} as never, {} as never, createMemoryScopeRows)
      expect(await store.findMemoryScope('rfc666-repo')).toEqual({
        scopeType: 'repo',
        scopeId: 'repo-1',
      })
      expect(await store.findMemoryScope('rfc666-global')).toEqual({
        scopeType: 'global',
        scopeId: null,
      })
      expect(await store.findMemoryScope('rfc666-missing')).toBeNull()
    })

    test('plugin cached path: same statement and values; null exactly when the row is gone', async () => {
      const db = harness.db
      await seedPlugins(db)
      for (const id of ['rfc666-plugin', 'rfc666-empty', 'rfc666-missing']) {
        const actual = await recorded(harness, () => createPluginCachedPathReads(db).cachedPath(id))
        const expected = await recorded(harness, () => removed.pluginRow(db, id))
        expect([id, actual.statements]).toEqual([id, expected.statements])
        expect([id, actual.value]).toEqual([id, expected.value?.cachedPath ?? null])
      }
      expect(await createPluginCachedPathReads(db).cachedPath('rfc666-empty')).toBe('')
    })

    test('intent runtime rows: same SQL, values, rows and order', async () => {
      const db = harness.db
      await seedRuntimes(db)
      for (const name of ['zeta', 'alpha', 'missing']) {
        const actual = await recorded(harness, () => createRuntimeProfileRows(db).byName(name))
        const expected = await recorded(harness, () => removed.runtimeByName(db, name))
        expect([name, actual]).toEqual([name, expected])
      }
      const actual = await recorded(harness, () => createRuntimeProfileRows(db).listByName())
      const expected = await recorded(harness, () => removed.runtimeInventory(db))
      expect(actual).toEqual(expected)
      expect(actual.value.map((row) => row.name)).toEqual(['alpha', 'mid', 'zeta'])
      expect(actual.value.find((row) => row.name === 'zeta')).toMatchObject({
        probeFence: 4,
        enabled: true,
        temperature: 0.25,
        steps: 7,
        maxSteps: 9,
        isSandbox: true,
        extraArgsJson: '["--a","--b"]',
      })
    })

    test('agent runtime lookup: same statement and answer; read on the agent write transaction', async () => {
      const db = harness.db
      await seedRuntimes(db)
      for (const name of ['mid', 'alpha', 'missing']) {
        const actual = await recorded(harness, () => createRuntimeAvailabilityLookup(db).get(name))
        const expected = await recorded(harness, () => removed.runtimeAvailability(db, name))
        expect([name, actual]).toEqual([name, expected])
      }
      const { runtimes } = tablesOf(db)
      await expect(
        databaseSessionFor(db).transaction(async (tx) => {
          await tx.update(runtimes).set({ enabled: false }).where(eq(runtimes.name, 'mid'))
          expect(await createRuntimeAvailabilityLookup(tx).get('mid')).toEqual({ enabled: false })
          throw new Error('rfc666-rollback')
        }),
      ).rejects.toThrow('rfc666-rollback')
      expect(await createRuntimeAvailabilityLookup(db).get('mid')).toEqual({ enabled: true })
    })

    test('fusion skill rows: same statements, values, rows and order; on the given transaction', async () => {
      const db = harness.db
      await seedUser(db, 'rfc666-owner', 'active')
      await seedSkills(db)
      const rows = createFusionSkillRows(db)
      for (const id of ['rfc666-skill', 'rfc666-reserving', 'rfc666-missing']) {
        const actual = await recorded(harness, () => rows.readySkill(id))
        const expected = await recorded(harness, () => removed.readySkill(db, id))
        expect([id, actual]).toEqual([id, expected])
      }
      for (const userId of ['rfc666-reader', 'rfc666-writer', 'rfc666-agent-only', 'rfc666-none']) {
        const actual = await recorded(harness, () => rows.grantLevel('rfc666-skill', userId))
        const expected = await recorded(harness, () => removed.grant(db, 'rfc666-skill', userId))
        expect([userId, actual]).toEqual([userId, expected])
      }
      for (const fusionId of ['rfc666-fusion', 'rfc666-other-fusion', 'rfc666-no-fusion']) {
        const actual = await recorded(harness, () => rows.fusionVersions(fusionId))
        const expected = await recorded(harness, () => removed.fusionVersions(db, fusionId))
        expect([fusionId, actual]).toEqual([fusionId, expected])
      }
      expect((await rows.fusionVersions('rfc666-fusion')).map((row) => row.versionIndex)).toEqual([
        4, 3, 2,
      ])
      const { skills, resourceGrants } = tablesOf(db)
      await expect(
        databaseSessionFor(db).transaction(async (tx) => {
          await tx
            .update(skills)
            .set({ reservationState: 'ready' })
            .where(eq(skills.id, 'rfc666-reserving'))
          await tx
            .update(resourceGrants)
            .set({ level: 'write' })
            .where(eq(resourceGrants.userId, 'rfc666-reader'))
          expect((await createFusionSkillRows(tx).readySkill('rfc666-reserving'))?.id).toBe(
            'rfc666-reserving',
          )
          expect(await createFusionSkillRows(tx).grantLevel('rfc666-skill', 'rfc666-reader')).toBe(
            'write',
          )
          throw new Error('rfc666-rollback')
        }),
      ).rejects.toThrow('rfc666-rollback')
      expect(await rows.readySkill('rfc666-reserving')).toBeUndefined()
      expect(await rows.grantLevel('rfc666-skill', 'rfc666-reader')).toBe('read')
    })
  },
  { databaseCount: 2 },
)
