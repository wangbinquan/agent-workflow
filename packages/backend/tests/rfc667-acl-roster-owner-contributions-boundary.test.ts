// RFC-667 (RFC-294 S17 batch 11) — Resource Catalog's ACL roster holds its own six tables; five types are contributed by their owners.
//
// A contributed type's owner answers the ACL identity row on the catalog's transaction (`ResourceAclContributions`, which
// bootstrap takes from `createDevelopmentConfigAclIdentities`); the package reads and the apply reader take capability template
// rows from the owner arm; the per-call ACL helpers serve the catalog's own tables only.
// Behaviour on both providers: the owners run the removed statements (inlined below as the oracle) — same SQL and values, same rows
// and order, on the handle they are given (visible inside the catalog's transaction, gone with its rollback), and the ACL read /
// write results end to end; the roster holds exactly its six tables. Source: every new dependency is required, and the catalog
// binds the owners to the transaction it holds (`WIRING`, with a control).
// That the catalog references no contributed table is rfc317-table-ownership's rule.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { and, asc, eq, inArray, ne } from 'drizzle-orm'
import type { AclResourceType } from '@agent-workflow/shared'
import { blindClauses, brokenPlaces, type PlacedLock } from '../../shared/tests/helpers/sourceLock'
import { buildActor } from './helpers/auth/actor'
import { schemaFixtureDb } from './helpers/schemaFixture'
import { describeEachProvider, type ProviderDatabaseHarness } from './helpers/eachProvider'
import { composeResourceAclContributions } from '@/bootstrap/resourceAclContributions'
import { persistenceSchema } from '@/bootstrap/persistenceSchema'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'
import { createPostgresqlCapabilityTemplatePackageMutationOwner } from '@/modules/development-automation/composition/capabilityTemplateOperations'
import { composeResourceCatalogFor } from '@/modules/resource-catalog/composition/providerResourceCatalog'
import type { composeResourcePackageProvider } from '@/modules/resource-catalog/composition/resourcePackageProvider'
import type { ContributedAclResourceType } from '@/modules/resource-catalog/application/ports/resourceAclContributions'
import { ACL_TABLES } from '@/modules/resource-catalog/infrastructure/aclRegistry'
import { createResourceAclReadPort } from '@/modules/resource-catalog/infrastructure/aclReadRepository'
import { createResourceAclMutationPort } from '@/modules/resource-catalog/infrastructure/resourceAclRepository'
import {
  createResourcePackageOwnedResourceLookup,
  createResourcePackageReadPort,
} from '@/modules/resource-catalog/infrastructure/packageResourceRows'
import { bindPostgresqlResourcePackageTransactionReader } from '@/modules/resource-catalog/infrastructure/aggregateAdapters/postgresqlResourcePackageMutationParticipants'
import { catalogResourcePredicate } from '@/modules/resource-catalog/infrastructure/workflowCatalogPredicate'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { first } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = 'packages/backend/src/'
const T0 = 1_788_200_000_000
const CATALOG_TABLE_TYPES = ['agent', 'mcp', 'plugin', 'skill', 'workflow', 'workgroup'] as const
const CONTRIBUTED_TYPES = [
  'action_template',
  'automation_policy',
  'capability_template',
  'digital_employee',
  'verification_profile',
] as const satisfies readonly ContributedAclResourceType[]
const read = (rel: string) => readFileSync(resolve(REPO_ROOT, SRC, rel), 'utf8')

// Compile-time: every new dependency is required (an optional one would compile at a construction site that forgot it
// and fail — "ACL identity persistence is required for …" — only when such a resource's ACL is read or written, or a
// template is previewed, exported or applied).
type RequiredKey<T, K extends keyof T> =
  Pick<T, K> extends Required<Pick<T, K>> ? 'required' : 'optional'
type RequiredArgument<
  Args extends readonly unknown[],
  Prefix extends readonly unknown[],
> = Prefix extends Args ? 'optional' : 'required'
type NotNullable<T> = null extends T ? 'nullable' : undefined extends T ? 'nullable' : 'required'
const REQUIRED: readonly 'required'[] = [
  'required' satisfies RequiredKey<
    Parameters<typeof composeResourceCatalogFor>[0],
    'aclContributions'
  >,
  'required' satisfies NotNullable<
    Parameters<typeof composeResourceCatalogFor>[0]['aclContributions']
  >,
  'required' satisfies RequiredArgument<
    Parameters<typeof createResourceAclReadPort>,
    [never, never]
  >,
  'required' satisfies RequiredArgument<
    Parameters<typeof createResourceAclMutationPort>,
    [never, never]
  >,
  'required' satisfies RequiredArgument<
    Parameters<typeof createResourcePackageOwnedResourceLookup>,
    [never]
  >,
  'required' satisfies RequiredArgument<
    Parameters<typeof createResourcePackageReadPort>,
    [never, never]
  >,
  'required' satisfies RequiredArgument<
    Parameters<typeof bindPostgresqlResourcePackageTransactionReader>,
    [never, never, never]
  >,
  'required' satisfies RequiredKey<
    Parameters<typeof composeResourcePackageProvider>[0],
    'capabilityTemplates'
  >,
]

describe('RFC-667 — the roster holds the catalog’s own tables', () => {
  test('the live roster is exactly the six tables Resource Catalog owns', () => {
    // A schema-only handle for the roster's table objects (no statement runs on it).
    const fixture = schemaFixtureDb()
    const tables = tablesOf(fixture)
    const symbolOf = new Map<object, string>(
      Object.entries(tables).map(([symbol, table]) => [table as object, symbol]),
    )
    const owners = new Map<string, string>(
      persistenceSchema.tables.map((table) => [table.schemaSymbol, table.owner]),
    )
    const roster = ACL_TABLES(fixture)
    expect(Object.keys(roster).sort()).toEqual([...CATALOG_TABLE_TYPES])
    for (const [type, table] of Object.entries(roster)) {
      const symbol = symbolOf.get(table)
      expect([type, symbol, owners.get(symbol ?? '')]).toEqual([type, symbol, 'resource-catalog'])
    }
    // The contributed record is exactly the five types, each under its own key.
    const contributions = composeResourceAclContributions()
    expect(Object.keys(contributions).sort()).toEqual([...CONTRIBUTED_TYPES])
    for (const [type, contribution] of Object.entries(contributions))
      expect(contribution.type).toBe(type as ContributedAclResourceType)
    // Each contributed type's table belongs to the contributing owner. `code-capability` is a persisted owner label, not a
    // module path: `tableOwnerContext` maps it to development-automation.
    expect(owners.get('capabilityTemplates')).toBe('code-capability')
    for (const table of [
      'actionTemplates',
      'automationPolicies',
      'digitalEmployees',
      'verificationProfiles',
    ])
      expect([table, owners.get(table)]).toEqual([table, 'development-automation'])
  })
})

const WIRING = {
  // bootstrap hands the owners to every production root
  // The daemon's resource catalog bundle (the only production `composeResourceCatalogFor`).
  resourceCatalogComposeResourceCatalogFor: {
    at: 'bootstrap/daemonModules/resourceCatalog.ts',
    within: ['composeResourceCatalogFor({', '\n  })'],
    compact: true,
    says: ['aclContributions:composeResourceAclContributions(),'],
  },
  // The contributions: the owner's record as it is (one identity per type, `configAclIdentity`).
  postgresqlCapabilityTemplatePackageMutationOwner: {
    at: 'modules/development-automation/infrastructure/capability-templates/postgresqlCapabilityTemplatePackageMutationOwner.ts',
    compact: true,
    says: ['returnObject.freeze({...createCapabilityTemplatePackageRows(),'],
  },
  resourcePackageProvider: {
    at: 'modules/resource-catalog/composition/resourcePackageProvider.ts',
    compact: true,
    says: [
      'resources:createResourcePackageOwnedResourceLookup(input.db,input.capabilityTemplates),',
      'reads:createResourcePackageReadPort(input.db,input.accounts,input.capabilityTemplates),',
    ],
  },
  providerResourceCatalog: {
    at: 'modules/resource-catalog/composition/providerResourceCatalog.ts',
    compact: true,
    says: [
      'reads:createResourceAclReadPort(input.db,input.accounts,input.aclContributions),mutations:createResourceAclMutationPort(input.db,input.accounts,input.aclContributions,input.lifecycle,),',
    ],
  },
  // The per-call helpers and the foreign path serve no contributed type.
  resourceAcl: {
    at: 'modules/resource-catalog/composition/resourceAcl.ts',
    compact: true,
    says: [
      'mutation:createResourceAclMutationPort(db,accounts,null),read:createResourceAclReadPort(db,accounts,null),',
      'mutation:createResourceAclMutationPort(input.db,input.accounts,null,{},input.identity),read:createResourceAclReadPort(input.db,input.accounts,null,input.identity),',
    ],
  },
  // the consumers bind the owners to the handle they hold
  // The snapshot: the owner's row on the snapshot's own transaction, before the grants and users.
  aclReadRepository: {
    at: 'modules/resource-catalog/infrastructure/aclReadRepository.ts',
    compact: true,
    says: [
      'returnrunResourceCatalogTransaction(db,async(transaction)=>{constidentity=contribution!==undefined?awaitcontribution.readSnapshotRow(transaction,resourceId)',
    ],
  },
  resourceAclRepository: {
    at: 'modules/resource-catalog/infrastructure/resourceAclRepository.ts',
    compact: true,
    says: [
      ':awaitcontribution.loadForMutation(transaction,resourceId)',
      '?awaitcatalogIdentityForMutation(transaction,contributions,request.type,request.resourceId,)',
    ],
  },
  packageResourceRows: {
    at: 'modules/resource-catalog/infrastructure/packageResourceRows.ts',
    compact: true,
    says: [
      'returnawaitcapabilityTemplates.findOwnedIdsByName(db,input.ownerUserId,input.name)',
      "if(type==='capability_template')returnawaitcapabilityTemplates.listByIds(db,ids,orderById)",
      'returnawaitcapabilityTemplates.listByNames(db,names,orderById)',
    ],
  },
  postgresqlResourcePackageMutationParticipants: {
    at: 'modules/resource-catalog/infrastructure/aggregateAdapters/postgresqlResourcePackageMutationParticipants.ts',
    compact: true,
    says: [
      'constrow=awaitcapabilityTemplates.getById(transaction,id)',
      'id=awaitcapabilityTemplates.findBuiltinId(transaction,name)',
      'constreader=bindPostgresqlResourcePackageTransactionReader(transaction,context.actor,input.accounts,input.capabilityTemplates,)',
    ],
  },
  // The contributed types go to the owned ACL path, never the foreign one.
  aclDispatch: {
    at: 'bootstrap/daemonModules/resourceCatalog.ts',
    within: ['read: (actor, row) => {', 'notFoundCode: request.notFoundCode'],
    says: [
      'return ownedAcl.getResourceAcl(actor, type, row)',
      'return ownedAcl.updateResourceAcl(actor, type, row, body, options)',
    ],
    never: [...CONTRIBUTED_TYPES.map((type) => `'${type}'`), [/foreign/i, 'foreignAcl.read']],
  },
  // The owner's CAS runs in the catalog's ACL write, and the catalog turns a PostgreSQL unique violation into
  // `resource-name-conflict` by constraint name — the contributed tables' names must stay listed.
  aclRegistry: {
    at: 'modules/resource-catalog/infrastructure/aclRegistry.ts',
    says: [
      "'capability_templates_owner_name_unique'",
      "'action_templates_owner_name_unique'",
      "'verification_profiles_owner_name_unique'",
      "'digital_employees_owner_name_unique'",
      "'automation_policies_owner_name_unique'",
    ],
  },
  // The owner's record as it is (one identity per type).
  aclContributions: {
    at: 'bootstrap/resourceAclContributions.ts',
    within: ['export function composeResourceAclContributions', '\n}'],
    compact: true,
    says: [
      /^exportfunctioncomposeResourceAclContributions\(\):ResourceAclContributions\{returncreateDevelopmentConfigAclIdentities\(\)$/,
    ],
  },
  // The package runtime's two roots carry the owner arm, which carries the rows.
  daemonPackages: {
    at: 'bootstrap/daemonHttpComposition.ts',
    within: ['composeResourcePackageRuntime({', '\n  })'],
    says: ['capabilityTemplates: createPostgresqlCapabilityTemplatePackageMutationOwner({'],
  },
  commandPackages: {
    at: 'bootstrap/commandBootstraps.ts',
    within: ['composeResourcePackageRuntime({', '\n  })'],
    says: ['capabilityTemplates: createPostgresqlCapabilityTemplatePackageMutationOwner({'],
  },
} satisfies Record<string, PlacedLock>

describe('RFC-667 — wiring', () => {
  test('the consumers bind the owners to the handle they hold', () => {
    expect(brokenPlaces(read, WIRING)).toEqual([])
  })

  test('negative control: every clause of the table reports a text that breaks it', () => {
    expect(blindClauses(WIRING)).toEqual([])
  })

  test('every new dependency is required', () => {
    expect(REQUIRED).toHaveLength(8)
  })
})

/** The removed statements, verbatim from HEAD `1b90d456` (the oracle): the generic catalog statements over the roster. */
const ORACLE_TABLES = (db: object) => {
  const {
    capabilityTemplates,
    actionTemplates,
    verificationProfiles,
    digitalEmployees,
    automationPolicies,
  } = tablesOf(db)
  return {
    capability_template: capabilityTemplates,
    action_template: actionTemplates,
    verification_profile: verificationProfiles,
    digital_employee: digitalEmployees,
    automation_policy: automationPolicies,
  } as const
}
const removed = {
  async snapshotRow(
    transaction: PersistenceTx,
    type: ContributedAclResourceType,
    resourceId: string,
  ) {
    const table = ORACLE_TABLES(transaction)[type]
    return (
      await transaction
        .select({
          id: table.id,
          ownerUserId: table.ownerUserId,
          visibility: table.visibility,
          aclRevision: table.aclRevision,
        })
        .from(table)
        .where(catalogResourcePredicate(type, table.id, eq(table.id, resourceId)))
        .limit(1)
    )[0]
  },
  async mutationRow(
    transaction: PersistenceTx,
    type: ContributedAclResourceType,
    resourceId: string,
  ) {
    const table = ORACLE_TABLES(transaction)[type]
    return (
      await transaction
        .select({
          id: table.id,
          name: table.name,
          ownerUserId: table.ownerUserId,
          visibility: table.visibility,
          aclRevision: table.aclRevision,
        })
        .from(table)
        .where(catalogResourcePredicate(type, table.id, eq(table.id, resourceId)))
        .limit(1)
    )[0]
  },
  async collision(
    transaction: PersistenceTx,
    type: ContributedAclResourceType,
    resourceId: string,
    name: string,
    nextOwnerUserId: string,
  ) {
    const table = ORACLE_TABLES(transaction)[type]
    const rows = await transaction
      .select({ id: table.id })
      .from(table)
      .where(
        catalogResourcePredicate(
          type,
          table.id,
          and(
            eq(table.ownerUserId, nextOwnerUserId),
            eq(table.name, name),
            ne(table.id, resourceId),
          ),
        ),
      )
      .limit(1)
    return rows[0] !== undefined
  },
  async update(
    transaction: PersistenceTx,
    type: ContributedAclResourceType,
    resourceId: string,
    currentRevision: number,
    input: AclUpdate,
  ) {
    const table = ORACLE_TABLES(transaction)[type]
    const updated = await transaction
      .update(table)
      .set(input)
      .where(and(eq(table.id, resourceId), eq(table.aclRevision, currentRevision)))
      .returning({ id: table.id })
    return updated.length === 1
  },
  async ownedIds(db: PersistenceDb, ownerUserId: string, name: string) {
    const table = ORACLE_TABLES(db).capability_template
    const rows = await db
      .select({ id: table.id })
      .from(table)
      .where(
        catalogResourcePredicate(
          'capability_template',
          table.id,
          and(eq(table.ownerUserId, ownerUserId), eq(table.name, name)),
        ),
      )
    return rows.map((row) => row.id)
  },
  async rowsByIds(db: PersistenceTx, ids: readonly string[], orderById: boolean) {
    const table = ORACLE_TABLES(db).capability_template
    const query = db
      .select()
      .from(table)
      .where(catalogResourcePredicate('capability_template', table.id, inArray(table.id, [...ids])))
    return orderById ? await query.orderBy(asc(table.id)) : await query
  },
  async rowsByNames(db: PersistenceTx, names: readonly string[], orderById: boolean) {
    const table = ORACLE_TABLES(db).capability_template
    const query = db
      .select()
      .from(table)
      .where(
        catalogResourcePredicate('capability_template', table.id, inArray(table.name, [...names])),
      )
    return orderById ? await query.orderBy(asc(table.id)) : await query
  },
  async rowById(transaction: PersistenceTx, id: string) {
    const { capabilityTemplates } = tablesOf(transaction)
    return await first(
      transaction.select().from(capabilityTemplates).where(eq(capabilityTemplates.id, id)),
    )
  },
  async builtinId(transaction: PersistenceTx, name: string) {
    const { capabilityTemplates } = tablesOf(transaction)
    return (
      await first(
        transaction
          .select({ id: capabilityTemplates.id })
          .from(capabilityTemplates)
          .where(and(eq(capabilityTemplates.name, name), eq(capabilityTemplates.builtin, true))),
      )
    )?.id
  },
}

interface AclUpdate {
  readonly ownerUserId: string | null
  readonly visibility: 'private' | 'public'
  readonly aclRevision: number
  readonly updatedAt: number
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

const TABLE_NAMES: Readonly<Record<ContributedAclResourceType, string>> = {
  capability_template: 'capability_templates',
  action_template: 'action_templates',
  verification_profile: 'verification_profiles',
  digital_employee: 'digital_employees',
  automation_policy: 'automation_policies',
}
const touching = (statements: readonly { readonly sql: string }[], table: string) =>
  statements.filter((statement) => new RegExp(`\\b${table}\\b`).test(statement.sql))

const USERS = ['rfc667-a', 'rfc667-b', 'rfc667-c', 'rfc667-admin'] as const

async function seedUsers(db: PersistenceDb) {
  const { users } = tablesOf(db)
  for (const id of USERS)
    await insertOne(db, users, {
      id,
      username: id,
      displayName: id,
      role: id === 'rfc667-admin' ? 'admin' : 'user',
      status: 'active',
      forcePasswordChange: false,
      createdAt: T0,
      updatedAt: T0,
    })
}

/** Per type: `<type>-a` (owner a, "shared"), `<type>-b` (owner b, "shared"), `<type>-c` (owner a, "other", public). */
async function seedContributed(db: PersistenceDb) {
  const tables = ORACLE_TABLES(db)
  for (const type of CONTRIBUTED_TYPES) {
    for (const [suffix, ownerUserId, name, visibility, aclRevision] of [
      ['a', 'rfc667-a', 'shared', 'private', 2],
      ['b', 'rfc667-b', 'shared', 'private', 0],
      ['c', 'rfc667-a', 'other', 'public', 5],
    ] as const) {
      const base = {
        id: `${type}-${suffix}`,
        name,
        ownerUserId,
        visibility,
        aclRevision,
        createdAt: T0,
        updatedAt: T0,
      }
      if (type === 'capability_template')
        await insertOne(db, tables.capability_template, {
          ...base,
          capability: 'review',
          builtin: false,
        })
      else if (type === 'action_template')
        await insertOne(db, tables.action_template, {
          ...base,
          draftJson: '{}',
          capabilityId: 'review',
        })
      else await insertOne(db, tables[type], { ...base, draftJson: '{}' })
    }
  }
  // A built-in template and a grant on one of each type.
  await insertOne(db, tables.capability_template, {
    id: 'capability_template-builtin',
    name: 'framework',
    capability: 'review',
    ownerUserId: null,
    visibility: 'public',
    aclRevision: 0,
    builtin: true,
    createdAt: T0,
    updatedAt: T0,
  })
  const { resourceGrants } = tablesOf(db)
  for (const type of CONTRIBUTED_TYPES)
    await insertOne(db, resourceGrants, {
      resourceType: type,
      resourceId: `${type}-a`,
      userId: 'rfc667-c',
      addedBy: 'rfc667-a',
      addedAt: T0,
      level: 'read',
    })
}

const admin = buildActor({
  user: {
    id: 'rfc667-admin',
    username: 'rfc667-admin',
    displayName: 'rfc667-admin',
    role: 'admin',
    status: 'active',
  },
  source: 'session',
})

async function rowOf(db: PersistenceDb, type: ContributedAclResourceType, id: string) {
  const table = ORACLE_TABLES(db)[type]
  return await first(
    db
      .select({
        ownerUserId: table.ownerUserId,
        visibility: table.visibility,
        aclRevision: table.aclRevision,
        updatedAt: table.updatedAt,
      })
      .from(table)
      .where(eq(table.id, id)),
  )
}

async function grantsOf(db: PersistenceDb, type: AclResourceType, id: string) {
  const { resourceGrants } = tablesOf(db)
  return await db
    .select({ userId: resourceGrants.userId, level: resourceGrants.level })
    .from(resourceGrants)
    .where(and(eq(resourceGrants.resourceType, type), eq(resourceGrants.resourceId, id)))
    .orderBy(asc(resourceGrants.userId))
}

describeEachProvider(
  'RFC-667 — the owners run the removed statements',
  (harness) => {
    test('ACL identity rows: same statements, values and rows as the generic catalog statements', async () => {
      const db = harness.db
      const oracle = harness.database(1)
      for (const handle of [db, oracle.db]) {
        await seedUsers(handle)
        await seedContributed(handle)
      }
      const contributions = composeResourceAclContributions()
      for (const type of CONTRIBUTED_TYPES) {
        const table = TABLE_NAMES[type]
        const contribution = contributions[type]
        // Snapshot rows (present and missing).
        const actual = await recorded(harness, () =>
          databaseSessionFor(db).transaction(async (tx) => [
            await contribution.readSnapshotRow(tx, `${type}-a`),
            await contribution.readSnapshotRow(tx, `${type}-missing`),
          ]),
        )
        const expected = await recorded(oracle, () =>
          databaseSessionFor(oracle.db).transaction(async (tx) => [
            await removed.snapshotRow(tx, type, `${type}-a`),
            await removed.snapshotRow(tx, type, `${type}-missing`),
          ]),
        )
        expect([type, touching(actual.statements, table)]).toEqual([
          type,
          touching(expected.statements, table),
        ])
        expect(touching(actual.statements, table)).toHaveLength(2)
        expect([type, actual.value]).toEqual([type, expected.value])
        expect(actual.value[0]).toEqual({
          id: `${type}-a`,
          ownerUserId: 'rfc667-a',
          visibility: 'private',
          aclRevision: 2,
        })
        expect(actual.value[1]).toBeUndefined()

        // The write's identity row, the owner × name probe (a hit, a miss) and the CAS (current, then stale).
        const update = {
          ownerUserId: 'rfc667-c',
          visibility: 'public',
          aclRevision: 3,
          updatedAt: T0 + 9,
        } as const
        const write = await recorded(harness, () =>
          databaseSessionFor(db).transaction(async (tx) => {
            const mutation = await contribution.loadForMutation(tx, `${type}-a`)
            if (mutation === undefined) throw new Error('rfc667-missing-row')
            return {
              current: mutation.current,
              unique: mutation.ownerNameIsUnique,
              hit: await mutation.hasOwnerNameCollision('rfc667-b'),
              miss: await mutation.hasOwnerNameCollision('rfc667-c'),
              written: await mutation.update(update),
              stale: await mutation.update({ ...update, aclRevision: 4 }),
              gone: await contribution.loadForMutation(tx, `${type}-missing`),
            }
          }),
        )
        const oracleWrite = await recorded(oracle, () =>
          databaseSessionFor(oracle.db).transaction(async (tx) => {
            const current = await removed.mutationRow(tx, type, `${type}-a`)
            if (current === undefined) throw new Error('rfc667-missing-row')
            return {
              current,
              unique: true,
              hit: await removed.collision(tx, type, `${type}-a`, current.name, 'rfc667-b'),
              miss: await removed.collision(tx, type, `${type}-a`, current.name, 'rfc667-c'),
              written: await removed.update(tx, type, `${type}-a`, current.aclRevision, update),
              stale: await removed.update(tx, type, `${type}-a`, current.aclRevision, {
                ...update,
                aclRevision: 4,
              }),
              gone: await removed.mutationRow(tx, type, `${type}-missing`),
            }
          }),
        )
        expect([type, touching(write.statements, table)]).toEqual([
          type,
          touching(oracleWrite.statements, table),
        ])
        expect(touching(write.statements, table)).toHaveLength(6)
        expect([type, write.value as object]).toEqual([type, oracleWrite.value as object])
        expect(write.value as object).toMatchObject({
          unique: true,
          hit: true,
          miss: false,
          written: true,
          stale: false,
        })
        expect(await rowOf(db, type, `${type}-a`)).toEqual(
          await rowOf(oracle.db, type, `${type}-a`),
        )
        expect(await rowOf(db, type, `${type}-a`)).toEqual({
          ownerUserId: 'rfc667-c',
          visibility: 'public',
          aclRevision: 3,
          updatedAt: T0 + 9,
        })

        // On the handle given: an uncommitted change is visible to both reads and goes with the rollback.
        await expect(
          databaseSessionFor(db).transaction(async (tx) => {
            const mutation = await contribution.loadForMutation(tx, `${type}-b`)
            expect(
              await mutation?.update({ ...update, ownerUserId: 'rfc667-a', aclRevision: 1 }),
            ).toBe(true)
            expect(await contribution.readSnapshotRow(tx, `${type}-b`)).toMatchObject({
              ownerUserId: 'rfc667-a',
              aclRevision: 1,
            })
            throw new Error('rfc667-rollback')
          }),
        ).rejects.toThrow('rfc667-rollback')
        expect(await rowOf(db, type, `${type}-b`)).toMatchObject({
          ownerUserId: 'rfc667-b',
          aclRevision: 0,
        })
      }
    })

    test('ACL read and write end to end through the catalog bootstrap builds', async () => {
      const db = harness.db
      await seedUsers(db)
      await seedContributed(db)
      const catalog = composeResourceCatalogFor({
        db,
        accounts: createAccountDirectoryReads,
        aclContributions: composeResourceAclContributions(),
      })
      for (const type of CONTRIBUTED_TYPES) {
        const table = TABLE_NAMES[type]
        const row = { id: `${type}-a`, ownerUserId: 'rfc667-a', visibility: 'private' as const }
        // The snapshot: identity row, then grants, then users — in one transaction, in that order.
        const snapshot = await recorded(harness, () => catalog.acl.getResourceAcl(admin, type, row))
        const sqls = snapshot.statements.map((statement) => statement.sql)
        const identityAt = sqls.findIndex((sql) => new RegExp(`\\b${table}\\b`).test(sql))
        const grantsAt = sqls.findIndex((sql) => /\bresource_grants\b/.test(sql))
        const usersAt = sqls.findIndex((sql) => /\busers\b/.test(sql))
        expect([type, identityAt >= 0, identityAt < grantsAt, grantsAt < usersAt]).toEqual([
          type,
          true,
          true,
          true,
        ])
        expect(snapshot.value).toMatchObject({
          resourceType: type,
          resourceId: `${type}-a`,
          ownerUserId: 'rfc667-a',
          visibility: 'private',
          aclRevision: 2,
          grants: [{ user: { id: 'rfc667-c' }, level: 'read' }],
          canManage: true,
        })
        expect(snapshot.value.owner?.id).toBe('rfc667-a')
        // A missing row is a 404, as before.
        await expect(
          catalog.acl.getResourceAcl(admin, type, { ...row, id: `${type}-missing` }),
        ).rejects.toMatchObject({ code: 'not-found' })

        // An owner transfer into an occupied name bucket: the owner's probe answers, a typed 409, nothing written.
        await expect(
          catalog.acl.updateResourceAcl(admin, type, row, {
            ownerUserId: 'rfc667-b',
            expectedResourceId: row.id,
            expectedAclRevision: 2,
          }),
        ).rejects.toMatchObject({ code: 'resource-name-conflict', category: 'conflict' })
        expect(await rowOf(db, type, row.id)).toMatchObject({
          ownerUserId: 'rfc667-a',
          aclRevision: 2,
        })
        // A stale revision: 409 before any write.
        await expect(
          catalog.acl.updateResourceAcl(admin, type, row, {
            visibility: 'public',
            expectedResourceId: row.id,
            expectedAclRevision: 1,
          }),
        ).rejects.toMatchObject({ code: 'acl-revision-conflict' })
        // A real write: the owner's CAS, the catalog's grants, one transaction.
        const written = await catalog.acl.updateResourceAcl(
          admin,
          type,
          row,
          {
            ownerUserId: 'rfc667-c',
            visibility: 'public',
            grants: [{ userId: 'rfc667-b', level: 'write' }],
            expectedResourceId: row.id,
            expectedAclRevision: 2,
          },
          { updatedAt: T0 + 50 },
        )
        expect(written).toMatchObject({
          ownerUserId: 'rfc667-c',
          visibility: 'public',
          aclRevision: 3,
        })
        expect(await rowOf(db, type, row.id)).toEqual({
          ownerUserId: 'rfc667-c',
          visibility: 'public',
          aclRevision: 3,
          updatedAt: T0 + 50,
        })
        // The previous owner keeps read; the new owner holds no grant.
        expect(await grantsOf(db, type, row.id)).toEqual([
          { userId: 'rfc667-a', level: 'read' },
          { userId: 'rfc667-b', level: 'write' },
        ])
      }
    })

    test('the owner’s CAS write rolls back with the catalog’s write transaction', async () => {
      const db = harness.db
      await seedUsers(db)
      await seedContributed(db)
      for (const type of CONTRIBUTED_TYPES) {
        const mutations = createResourceAclMutationPort(
          db,
          createAccountDirectoryReads,
          composeResourceAclContributions(),
          {
            afterWriteInTransaction() {
              throw new Error('rfc667-after-write')
            },
          },
        )
        await expect(
          mutations.mutate(
            {
              type,
              resourceId: `${type}-c`,
              actorUserId: 'rfc667-admin',
              referencedUserIds: [],
              candidateOwnerUserId: undefined,
            },
            (snapshot) => ({
              update: {
                ownerUserId: snapshot.current.ownerUserId,
                visibility: 'private',
                aclRevision: snapshot.current.aclRevision + 1,
                updatedAt: T0 + 70,
              },
              grants: new Map(),
              addedBy: 'rfc667-admin',
              addedAt: T0 + 70,
              result: {
                id: `${type}-c`,
                ownerUserId: snapshot.current.ownerUserId,
                visibility: 'private',
                aclRevision: snapshot.current.aclRevision + 1,
                grantedUserIds: new Set(),
              },
            }),
          ),
        ).rejects.toThrow('rfc667-after-write')
        expect(await rowOf(db, type, `${type}-c`)).toEqual({
          ownerUserId: 'rfc667-a',
          visibility: 'public',
          aclRevision: 5,
          updatedAt: T0,
        })
      }
      // Without contributions (the per-call helpers' and the foreign path's ports) a contributed type is refused, as a
      // foreign type was before: no owner is guessed.
      await expect(
        createResourceAclReadPort(db, createAccountDirectoryReads, null).readSnapshot(
          'action_template',
          'action_template-a',
          { id: 'action_template-a', ownerUserId: 'rfc667-a', visibility: 'private' },
        ),
      ).rejects.toThrow('ACL identity persistence is required for action_template')
    })

    test('capability template package rows: same statements, values, rows and documents', async () => {
      const db = harness.db
      const oracle = harness.database(1)
      for (const handle of [db, oracle.db]) {
        await seedUsers(handle)
        await seedContributed(handle)
      }
      const owner = createPostgresqlCapabilityTemplatePackageMutationOwner({ db })
      const table = 'capability_templates'
      const ids = ['capability_template-c', 'capability_template-a', 'capability_template-missing']
      const actual = await recorded(harness, async () => ({
        owned: await owner.findOwnedIdsByName(db, 'rfc667-a', 'shared'),
        none: await owner.findOwnedIdsByName(db, 'rfc667-c', 'shared'),
        ...(await databaseSessionFor(db).transaction(async (tx) => ({
          byIds: await owner.listByIds(tx, ids, false),
          byIdsOrdered: await owner.listByIds(tx, ids, true),
          byNames: await owner.listByNames(tx, ['shared', 'framework'], false),
          byNamesOrdered: await owner.listByNames(tx, ['shared', 'framework'], true),
          one: await owner.getById(tx, 'capability_template-a'),
          missing: await owner.getById(tx, 'capability_template-missing'),
          builtin: await owner.findBuiltinId(tx, 'framework'),
          notBuiltin: await owner.findBuiltinId(tx, 'shared'),
        }))),
      }))
      const expected = await recorded(oracle, async () => ({
        owned: await removed.ownedIds(oracle.db, 'rfc667-a', 'shared'),
        none: await removed.ownedIds(oracle.db, 'rfc667-c', 'shared'),
        ...(await databaseSessionFor(oracle.db).transaction(async (tx) => ({
          byIds: await removed.rowsByIds(tx, ids, false),
          byIdsOrdered: await removed.rowsByIds(tx, ids, true),
          byNames: await removed.rowsByNames(tx, ['shared', 'framework'], false),
          byNamesOrdered: await removed.rowsByNames(tx, ['shared', 'framework'], true),
          one: await removed.rowById(tx, 'capability_template-a'),
          missing: await removed.rowById(tx, 'capability_template-missing'),
          builtin: await removed.builtinId(tx, 'framework'),
          notBuiltin: await removed.builtinId(tx, 'shared'),
        }))),
      }))
      expect(touching(actual.statements, table)).toEqual(touching(expected.statements, table))
      expect(touching(actual.statements, table)).toHaveLength(10)
      expect(actual.value).toEqual(expected.value)
      // The export document is the row's JSON: byte for byte.
      expect(JSON.stringify(actual.value.byIdsOrdered)).toBe(
        JSON.stringify(expected.value.byIdsOrdered),
      )
      expect(actual.value.byIdsOrdered.map((row) => row.id)).toEqual([
        'capability_template-a',
        'capability_template-c',
      ])
      expect(actual.value).toMatchObject({
        owned: ['capability_template-a'],
        none: [],
        builtin: 'capability_template-builtin',
        notBuiltin: undefined,
        missing: undefined,
      })

      // Through the package read port and the lookup (the composition's own wiring).
      const reads = createResourcePackageReadPort(db, createAccountDirectoryReads, owner)
      const snapshots = await reads.listByIds('capability_template', ids, { orderById: true })
      expect(snapshots.map((snapshot) => snapshot.document)).toEqual(
        expected.value.byIdsOrdered.map((row) => JSON.stringify(row)),
      )
      expect(snapshots.map((snapshot) => [snapshot.id, snapshot.builtin])).toEqual([
        ['capability_template-a', false],
        ['capability_template-c', false],
      ])
      expect(
        (await reads.getById('capability_template', 'capability_template-builtin'))?.builtin,
      ).toBe(true)
      expect(
        (await reads.listByNames('capability_template', ['framework'])).map(
          (snapshot) => snapshot.id,
        ),
      ).toEqual(['capability_template-builtin'])
      expect(
        await createResourcePackageOwnedResourceLookup(db, owner).findOwnedIdsByName({
          kind: 'capability_template',
          ownerUserId: 'rfc667-a',
          name: 'shared',
        }),
      ).toEqual(['capability_template-a'])

      // The apply reader: the template's fence and the built-in lookup, on the apply transaction.
      await databaseSessionFor(db).transaction(async (tx) => {
        const reader = bindPostgresqlResourcePackageTransactionReader(
          tx,
          admin,
          createAccountDirectoryReads,
          owner,
        )
        expect(await reader.getById('capability_template', 'capability_template-a')).toEqual({
          id: 'capability_template-a',
          name: 'shared',
          ownerUserId: 'rfc667-a',
          visibility: 'private',
          builtin: false,
          type: 'capability_template',
          fence: {
            kind: 'capability-template-revision',
            expectedUpdatedAt: T0,
            expectedAclRevision: 2,
          },
        })
        expect(
          await reader.getById('capability_template', 'capability_template-missing'),
        ).toBeNull()
        expect((await reader.findBuiltin('capability_template', 'framework'))?.id).toBe(
          'capability_template-builtin',
        )
        expect(await reader.findBuiltin('capability_template', 'shared')).toBeNull()
      })

      // On the handle given: an uncommitted change is visible to the reads and goes with the rollback.
      const { capabilityTemplates } = tablesOf(db)
      await expect(
        databaseSessionFor(db).transaction(async (tx) => {
          await tx
            .update(capabilityTemplates)
            .set({ name: 'renamed', builtin: true })
            .where(eq(capabilityTemplates.id, 'capability_template-c'))
          expect((await owner.listByNames(tx, ['renamed'], false)).map((row) => row.id)).toEqual([
            'capability_template-c',
          ])
          expect(await owner.findBuiltinId(tx, 'renamed')).toBe('capability_template-c')
          // Implementation gate: the by-id reads too (a root-handle read would miss the uncommitted rename on PostgreSQL).
          expect((await owner.getById(tx, 'capability_template-c'))?.name).toBe('renamed')
          expect(
            (await owner.listByIds(tx, ['capability_template-c'], false)).map((row) => row.name),
          ).toEqual(['renamed'])
          throw new Error('rfc667-rollback')
        }),
      ).rejects.toThrow('rfc667-rollback')
      expect(await owner.findBuiltinId(db as PersistenceTx, 'renamed')).toBeUndefined()
    })
  },
  { databaseCount: 2 },
)
