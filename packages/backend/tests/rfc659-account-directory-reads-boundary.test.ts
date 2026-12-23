// RFC-659 (RFC-294 S17 batch 6) — locks twelve identity-access table crossings closed.
//
// collaboration (review-node reviewers), integration (scheduled tasks), memory (the move's actor re-read) and
// resource-catalog (ACL snapshot and write, agent import, package reads and apply, workgroup writes, MCP runtime tests)
// read identity-access's `users` / `userPermissionGrants` directly. RFC-659 moves the seventeen statements to
// identity-access (`createAccountDirectoryReads`); each consumer declares its own port and bootstrap binds the factory
// (the provider core offers it to the daemon bundles, the package command binds it itself). This guard:
//   · keeps the twelve (table, file) keys out of the crossing set and the module ledger, and the consumers free of both
//     tables (since RFC-661 the rfc317 gate's INITIAL_DEBT no longer holds their hashes either);
//   · locks the wiring: every new dependency is required, bootstrap hands the factory, each consumer binds it to the
//     handle it held before (the catalog / ACL / apply / move transactions, the root handle elsewhere);
//   · proves on both providers that the owner reads do what the removed statements did (inlined below as the oracle):
//     same rows, same SQL, same statement count, the system user included, disabled / invited / missing users and other
//     users' grants excluded where the statement excluded them, reads inside the caller's transaction; and that the one
//     join that became two statements (the reviewer configuration) gives the same reviewers.
import { createForeignResourceGrantRows } from '@/modules/resource-catalog/composition/foreignResourceGrantRows'
import { createMemoriesRealtimeTopic } from '@/modules/memory/composition'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { and, eq, inArray } from 'drizzle-orm'
import { OwnerIdentitySchema, SYSTEM_USER_ID, type UserPublic } from '@agent-workflow/shared'
import moduleDebt from './fixtures/rfc395-module-table-ownership-debt.json'
import { packageSrcUnits, sourceUnit, tableOwnershipCrossings } from './architecture/census'
import { referencedPersistenceTables } from './architecture/tableOwnership'
import { persistenceSchema } from '@/bootstrap/persistenceSchema'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'
import { composeResourceCatalogFor } from '@/modules/resource-catalog/composition/providerResourceCatalog'
import { createResourcePackageReadPort } from '@/modules/resource-catalog/infrastructure/packageResourceRows'
import type {
  composeForeignResourceAclFor,
  ResourceAclOperationCompositionDependencies,
} from '@/modules/resource-catalog/composition/resourceAcl'
import type { ClassicCatalogCompositionDependencies } from '@/modules/resource-catalog/composition/classicCatalogs'
import type { SkillCatalogCompositionDependencies } from '@/modules/resource-catalog/composition/skillOperations'
import type { WorkgroupCatalogCompositionDependencies } from '@/modules/resource-catalog/composition/workgroupOperations'
import type { WorkgroupMutationParticipantDependencies } from '@/modules/resource-catalog/infrastructure/workgroupMutationParticipant'
import type { WorkgroupRepositoryDependencies } from '@/modules/resource-catalog/infrastructure/workgroupRepository'
import type { IntentApplyResourcePortFactoryDependencies } from '@/modules/resource-catalog/infrastructure/aggregateAdapters/intentApplyResourcePorts'
import type { PostgresqlResourcePackageMutationSessionFactoryInput } from '@/modules/resource-catalog/infrastructure/aggregateAdapters/postgresqlResourcePackageMutationParticipants'
import type { PostgresqlResourcePackageProviderDependencies } from '@/modules/resource-catalog/composition/postgresqlResourcePackageCatalog'
import type { composeResourcePackageProvider } from '@/modules/resource-catalog/composition/resourcePackageProvider'
import type { ScheduledTaskRuntimeInput } from '@/modules/integration/composition/scheduledTasks'
import type { DaemonProviderCore } from '@/bootstrap/daemonModules/providerCore'
import { getReviewNodeReviewerConfig } from '@/modules/collaboration/application/reviewNodeReviewers'
import { DrizzleReviewNodeReviewerStore } from '@/modules/collaboration/infrastructure/reviewNodeReviewerStore'
import { createScheduledTaskPersistence } from '@/modules/integration/infrastructure/scheduledTaskPersistence'
import { type MemoryCatalogBinding } from '@/modules/memory/composition'
import { composeMemoryCatalogOperations } from '@/modules/memory/infrastructure/memoryCatalogOperations'
import { createIdentityAccessRuntime } from '@/modules/identity-access/composition'
import type { CommandContext } from '@/modules/identity-access/public/participants'
import { admittedCommandContext } from './helpers/identityAccessAuthority'
import {
  TEST_REPOSITORY_SCOPE_AUTHORIZATION,
  TEST_RESOURCE_SCOPE_AUTHORIZATION,
} from './helpers/resourceScopeAuthority'
import { buildActor } from './helpers/auth/actor'
import { createMcpRepository } from '@/modules/resource-catalog/infrastructure/mcpRepository'
import { createMcpTransactionLifecycle } from '@/modules/resource-catalog/infrastructure/mcpTransactionLifecycle'
import { transitionMcpAclRuntimeTests } from '@/modules/resource-catalog/infrastructure/mcpRuntimeTestTransitions'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { taskFixture, workflowFixture } from './helpers/model'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import { composeResourceAclContributions } from '@/bootstrap/resourceAclContributions'
import { createPostgresqlCapabilityTemplatePackageMutationOwner } from '@/modules/development-automation/composition/capabilityTemplateOperations'
const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = 'packages/backend/src/'
const MODULES = `${SRC}modules/`
const RC = 'resource-catalog/infrastructure/'

const BATCH = [
  ['users', 'collaboration/infrastructure/reviewNodeReviewerStore.ts'],
  ['users', 'integration/infrastructure/scheduledTaskPersistence.ts'],
  ['users', 'memory/infrastructure/memoryCatalogOperations.ts'],
  ['userPermissionGrants', 'memory/infrastructure/memoryCatalogOperations.ts'],
  ['users', `${RC}aclReadRepository.ts`],
  ['users', `${RC}agentImportQueries.ts`],
  ['users', `${RC}aggregateAdapters/postgresqlResourcePackageMutationParticipants.ts`],
  ['users', `${RC}mcpRuntimeTestTransitions.ts`],
  ['userPermissionGrants', `${RC}mcpRuntimeTestTransitions.ts`],
  ['users', `${RC}packageResourceRows.ts`],
  ['users', `${RC}resourceAclRepository.ts`],
  ['users', `${RC}workgroupMutationParticipant.ts`],
] as const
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

// Compile-time: every new dependency is required (an optional one would let a construction site compile without it and
// fail only at run time, when the first statement reaches for the account reads).
type RequiredKey<T, K extends keyof T> =
  Pick<T, K> extends Required<Pick<T, K>> ? 'required' : 'optional'
type RequiredArgument<
  Args extends readonly unknown[],
  Prefix extends readonly unknown[],
> = Prefix extends Args ? 'optional' : 'required'
type CatalogInput = Parameters<typeof composeResourceCatalogFor>[0]
type ForeignAclInput = Parameters<typeof composeForeignResourceAclFor>[0]
type PackageProviderInput = Parameters<typeof composeResourcePackageProvider>[0]
type McpTransitionInput = Parameters<typeof transitionMcpAclRuntimeTests>[1]

describe('RFC-659 — the twelve crossings stay closed', () => {
  test('corpus floor: the scan really reads the backend sources', () => {
    expect(units.length).toBeGreaterThanOrEqual(701)
  })

  test('none of the twelve pairs is a live crossing or in the ledger, and the consumers reference neither table', () => {
    const live = new Set(crossings(units))
    expect(BATCH_KEYS.filter((pair) => live.has(pair))).toEqual([])
    const ledger = new Set(moduleDebt.entries.map(key))
    expect(BATCH_KEYS.filter((pair) => ledger.has(pair))).toEqual([])
    for (const [, file] of BATCH)
      expect([
        file,
        referencedPersistenceTables(unitAt(`${MODULES}${file}`), persistenceSchema.tables).filter(
          (table) => table === 'users' || table === 'userPermissionGrants',
        ),
      ]).toEqual([file, []])
    // The gate's successor map named the workgroup write participant's key (RFC-401 A3b); settled keys leave it too.
    expect(
      read('packages/backend/tests/architecture/rfc317-table-ownership.test.ts'),
    ).not.toContain(`|${RC}workgroupMutationParticipant.ts'`)
  })

  test('positive control: the owner touches its own tables only, which the scan sees and does not count', () => {
    const accounts = unitAt(`${MODULES}identity-access/infrastructure/accountDirectoryReads.ts`)
    expect([...referencedPersistenceTables(accounts, persistenceSchema.tables)].sort()).toEqual([
      'userPermissionGrants',
      'users',
    ])
    expect(crossings([accounts])).toEqual([])
  })

  test('negative control: a table re-added to a consumer, or the owner read moved into a consumer, is reported', () => {
    // One scan for all twelve (a scan reads the whole corpus; several of them overran the 15 s budget, commit a3bb78bde):
    // each consumer file gets its batch tables back, and the owner file is copied into resource-catalog.
    const byFile = new Map<string, string[]>()
    for (const [table, file] of BATCH) byFile.set(file, [...(byFile.get(file) ?? []), table])
    const mutated = [...byFile].map(([file, tables]) =>
      sourceUnit(
        `${MODULES}${file}`,
        unitAt(`${MODULES}${file}`).text +
          `\nimport { tablesOf as rfc659Tables } from '@/platform/persistence/sessionTables'\n` +
          tables
            .map(
              (table) => `export const rfc659${table} = (db: never) => rfc659Tables(db).${table}\n`,
            )
            .join(''),
      ),
    )
    const replaced = new Set(mutated.map((unit) => unit.path))
    const moved = sourceUnit(
      `${MODULES}${RC}accountDirectoryReads.ts`,
      unitAt(`${MODULES}identity-access/infrastructure/accountDirectoryReads.ts`).text,
    )
    const movedKeys = ['users', 'userPermissionGrants'].map((table) =>
      key({ table, file: `${RC}accountDirectoryReads.ts` }),
    )
    const live = new Set(
      crossings([...units.filter((unit) => !replaced.has(unit.path)), ...mutated, moved]),
    )
    expect([...BATCH_KEYS, ...movedKeys].filter((pair) => !live.has(pair))).toEqual([])
    for (const movedKey of movedKeys) expect(moduleDebt.entries.map(key)).not.toContain(movedKey)
  })
})

describe('RFC-659 — the owner factory is bound into every consumer', () => {
  // These conditional types bite under the type check (CI's typecheck job); at run time the list is always 'required'.
  test('every new dependency is required', () => {
    expect([
      ((): RequiredKey<CatalogInput, 'accounts'> => 'required')(),
      ((): RequiredKey<ForeignAclInput, 'accounts'> => 'required')(),
      ((): RequiredKey<ResourceAclOperationCompositionDependencies<never>, 'accounts'> =>
        'required')(),
      ((): RequiredKey<ClassicCatalogCompositionDependencies, 'accounts'> => 'required')(),
      ((): RequiredKey<SkillCatalogCompositionDependencies, 'accounts'> => 'required')(),
      ((): RequiredKey<WorkgroupCatalogCompositionDependencies, 'accounts'> => 'required')(),
      ((): RequiredKey<WorkgroupRepositoryDependencies, 'accounts'> => 'required')(),
      ((): RequiredKey<WorkgroupMutationParticipantDependencies, 'accounts'> => 'required')(),
      ((): RequiredKey<IntentApplyResourcePortFactoryDependencies, 'accounts'> => 'required')(),
      ((): RequiredKey<PostgresqlResourcePackageMutationSessionFactoryInput, 'accounts'> =>
        'required')(),
      ((): RequiredKey<PostgresqlResourcePackageProviderDependencies, 'accounts'> => 'required')(),
      ((): RequiredKey<PackageProviderInput, 'accounts'> => 'required')(),
      ((): RequiredKey<McpTransitionInput, 'accounts'> => 'required')(),
      ((): RequiredKey<ScheduledTaskRuntimeInput, 'accounts'> => 'required')(),
      ((): RequiredKey<MemoryCatalogBinding, 'accounts'> => 'required')(),
      ((): RequiredKey<DaemonProviderCore, 'accountReads'> => 'required')(),
      ((): RequiredArgument<
        Parameters<typeof createScheduledTaskPersistence>,
        [PersistenceDb, never]
      > => 'required')(),
    ]).toEqual(Array.from({ length: 17 }, () => 'required'))
  })

  test('bootstrap binds the factory: the provider core offers it, the roots hand it on', () => {
    const core = read(`${SRC}bootstrap/daemonModules/providerCore.ts`)
    expect(core).toContain(
      "import { createAccountDirectoryReads } from '@/modules/identity-access/composition/accountDirectoryReads'",
    )
    expect(core).toContain('accountReads: createAccountDirectoryReads,')
    expect(read(`${MODULES}identity-access/composition/accountDirectoryReads.ts`)).toContain(
      "export { createAccountDirectoryReads } from '../infrastructure/accountDirectoryReads'",
    )
    const application = read(`${SRC}bootstrap/daemonApplication.ts`)
    for (const bundle of [
      'composeDaemonResourceCatalogModules',
      'composeDaemonMemoryModules',
      'composeDaemonScheduledTaskModules',
    ])
      expect(application).toMatch(
        new RegExp(`${bundle}\\(\\{\\n\\s*db: input\\.db,\\n\\s*accounts: core\\.accountReads,\\n`),
      )
    expect(application).toMatch(
      /ownerAdmission: composeDurableWorkOwnerAdmission\(identityAccess\),\n\s*accounts: core\.accountReads,\n/,
    )
    expect(read(`${SRC}bootstrap/daemonModules/taskExecution.ts`)).toContain(
      'reviewers: composeTaskReviewersPort(collaboration, core.accountReads(db)),',
    )
    expect(read(`${SRC}bootstrap/daemonHttpComposition.ts`)).toMatch(
      /composeResourcePackageRuntime\(\{\n\s*db: input\.db,\n\s*accounts: input\.modules\.core\.accountReads,\n/,
    )
    expect(read(`${SRC}bootstrap/commandBootstraps.ts`)).toMatch(
      /composeResourcePackageRuntime\(\{\n\s*db: provider\.db,\n[^\n]*\n\s*accounts: createAccountDirectoryReads,\n/,
    )
  })

  test('the bundles and compositions hand the factory to every construction site', () => {
    const catalog = read(`${SRC}bootstrap/daemonModules/resourceCatalog.ts`)
    expect(catalog).toMatch(
      /composeResourceCatalogFor\(\{\n\s*db,\n\s*accounts,\n\s*lifecycle: mcpAclRuntimeTestLifecycle\(accounts\),\n/,
    )
    expect(catalog).toMatch(/composeClassicCatalogs\(\{\n[^\n]*\n\s*db,\n\s*accounts,\n/)
    expect(catalog).toMatch(/composeWorkgroupCatalog\(\{\n\s*db,\n\s*accounts,\n/)
    expect(catalog.match(/composeForeignResourceAclFor\(\{\n\s*db,\n\s*accounts,\n/g)).toHaveLength(
      4,
    )
    expect(read(`${SRC}bootstrap/daemonModules/memory.ts`)).toMatch(
      /catalogBinding: \{\n\s*contexts: input\.contexts,\n\s*accounts: input\.accounts,\n/,
    )
    expect(read(`${SRC}bootstrap/daemonModules/scheduledTasks.ts`)).toMatch(
      /composeScheduledTaskRuntimeFor\(\{\n\s*db: input\.db,\n\s*accounts: input\.accounts,\n/,
    )
    expect(read(`${SRC}bootstrap/daemonModules/intent.ts`)).toMatch(
      /composeIntentApplyResourceBinding\(\{\n\s*db,\n\s*accounts: input\.accounts,\n/,
    )
    const rcComposition = `${MODULES}resource-catalog/composition/`
    // RFC-667 added the contributed types' owners between the account reads and the lifecycle; prettier folds the call.
    expect(read(`${rcComposition}providerResourceCatalog.ts`)).toMatch(
      /mutations: createResourceAclMutationPort\(\s*input\.db,\s*input\.accounts,\s*input\.aclContributions,\s*input\.lifecycle,\s*\),/,
    )
    expect(read(`${rcComposition}classicCatalogs.ts`)).toContain(
      'importQueries: composeAgentImportQueries(input.db, input.accounts),',
    )
    expect(read(`${rcComposition}resourcePackageProvider.ts`)).toContain(
      'reads: createResourcePackageReadPort(input.db, input.accounts, input.capabilityTemplates),',
    )
    expect(read(`${rcComposition}postgresqlResourcePackageCatalog.ts`)).toMatch(
      /capabilityTemplates: input\.capabilityTemplates,\n\s*accounts: input\.accounts,\n/,
    )
    // RFC-660 added the grant rows after the account reads; prettier folds the call, so the lock tolerates line breaks.
    expect(read(`${MODULES}integration/composition/scheduledTasks.ts`)).toMatch(
      /persistence: createScheduledTaskPersistence\(\s*input\.db,\s*resources,\s*input\.accounts,/,
    )
  })

  test('each consumer binds the reads to the handle it held before', () => {
    const at = (file: string) => read(`${MODULES}${file}`)
    // Inside the catalog / ACL / apply transactions.
    expect(at(`${RC}aclReadRepository.ts`)).toContain(
      'await accounts(transaction).publicUsers(userIds)',
    )
    // The three reads inside a transaction callback go through a helper that takes the factory and the handle (RFC-658's
    // shape): invoking the factory in the callback itself would make the port constructors transaction forwarders and
    // their `input.accounts` arguments unresolved callbacks (RFC-653's ceiling in rfc629-shared-program-guards).
    expect(at(`${RC}resourceAclRepository.ts`)).toMatch(
      /const activeIds = await activeReferencedUserIds\(\n\s*transaction,\n\s*accounts,\n\s*request\.referencedUserIds,\n\s*\)/,
    )
    expect(at(`${RC}resourceAclRepository.ts`)).toContain(
      ': await accounts(transaction).activeUserIds(referencedUserIds)',
    )
    expect(at(`${RC}aclReadRepository.ts`)).toContain(
      'const userRows = await snapshotUsers(transaction, accounts, userIds)',
    )
    expect(at(`${RC}agentImportQueries.ts`)).toContain(
      'await accounts(transaction).usernames(ownerIds)',
    )
    expect(at(`${RC}workgroupMutationParticipant.ts`)).toContain(
      'const rows = await accounts(transaction).statuses(ids)',
    )
    expect(at(`${RC}mcpRuntimeTestTransitions.ts`)).toContain(
      'const accounts = input.accounts(transaction)',
    )
    const reader = at(`${RC}aggregateAdapters/postgresqlResourcePackageMutationParticipants.ts`)
    // The by-username active read had no production caller and was deleted (design §6, N1).
    expect(reader).not.toContain('findActiveUsers(')
    expect(reader).toContain('await accounts(transaction).activeUserIds(requested)')
    expect(reader).toMatch(
      /bindPostgresqlResourcePackageTransactionReader\(\n\s*transaction,\n\s*context\.actor,\n\s*input\.accounts,\n/,
    )
    expect(at(`${RC}aggregateAdapters/postgresqlResourcePackageMutationArms.ts`)).toMatch(
      /createWorkgroupMutationParticipant\(input\.transaction, \{\n\s*now: input\.now,\n\s*memberId: input\.id,\n\s*accounts: input\.accounts,\n/,
    )
    const packages = at(`${RC}packageResourceRows.ts`)
    expect(packages).toContain('for (const user of await accounts(db).usernames(userIds))')
    expect(packages).toContain('const rows = await accounts(db).byUsernames(usernames)')
    const scheduled = at('integration/infrastructure/scheduledTaskPersistence.ts')
    expect(scheduled).toContain('const rows = await referencedStatuses(tx, accounts, referenced)')
    expect(scheduled).toContain('return await accounts(tx).statuses(referenced)')
    expect(scheduled).toContain('const rows = await accounts(db).identities(batch)')
    expect(scheduled).toContain('await accounts(db).publicUsers(wanted)')
    const memory = at('memory/infrastructure/memoryCatalogOperations.ts')
    expect(memory).toContain('const accounts = accountReads(tx)')
    expect(memory.match(/await currentActor\(tx, input\.accounts, principal\)/g)).toHaveLength(2)
    const reviewers = at('collaboration/application/reviewNodeReviewers.ts')
    expect(reviewers).toContain(
      'const activeIds = new Set(await deps.accounts.activeUserIds([...allUserIds]))',
    )
    expect(reviewers).toContain('await deps.accounts.publicUsers(')
  })
})

const NOW = 1_700_000_000_000

async function seedUser(
  db: PersistenceDb,
  id: string,
  status: 'active' | 'disabled' | 'invited',
  role: 'user' | 'admin' = 'user',
  names: { readonly username?: string; readonly displayName?: string } = {},
): Promise<void> {
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id,
    username: names.username ?? `name-${id}`,
    displayName: names.displayName ?? `Name of ${id}`,
    role,
    status,
    createdAt: NOW,
    updatedAt: NOW,
  })
}

async function grant(db: PersistenceDb, userId: string, permission: string): Promise<void> {
  const { userPermissionGrants } = tablesOf(db)
  await insertOne(db, userPermissionGrants, {
    userId,
    permission,
    grantedByUserId: null,
    grantedAt: NOW,
  })
}

const byId = <T extends { readonly id: string }>(rows: readonly T[]) =>
  [...rows].sort((a, b) => a.id.localeCompare(b.id))

describeEachProvider('RFC-659 — the owner reads do what the removed statements did', (harness) => {
  // The removed statements (the twelve files at 73772d421), verbatim; `sel` is the five-column public projection the
  // ACL snapshot read (the scheduled ACL snapshot and the reviewer join selected whole rows and kept these five).
  const removed = (db: PersistenceDb) => {
    const { users, userPermissionGrants } = tablesOf(db)
    const sel = {
      id: users.id,
      username: users.username,
      displayName: users.displayName,
      role: users.role,
      status: users.status,
    }
    return {
      activeUserIds: async (ids: string[]) =>
        (
          await db
            .select({ id: users.id })
            .from(users)
            .where(and(inArray(users.id, ids), eq(users.status, 'active')))
        ).map((row) => row.id),
      statuses: (ids: string[]) =>
        db.select({ id: users.id, status: users.status }).from(users).where(inArray(users.id, ids)),
      publicUsers: (ids: string[]) => db.select(sel).from(users).where(inArray(users.id, ids)),
      identities: (ids: string[]) =>
        db
          .select({ id: users.id, username: users.username, displayName: users.displayName })
          .from(users)
          .where(inArray(users.id, ids)),
      usernames: (ids: string[]) =>
        db
          .select({ id: users.id, username: users.username })
          .from(users)
          .where(inArray(users.id, ids)),
      byUsernames: (names: string[]) =>
        db
          .select({ id: users.id, username: users.username, status: users.status })
          .from(users)
          .where(inArray(users.username, names)),
      account: async (id: string) =>
        (
          await db
            .select({
              id: users.id,
              username: users.username,
              displayName: users.displayName,
              role: users.role,
              status: users.status,
              accessRevision: users.accessRevision,
            })
            .from(users)
            .where(eq(users.id, id))
            .limit(1)
        )[0],
      roleAndStatus: async (id: string) =>
        (
          await db
            .select({ role: users.role, status: users.status })
            .from(users)
            .where(eq(users.id, id))
            .limit(1)
        )[0],
      permissionGrants: async (id: string) =>
        (
          await db
            .select({ permission: userPermissionGrants.permission })
            .from(userPermissionGrants)
            .where(eq(userPermissionGrants.userId, id))
        ).map((row) => row.permission),
    }
  }
  const run = async (body: () => Promise<unknown>) => {
    const recording = harness.recordStatements()
    try {
      const value = await body()
      return {
        value,
        sql: recording.statements.map((statement) => statement.sql),
        statements: recording.statements.length,
      }
    } finally {
      recording.stop()
    }
  }
  const sorted = (value: unknown) =>
    Array.isArray(value)
      ? [...value].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
      : value

  test('each read: same rows, same SQL, one statement; the filters keep and drop the same accounts', async () => {
    const db = harness.db
    await seedUser(db, 'u-active-a', 'active')
    await seedUser(db, 'u-active-b', 'active', 'admin')
    await seedUser(db, 'u-disabled', 'disabled')
    await seedUser(db, 'u-invited', 'invited')
    await grant(db, 'u-active-a', 'resource-acl:private')
    await grant(db, 'u-active-b', 'resource-acl:bypass')
    await grant(db, 'u-disabled', 'tasks:read:all')
    const ids = ['u-active-b', 'u-disabled', 'u-invited', 'u-missing', SYSTEM_USER_ID, 'u-active-a']
    const names = ids.map((id) => `name-${id}`)
    const owner = createAccountDirectoryReads(db)
    const oracle = removed(db)
    const pairs: ReadonlyArray<readonly [string, () => Promise<unknown>, () => Promise<unknown>]> =
      [
        ['activeUserIds', () => owner.activeUserIds(ids), () => oracle.activeUserIds(ids)],
        ['statuses', () => owner.statuses(ids), () => oracle.statuses(ids)],
        ['publicUsers', () => owner.publicUsers(ids), () => oracle.publicUsers(ids)],
        ['identities', () => owner.identities(ids), () => oracle.identities(ids)],
        ['usernames', () => owner.usernames(ids), () => oracle.usernames(ids)],
        ['byUsernames', () => owner.byUsernames(names), () => oracle.byUsernames(names)],
        ...['u-active-a', 'u-disabled', 'u-missing', SYSTEM_USER_ID].flatMap(
          (id) =>
            [
              [`account ${id}`, () => owner.account(id), () => oracle.account(id)],
              [
                `roleAndStatus ${id}`,
                () => owner.roleAndStatus(id),
                () => oracle.roleAndStatus(id),
              ],
              [
                `permissionGrants ${id}`,
                () => owner.permissionGrants(id),
                () => oracle.permissionGrants(id),
              ],
            ] as const,
        ),
      ]
    for (const [name, ownerRead, removedRead] of pairs) {
      const got = await run(ownerRead)
      const want = await run(removedRead)
      expect([name, { ...got, value: sorted(got.value) }]).toEqual([
        name,
        { ...want, value: sorted(want.value) },
      ])
      expect([name, got.statements]).toEqual([name, 1])
    }
    // What the filters keep: the system user is an account like any other (active), missing ids give nothing, and the
    // status filter is the active check's alone.
    expect([...(await owner.activeUserIds(ids))].sort()).toEqual(
      ['u-active-a', 'u-active-b', SYSTEM_USER_ID].sort(),
    )
    expect(byId(await owner.statuses(ids)).map((row) => [row.id, row.status])).toEqual(
      byId([
        { id: 'u-active-a', status: 'active' },
        { id: 'u-active-b', status: 'active' },
        { id: 'u-disabled', status: 'disabled' },
        { id: 'u-invited', status: 'invited' },
        { id: SYSTEM_USER_ID, status: 'active' },
      ]).map((row) => [row.id, row.status]),
    )
    expect(await owner.permissionGrants('u-active-a')).toEqual(['resource-acl:private'])
    expect(await owner.account('u-missing')).toBeUndefined()
    // No ids: nothing is sent.
    const empty = await run(async () => [
      await owner.activeUserIds([]),
      await owner.statuses([]),
      await owner.publicUsers([]),
      await owner.identities([]),
      await owner.usernames([]),
      await owner.byUsernames([]),
    ])
    expect(empty).toEqual({ value: [[], [], [], [], [], []], sql: [], statements: 0 })
  })

  // Implementation gate (RFC-659 §8): the package preview maps human members by username to active accounts only.
  test('package reads: the username lookup keeps active accounts only', async () => {
    const db = harness.db
    await seedUser(db, 'u-pkg-active', 'active')
    await seedUser(db, 'u-pkg-disabled', 'disabled')
    await seedUser(db, 'u-pkg-invited', 'invited')
    const reads = createResourcePackageReadPort(
      db,
      createAccountDirectoryReads,
      createPostgresqlCapabilityTemplatePackageMutationOwner({ db }),
    )
    const found = await reads.findActiveUsersByUsername([
      'name-u-pkg-disabled',
      'name-u-pkg-active',
      'name-u-pkg-invited',
      'name-u-pkg-missing',
    ])
    expect(found).toEqual([{ username: 'name-u-pkg-active', userId: 'u-pkg-active' }])
    expect(await reads.findActiveUsersByUsername([])).toEqual([])
  })

  test('bound to a transaction, the reads see that transaction’s writes', async () => {
    const db = harness.db
    await seedUser(db, 'u-tx-a', 'active')
    await seedUser(db, 'u-tx-b', 'active')
    const seen = await databaseSessionFor(db).transaction(async (tx) => {
      const { users } = tablesOf(tx)
      await tx.update(users).set({ status: 'disabled' }).where(eq(users.id, 'u-tx-a'))
      await grant(tx, 'u-tx-b', 'resource-acl:bypass')
      const reads = createAccountDirectoryReads(tx)
      return {
        active: await reads.activeUserIds(['u-tx-a', 'u-tx-b']),
        status: (await reads.statuses(['u-tx-a'])).map((row) => row.status),
        account: (await reads.account('u-tx-a'))?.status,
        grants: await reads.permissionGrants('u-tx-b'),
      }
    })
    expect(seen).toEqual({
      active: ['u-tx-b'],
      status: ['disabled'],
      account: 'disabled',
      grants: ['resource-acl:bypass'],
    })
  })

  test('reviewer configuration: the rows then the accounts give what the join gave', async () => {
    const db = harness.db
    await seedUser(db, 'u-owner', 'active')
    // Names out of id order, and two equal display names whose usernames sort opposite to their ids, so ordering by
    // id, by username or by display name alone each gives a different list (implementation gate, RFC-659 §8).
    await seedUser(db, 'u-rev-z', 'active', 'user', { username: 'zz-aaron', displayName: 'Aaron' })
    await seedUser(db, 'u-rev-a', 'disabled', 'user', { username: 'aa-zed', displayName: 'Zed' })
    await seedUser(db, 'u-rev-m1', 'active', 'user', { username: 'zz-mia', displayName: 'Mia' })
    await seedUser(db, 'u-rev-m2', 'active', 'user', { username: 'aa-mia', displayName: 'Mia' })
    await workflowFixture(db, {
      id: 'wf-659',
      name: 'Workflow 659',
      definition: JSON.stringify({ nodes: [], edges: [], inputs: [] }),
    })
    await taskFixture(db, {
      id: 'task-659',
      workflowId: 'wf-659',
      workflowSnapshot: '{}',
      repoPath: '/repo',
      worktreePath: '/worktree/task-659',
      baseBranch: 'main',
      branch: 'task-659',
      status: 'running',
      inputs: '{}',
      startedAt: 1,
      ownerUserId: 'u-owner',
    })
    const store = new DrizzleReviewNodeReviewerStore(db)
    await store.replaceTask(
      'task-659',
      [
        { reviewNodeId: 'review-1', reviewerUserId: 'u-rev-z' },
        { reviewNodeId: 'review-1', reviewerUserId: 'u-rev-a' },
        { reviewNodeId: 'review-1', reviewerUserId: 'u-rev-m1' },
        { reviewNodeId: 'review-1', reviewerUserId: 'u-rev-m2' },
        { reviewNodeId: 'review-2', reviewerUserId: SYSTEM_USER_ID },
      ],
      'u-owner',
      NOW,
    )
    const deps = {
      reviewerStore: store,
      accounts: createAccountDirectoryReads(db),
      taskAccess: { canManageReviewers: () => true } as never,
      taskExecutionReadModels: {
        taskReviewNodes: {
          find: async () => ({
            taskOwnerUserId: 'u-owner',
            nodes: ['review-1', 'review-2', 'review-3'].map((reviewNodeId) => ({
              reviewNodeId,
              label: reviewNodeId,
            })),
          }),
        },
      } as never,
    }
    const actor = { user: { id: 'u-owner' } } as never
    const config = await run(() => getReviewNodeReviewerConfig(deps, actor, 'task-659'))
    // The removed join, verbatim, as the oracle for who reviews which node.
    const { reviewNodeReviewers, users } = tablesOf(db)
    const joined = await db
      .select({ reviewNodeId: reviewNodeReviewers.reviewNodeId, user: users })
      .from(reviewNodeReviewers)
      .innerJoin(users, eq(users.id, reviewNodeReviewers.reviewerUserId))
      .where(eq(reviewNodeReviewers.taskId, 'task-659'))
    const expected = (node: string): UserPublic[] =>
      joined
        .filter((row) => row.reviewNodeId === node)
        .map(({ user }) => ({
          id: user.id,
          username: user.username,
          displayName: user.displayName,
          role: user.role,
          status: user.status,
        }))
        .sort(
          (a, b) =>
            a.displayName.localeCompare(b.displayName) || a.username.localeCompare(b.username),
        )
    const value = config.value as { nodes: { reviewNodeId: string; reviewers: UserPublic[] }[] }
    expect(value.nodes.map((node) => [node.reviewNodeId, node.reviewers])).toEqual([
      ['review-1', expected('review-1')],
      ['review-2', expected('review-2')],
      ['review-3', []],
    ])
    // Display name first, then the (unique) username.
    expect(value.nodes[0]!.reviewers.map((user) => user.id)).toEqual([
      'u-rev-z',
      'u-rev-m2',
      'u-rev-m1',
      'u-rev-a',
    ])
    // Declared difference: the rows, then one read of their accounts (the join was one statement).
    expect(config.statements).toBe(2)
    await store.replaceTask('task-659', [], 'u-owner', NOW + 1)
    const none = await run(() => getReviewNodeReviewerConfig(deps, actor, 'task-659'))
    expect(none.statements).toBe(1)
  })

  test('scheduled tasks: owner identities, the ACL snapshot users and the ACL write check match the removed reads', async () => {
    const db = harness.db
    await seedUser(db, 'u-sch-owner', 'active')
    await seedUser(db, 'u-sch-grantee', 'disabled')
    const { scheduledTasks, resourceGrants } = tablesOf(db)
    for (const [id, ownerUserId] of [
      ['sch-659-user', 'u-sch-owner'],
      ['sch-659-system', SYSTEM_USER_ID],
    ] as const)
      await insertOne(db, scheduledTasks, {
        id,
        name: id,
        ownerUserId,
        launchKind: 'workflow',
        launchPayload: '{}',
        scheduleSpec: '{"kind":"interval","everyMs":60000}',
        enabled: false,
        nextRunAt: null,
        consecutiveFailures: 0,
        createdAt: NOW,
        updatedAt: NOW,
      })
    await insertOne(db, resourceGrants, {
      resourceType: 'scheduled_task',
      resourceId: 'sch-659-user',
      userId: 'u-sch-grantee',
      level: 'read',
      addedBy: 'u-sch-owner',
      addedAt: NOW,
    })
    const persistence = createScheduledTaskPersistence(
      db,
      { loadAuthorized: async () => [] },
      createAccountDirectoryReads,
      createForeignResourceGrantRows,
    )
    // Owner identities: the removed read and its parse (the system user's stored username fails the owner schema, so it
    // degrades to its id there — as before; nothing here leaves it out by id).
    const ownerIds = ['u-sch-owner', SYSTEM_USER_ID, 'u-missing']
    const owners = await persistence.loadOwnerIdentities(ownerIds)
    const removedOwners = new Map<string, { id: string; username: string; displayName: string }>()
    for (const row of await removed(db).identities(ownerIds)) {
      const parsed = OwnerIdentitySchema.safeParse(row)
      if (parsed.success) removedOwners.set(parsed.data.id, parsed.data)
    }
    expect([...owners].sort()).toEqual([...removedOwners].sort())
    expect([...owners.keys()]).toEqual(['u-sch-owner'])
    const acl = await persistence.loadAcl('sch-659-user')
    expect(byId(acl?.users ?? [])).toEqual(
      byId(await removed(db).publicUsers(['u-sch-owner', 'u-sch-grantee'])),
    )
    for (const user of acl?.users ?? []) expect(Object.keys(user).sort()).toHaveLength(5)
    // The ACL write's status read is the transaction's: an inactive, invited, missing or system grantee is refused.
    for (const userId of ['u-sch-grantee', 'u-missing', SYSTEM_USER_ID])
      await expect(
        persistence.replaceAclAtomically({
          resourceId: 'sch-659-user',
          expectedResourceId: 'sch-659-user',
          expectedAclRevision: 0,
          actorUserId: 'u-sch-owner',
          bypassOwner: false,
          grants: [{ userId, level: 'read' }],
          systemUserId: SYSTEM_USER_ID,
          updatedAt: NOW + 1,
        }),
      ).rejects.toMatchObject({ code: 'acl-user-invalid', details: { userIds: [userId] } })
  })

  // A spy factory records the handle each read was bound to: stubbing a wiring point leaves it empty, and binding the
  // root handle where a transaction was held changes what it records wherever a transaction has its own handle (SQLite
  // runs a transaction on the root handle itself — `tx = db` under BEGIN IMMEDIATE — so there the two coincide).
  const transactionHandleIsRoot = (db: PersistenceDb) =>
    databaseSessionFor(db).transaction(async (tx) => tx === db)
  const spyFactory = () => {
    const handles: PersistenceDb[] = []
    const factory = (handle: PersistenceDb) => {
      handles.push(handle)
      return createAccountDirectoryReads(handle)
    }
    return { handles, factory }
  }

  test('ACL snapshot and write read the accounts inside the catalog transaction', async () => {
    const db = harness.db
    await seedUser(db, 'u-acl-owner', 'active')
    await seedUser(db, 'u-acl-grantee', 'active')
    await seedUser(db, 'u-acl-disabled', 'disabled')
    await workflowFixture(db, {
      id: 'wf-acl-659',
      name: 'acl 659',
      definition: JSON.stringify({ nodes: [], edges: [], inputs: [] }),
      ownerUserId: 'u-acl-owner',
      visibility: 'private',
    })
    const row = { id: 'wf-acl-659', ownerUserId: 'u-acl-owner', visibility: 'private' as const }
    const owner = buildActor({
      user: {
        id: 'u-acl-owner',
        username: 'name-u-acl-owner',
        displayName: 'Name of u-acl-owner',
        role: 'user',
        status: 'active',
      },
      source: 'session',
    })
    const inTransaction = await transactionHandleIsRoot(db)
    const spy = spyFactory()
    const catalog = composeResourceCatalogFor({
      aclContributions: composeResourceAclContributions(),
      db,
      accounts: spy.factory,
    })
    const read = await catalog.acl.getResourceAcl(owner, 'workflow', row)
    expect(read.owner?.id).toBe('u-acl-owner')
    expect(spy.handles.map((handle) => handle === db)).toEqual([inTransaction])
    await expect(
      catalog.acl.updateResourceAcl(owner, 'workflow', row, {
        expectedResourceId: row.id,
        expectedAclRevision: 0,
        grants: [{ userId: 'u-acl-disabled', level: 'read' }],
      }),
    ).rejects.toMatchObject({ code: 'acl-user-invalid', details: { userIds: ['u-acl-disabled'] } })
    const updated = await catalog.acl.updateResourceAcl(owner, 'workflow', row, {
      expectedResourceId: row.id,
      expectedAclRevision: 0,
      grants: [{ userId: 'u-acl-grantee', level: 'read' }],
    })
    expect(updated.grants.map((grant) => grant.user.id)).toEqual(['u-acl-grantee'])
    // Snapshot, refused write, write and the snapshot it returns: every read on the transaction's handle.
    expect(spy.handles.length).toBeGreaterThanOrEqual(4)
    expect(spy.handles.filter((handle) => (handle === db) !== inTransaction)).toEqual([])
  })

  test('memory move: the actor re-read binds the move transaction, counts stored grants and refuses inactive accounts', async () => {
    const db = harness.db
    await seedUser(db, 'u-mem-granted', 'active')
    await grant(db, 'u-mem-granted', 'resource-acl:bypass')
    await seedUser(db, 'u-mem-plain', 'active')
    const identityAccess = createIdentityAccessRuntime({
      db,
      runtimeTests: composeDisabledOwnerRuntimeTests(),
    })
    const contextOf = (userId: string) =>
      admittedCommandContext(identityAccess, { userId, source: 'session' }, NOW)
    const granted = await contextOf('u-mem-granted')
    const plain = await contextOf('u-mem-plain')
    // Admitted while the account was active; the move reads the account again in its own transaction.
    const disabledLater = await contextOf('u-mem-granted')
    const inTransaction = await transactionHandleIsRoot(db)
    const spy = spyFactory()
    const catalog = composeMemoryCatalogOperations({
      realtime: createMemoriesRealtimeTopic(),
      db,
      accounts: spy.factory,
      contexts: identityAccess.contexts,
      authorization: TEST_RESOURCE_SCOPE_AUTHORIZATION,
      repositoryScopes: TEST_REPOSITORY_SCOPE_AUTHORIZATION,
    })
    const memory = await catalog.commands.createManual({
      scopeType: 'global',
      scopeId: null,
      title: 'rfc659',
      bodyMd: 'rfc659',
    })
    const move = (context: CommandContext) =>
      catalog.commands.move(context, memory.id, {
        expectedVersion: memory.version,
        scopeType: 'global',
        scopeId: null,
      })
    // A global scope needs resource-acl:bypass: a user role has it only through the stored grant.
    expect((await move(granted)).moved).toBe(false)
    await expect(move(plain)).rejects.toMatchObject({ code: 'memory-scope-forbidden' })
    const { users } = tablesOf(db)
    await db.update(users).set({ status: 'disabled' }).where(eq(users.id, 'u-mem-granted'))
    await expect(move(disabledLater)).rejects.toThrow('request authority is no longer active')
    expect(spy.handles.map((handle) => handle === db)).toEqual([
      inTransaction,
      inTransaction,
      inTransaction,
    ])
  })

  test('MCP ACL transition: the session owners’ status and stored grants are read in the ACL transaction', async () => {
    const db = harness.db
    await seedUser(db, 'u-mcp-owner', 'active')
    await seedUser(db, 'u-mcp-bypass', 'active')
    await grant(db, 'u-mcp-bypass', 'resource-acl:bypass')
    await seedUser(db, 'u-mcp-plain', 'active')
    const { repository } = createMcpRepository({
      db,
      lifecycle: createMcpTransactionLifecycle(),
    })
    const mcp = await repository.create({
      id: 'mcp-rfc659',
      input: {
        name: 'mcp-rfc659',
        description: '',
        type: 'remote',
        config: { url: 'https://example.test/mcp' },
        enabled: true,
      } as Parameters<typeof repository.create>[0]['input'],
      ownerUserId: 'u-mcp-owner',
      visibility: 'private',
      aclRevision: 0,
      now: NOW,
    })
    const { mcpRuntimeTestSessions, users } = tablesOf(db)
    const session = async (ownerUserId: string, inFlightTurnId: string | null) => {
      const id = `session-${ownerUserId}`
      await insertOne(db, mcpRuntimeTestSessions, {
        id,
        mcpId: mcp.id,
        ownerUserId,
        clientCreateId: `create-${id}`,
        clientCreateDigest: 'a'.repeat(64),
        status: 'active',
        mcpConfigHash: 'a'.repeat(64),
        runtimeRowId: 'runtime-opencode',
        runtimeName: 'opencode',
        runtimeProtocol: 'opencode',
        runtimeSnapshotJson: '{}',
        runtimeBinaryPath: '/mock/opencode',
        runtimeSessionId: `native-${id}`,
        nativeSessionState: 'ready',
        inFlightTurnId,
        turnSeq: 1,
        sessionVersion: 1,
        idleDeadlineAt: inFlightTurnId === null ? 600_001 : null,
        scratchRoot: `/tmp/${id}`,
        cleanupState: 'not-started',
        createdAt: NOW,
        updatedAt: NOW,
      })
      return id
    }
    const owner = await session('u-mcp-owner', 'turn-owner')
    const bypass = await session('u-mcp-bypass', 'turn-bypass')
    const plain = await session('u-mcp-plain', null)
    // The MCP's own owner is disabled: the status read (not the ownership) decides that its session ends.
    await db.update(users).set({ status: 'disabled' }).where(eq(users.id, 'u-mcp-owner'))
    const inTransaction = await transactionHandleIsRoot(db)
    const spy = spyFactory()
    await databaseSessionFor(db).transaction((tx) =>
      transitionMcpAclRuntimeTests(tx, {
        accounts: spy.factory,
        mcpId: mcp.id,
        ownerUserId: 'u-mcp-owner',
        visibility: 'private',
        grantedUserIds: new Set<string>(),
        now: NOW + 1,
      }),
    )
    const state = async (id: string) =>
      (
        await db
          .select({
            status: mcpRuntimeTestSessions.status,
            endReason: mcpRuntimeTestSessions.endReason,
            blocked: mcpRuntimeTestSessions.continuationBlockedReason,
          })
          .from(mcpRuntimeTestSessions)
          .where(eq(mcpRuntimeTestSessions.id, id))
      )[0]
    expect(await state(owner)).toMatchObject({ status: 'ending', endReason: 'access-revoked' })
    // A stored resource-acl:bypass grant keeps a user-role viewer: blocked until after its turn, not revoked.
    expect(await state(bypass)).toMatchObject({ status: 'active', blocked: 'mcp-config-changed' })
    expect(await state(plain)).toMatchObject({ status: 'ending', endReason: 'access-revoked' })
    expect(spy.handles.map((handle) => handle === db)).toEqual([inTransaction])
  })
})
