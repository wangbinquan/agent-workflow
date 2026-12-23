// RFC-680 (RFC-294 S17 batch 13) — the rows of development adapter definitions are development automation's
// (`infrastructure/developmentAdapterDefinitionRows.ts`, a structural implementation of integration's `DevelopmentAdapterStore`).
//
// Behaviour on both providers: the owner and the tool connection reads run the removed statements (inlined below as the oracle, on a
// second database with the same rows): SQL, bound values and order (BEGIN / COMMIT / ROLLBACK and failure codes included),
// return values, errors (class, code, message) and rows — create and its two 409s, the constraint classification on both
// engines, every read, the draft revision, the publish transaction and its rollback, the archive, and the ACL identity on the
// handles it was bound to (revision on the root handle, the load, the collision probe and the CAS on the caller's transaction).
// Source: the factory is a required input of every composition, bootstrap's five production sites hand the owner's factory itself
// (with a control), and this file stays in the push PostgreSQL gate — its handle and classification probes bite only there.
// That integration references neither table is rfc317-table-ownership's rule.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'
import { and, asc, eq, ne } from 'drizzle-orm'
import { ulid } from 'ulid'
import { sourceUnit, type SourceUnit } from './architecture/census'
import { describeEachProvider, type ProviderDatabaseHarness } from './helpers/eachProvider'
import { createDevelopmentAdapterDefinitionRows } from '@/modules/development-automation/infrastructure/developmentAdapterDefinitionRows'
import { createDevelopmentToolConnectionStore } from '@/modules/integration/infrastructure/developmentToolConnectionStore'
import { createForeignResourceGrantRows } from '@/modules/resource-catalog/infrastructure/foreignResourceGrantRows'
import type { DevelopmentAdapterDefinitionsFactory } from '@/modules/integration/application/ports/developmentAdapterDefinitions'
import type {
  DevelopmentAdapterAclIdentityMutation,
  DevelopmentAdapterAclIdentityPersistence,
  DevelopmentAdapterIdentityRow,
  DevelopmentAdapterStore,
} from '@/modules/integration/application/developmentAdapterCommands'
import type {
  ApprovalAdapterBinding,
  PipelineAdapterBinding,
  RequirementAdapterBinding,
} from '@/modules/integration/application/ports/developmentPurposeBinding'
import type { DevelopmentToolGrantees } from '@/modules/integration/application/ports/developmentToolConnectionStore'
import type { composeSelectedRequirementSourceRunnerFor } from '@/modules/integration/composition/requirementSource'
import type { composeSelectedPipelineEvidenceRunnerFor } from '@/modules/integration/composition/pipelineEvidence'
import type { composeSelectedApprovalGatewayRunnerFor } from '@/modules/integration/composition/approvalGateway'
import type { DevelopmentAdapterConfigCompositionInput } from '@/modules/integration/composition/developmentAdapterConfigOperations'
import type { composeDevelopmentToolConnectionCatalog } from '@/modules/integration/composition/digitalEmployeeToolConnections'
import { ConflictError } from '@/platform/errors/domainErrors'
import { postgresqlUniqueViolationConstraint } from '@/platform/persistence/capabilities'
import { databaseSessionFor, engineOf } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { TEST_BACKEND_POSTGRESQL_FILES } from '../../../scripts/ci/backend-shards'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = 'packages/backend/src/'
const read = (rel: string) => readFileSync(resolve(REPO_ROOT, SRC, rel), 'utf8')
const unitOf = (rel: string): SourceUnit => sourceUnit(SRC + rel, read(rel))
const OWNER_SPECIFIER =
  '@/modules/development-automation/composition/developmentAdapterDefinitionRows'

const ENTRY_POINTS = [
  'composeSelectedRequirementSourceRunnerFor',
  'composeSelectedPipelineEvidenceRunnerFor',
  'composeSelectedApprovalGatewayRunnerFor',
  'composeDevelopmentToolConnectionCatalog',
  'composeDevelopmentAdapterConfigOperationsFor',
] as const
/** design §0.1: bootstrap's five production sites, file by file. */
const BOOTSTRAP_SITES: Readonly<Record<string, readonly (typeof ENTRY_POINTS)[number][]>> = {
  'bootstrap/daemonModules/resourceCatalog.ts': ['composeDevelopmentAdapterConfigOperationsFor'],
  'bootstrap/daemonModules/developmentAutomation.ts': ['composeSelectedRequirementSourceRunnerFor'],
  'bootstrap/daemonModules/repositoryCredentials.ts': ['composeSelectedPipelineEvidenceRunnerFor'],
  'bootstrap/daemonModules/integration.ts': [
    'composeSelectedApprovalGatewayRunnerFor',
    'composeDevelopmentToolConnectionCatalog',
  ],
}

/**
 * Per call of an entry point in the unit: what it hands as the factory (the last argument, or the `definitions`
 * property of the configuration input) and whether that identifier is the owner's factory imported from the owner's
 * composition file under its own name.
 */
function factoryBindings(unit: SourceUnit): string[] {
  const imported = new Set<string>()
  for (const statement of unit.source.statements)
    if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === OWNER_SPECIFIER &&
      statement.importClause?.namedBindings !== undefined &&
      ts.isNamedImports(statement.importClause.namedBindings)
    )
      for (const element of statement.importClause.namedBindings.elements)
        if (
          element.propertyName === undefined &&
          element.name.text === 'createDevelopmentAdapterDefinitionRows'
        )
          imported.add(element.name.text)
  const out: string[] = []
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (ENTRY_POINTS as readonly string[]).includes(node.expression.text)
    ) {
      const name = node.expression.text
      let handed: ts.Expression | undefined
      if (name === 'composeDevelopmentAdapterConfigOperationsFor') {
        const input = node.arguments[0]
        if (input !== undefined && ts.isObjectLiteralExpression(input))
          for (const property of input.properties)
            if (
              ts.isPropertyAssignment(property) &&
              property.name.getText(unit.source) === 'definitions'
            )
              handed = property.initializer
      } else handed = node.arguments.at(-1)
      const text = handed?.getText(unit.source) ?? '<none>'
      out.push(
        `${name}(${node.arguments.length}): ${text}${handed !== undefined && ts.isIdentifier(handed) && imported.has(handed.text) ? ' [owner]' : ''}`,
      )
    }
    ts.forEachChild(node, visit)
  }
  visit(unit.source)
  return out
}

/** Every entry point takes the factory last (the configuration input as its `definitions` property). */
const expectedBinding = (name: (typeof ENTRY_POINTS)[number]) =>
  `${name}(${name === 'composeDevelopmentAdapterConfigOperationsFor' ? 1 : 3}): createDevelopmentAdapterDefinitionRows [owner]`

// Compile time: the factory is a required input of every composition (an optional or defaulted one would compile at a
// construction site that forgot it). Effective under `bun run typecheck`.
type RequiredKey<T, K extends keyof T> =
  Pick<T, K> extends Required<Pick<T, K>> ? 'required' : 'optional'
type RequiredArgument<
  Args extends readonly unknown[],
  Prefix extends readonly unknown[],
> = Prefix extends Args ? 'optional' : 'required'
const REQUIRED: readonly 'required'[] = [
  'required' satisfies RequiredArgument<
    Parameters<typeof composeSelectedRequirementSourceRunnerFor>,
    [PersistenceDb, RequirementAdapterBinding]
  >,
  'required' satisfies RequiredArgument<
    Parameters<typeof composeSelectedPipelineEvidenceRunnerFor>,
    [PersistenceDb, PipelineAdapterBinding]
  >,
  'required' satisfies RequiredArgument<
    Parameters<typeof composeSelectedApprovalGatewayRunnerFor>,
    [PersistenceDb, ApprovalAdapterBinding]
  >,
  'required' satisfies RequiredArgument<
    Parameters<typeof composeDevelopmentToolConnectionCatalog>,
    [PersistenceDb, DevelopmentToolGrantees]
  >,
  'required' satisfies RequiredKey<DevelopmentAdapterConfigCompositionInput, 'definitions'>,
]
// The owner's factory satisfies integration's port structurally (no import between the two modules).
const PORT_TYPED: readonly DevelopmentAdapterDefinitionsFactory[] = [
  createDevelopmentAdapterDefinitionRows,
]

describe('RFC-680 — wiring', () => {
  test('the factory is a required input of every composition and the owner satisfies the port', () => {
    expect(REQUIRED).toHaveLength(5)
    expect(PORT_TYPED).toHaveLength(1)
  })

  test('this guard runs in the push PostgreSQL gate (the handle and classification probes only bite there)', () => {
    expect(TEST_BACKEND_POSTGRESQL_FILES).toContain(
      'packages/backend/tests/rfc680-development-adapter-definition-rows-boundary.test.ts',
    )
  })

  test('bootstrap’s five production sites hand the owner’s factory itself', () => {
    for (const [file, entries] of Object.entries(BOOTSTRAP_SITES))
      expect([file, factoryBindings(unitOf(file))]).toEqual([file, entries.map(expectedBinding)])
  })

  test('negative control: a wrapped factory, a factory under another name, a missing factory, another module’s factory', () => {
    const probe = (body: string) =>
      factoryBindings(
        sourceUnit(
          SRC + 'bootstrap/daemonModules/probe.ts',
          `import { createDevelopmentAdapterDefinitionRows } from '${OWNER_SPECIFIER}'\nimport { createDevelopmentAdapterDefinitionRows as renamed } from '${OWNER_SPECIFIER}'\nimport { createForeignResourceGrantRows } from '@/modules/resource-catalog/composition/foreignResourceGrantRows'\n${body}`,
        ),
      )
    expect(
      probe(
        `composeSelectedRequirementSourceRunnerFor(db, root, (db) => createDevelopmentAdapterDefinitionRows(db))`,
      ),
    ).toEqual([
      'composeSelectedRequirementSourceRunnerFor(3): (db) => createDevelopmentAdapterDefinitionRows(db)',
    ])
    expect(probe(`composeDevelopmentToolConnectionCatalog(db, grants, renamed)`)).toEqual([
      'composeDevelopmentToolConnectionCatalog(3): renamed',
    ])
    expect(probe(`composeSelectedApprovalGatewayRunnerFor(db, root)`)).toEqual([
      'composeSelectedApprovalGatewayRunnerFor(2): root',
    ])
    expect(
      probe(
        `composeDevelopmentAdapterConfigOperationsFor({ db, access, grants, definitions: createForeignResourceGrantRows })`,
      ),
    ).toEqual(['composeDevelopmentAdapterConfigOperationsFor(1): createForeignResourceGrantRows'])
    expect(
      probe(
        `composeDevelopmentAdapterConfigOperationsFor({ db, access, grants, definitions: createDevelopmentAdapterDefinitionRows })`,
      ),
    ).toEqual([expectedBinding('composeDevelopmentAdapterConfigOperationsFor')])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// The oracle: the removed integration store and the removed tool connection reads, verbatim (HEAD de57b4fc).
// ---------------------------------------------------------------------------------------------------------------------

const REMOVED_CONSTRAINT = 'development_adapter_definitions_owner_name_unique'

function removedIdentityRow(
  row: PersistenceTables['developmentAdapterDefinitions']['$inferSelect'],
): DevelopmentAdapterIdentityRow {
  return {
    id: row.id,
    name: row.name,
    purpose: row.purpose,
    draftJson: row.draftJson,
    publishedRevision: row.publishedRevision,
    ownerUserId: row.ownerUserId,
    visibility: row.visibility,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    archivedAt: row.archivedAt,
  }
}

function removedNameConflict(db: PersistenceDb, error: unknown): boolean {
  if (engineOf(db).classifyError(error) !== 'unique-violation') return false
  const constraint = postgresqlUniqueViolationConstraint(error)
  return constraint === undefined || constraint === REMOVED_CONSTRAINT
}

function removedAclIdentity(db: PersistenceDb): DevelopmentAdapterAclIdentityPersistence {
  const identity: DevelopmentAdapterAclIdentityPersistence = {
    type: 'development_adapter',
    async getRevision(resourceId) {
      const { developmentAdapterDefinitions } = tablesOf(db)
      const rows = await db
        .select({ aclRevision: developmentAdapterDefinitions.aclRevision })
        .from(developmentAdapterDefinitions)
        .where(eq(developmentAdapterDefinitions.id, resourceId))
        .limit(1)
      return rows[0]?.aclRevision ?? 0
    },
    async loadForMutation(
      transaction: PersistenceTx,
      resourceId: string,
    ): Promise<DevelopmentAdapterAclIdentityMutation | undefined> {
      const { developmentAdapterDefinitions } = tablesOf(transaction)
      const row = (
        await transaction
          .select({
            id: developmentAdapterDefinitions.id,
            name: developmentAdapterDefinitions.name,
            ownerUserId: developmentAdapterDefinitions.ownerUserId,
            visibility: developmentAdapterDefinitions.visibility,
            aclRevision: developmentAdapterDefinitions.aclRevision,
          })
          .from(developmentAdapterDefinitions)
          .where(eq(developmentAdapterDefinitions.id, resourceId))
          .limit(1)
      )[0]
      if (row === undefined) return undefined
      const mutation: DevelopmentAdapterAclIdentityMutation = {
        current: row,
        ownerNameIsUnique: true,
        async hasOwnerNameCollision(nextOwnerUserId) {
          const rows = await transaction
            .select({ id: developmentAdapterDefinitions.id })
            .from(developmentAdapterDefinitions)
            .where(
              and(
                eq(developmentAdapterDefinitions.ownerUserId, nextOwnerUserId),
                eq(developmentAdapterDefinitions.name, row.name),
                ne(developmentAdapterDefinitions.id, resourceId),
              ),
            )
            .limit(1)
          return rows[0] !== undefined
        },
        async update(input) {
          const updated = await transaction
            .update(developmentAdapterDefinitions)
            .set({
              ownerUserId: input.ownerUserId,
              visibility: input.visibility,
              aclRevision: input.aclRevision,
              updatedAt: input.updatedAt,
            })
            .where(
              and(
                eq(developmentAdapterDefinitions.id, resourceId),
                eq(developmentAdapterDefinitions.aclRevision, row.aclRevision),
              ),
            )
            .returning({ id: developmentAdapterDefinitions.id })
          return updated.length === 1
        },
      }
      return mutation
    },
  }
  return Object.freeze(identity)
}

/**
 * The one thing these copies no longer share with the removed statements: HEAD listed definitions without an order, and
 * PostgreSQL moved every edited one to the end of the page (RFC-733 implementation gate).
 */
function creationOrder(table: PersistenceTables['developmentAdapterDefinitions']) {
  return [asc(table.createdAt), asc(table.id)]
}

function removedStore(db: PersistenceDb): DevelopmentAdapterStore {
  const session = databaseSessionFor(db)
  return {
    resourceAclIdentity: removedAclIdentity(db),
    async create(input) {
      const id = ulid()
      try {
        const { developmentAdapterDefinitions } = tablesOf(db)
        const rows = await db
          .insert(developmentAdapterDefinitions)
          .values({
            id,
            name: input.name,
            purpose: input.purpose,
            draftJson: input.draftJson,
            publishedRevision: null,
            ownerUserId: input.ownerUserId,
            visibility: 'private',
            aclRevision: 0,
            createdAt: input.now,
            updatedAt: input.now,
            archivedAt: null,
          })
          .returning()
        const row = rows[0]
        if (row === undefined) throw new Error('insert visibility failure')
        return removedIdentityRow(row)
      } catch (error) {
        if (removedNameConflict(db, error)) {
          throw new ConflictError(
            'development-adapter-name-taken',
            `an adapter named '${input.name}' already exists for this owner`,
          )
        }
        throw error
      }
    },
    async getById(id) {
      const { developmentAdapterDefinitions } = tablesOf(db)
      const rows = await db
        .select()
        .from(developmentAdapterDefinitions)
        .where(eq(developmentAdapterDefinitions.id, id))
        .limit(1)
      const row = rows[0]
      return row === undefined ? null : removedIdentityRow(row)
    },
    async list() {
      const { developmentAdapterDefinitions } = tablesOf(db)
      const rows = await db
        .select()
        .from(developmentAdapterDefinitions)
        .orderBy(...creationOrder(developmentAdapterDefinitions))
      return rows.map(removedIdentityRow)
    },
    async updateDraft(input) {
      try {
        const { developmentAdapterDefinitions } = tablesOf(db)
        await db
          .update(developmentAdapterDefinitions)
          .set({
            ...(input.name === undefined ? {} : { name: input.name }),
            draftJson: input.draftJson,
            updatedAt: input.now,
          })
          .where(eq(developmentAdapterDefinitions.id, input.id))
      } catch (error) {
        if (removedNameConflict(db, error)) {
          throw new ConflictError(
            'development-adapter-name-taken',
            `an adapter named '${input.name ?? ''}' already exists for this owner`,
          )
        }
        throw error
      }
    },
    async publish(input) {
      await session.transaction(async (tx) => {
        const { developmentAdapterDefinitionRevisions, developmentAdapterDefinitions } =
          tablesOf(tx)
        await insertOne(tx, developmentAdapterDefinitionRevisions, {
          adapterId: input.id,
          revision: input.revision,
          contentJson: input.contentJson,
          contentDigest: input.contentDigest,
          publishedAt: input.now,
          publishedBy: input.publishedBy,
        })
        await tx
          .update(developmentAdapterDefinitions)
          .set({ publishedRevision: input.revision, updatedAt: input.now })
          .where(eq(developmentAdapterDefinitions.id, input.id))
      })
    },
    async archive(input) {
      const { developmentAdapterDefinitions } = tablesOf(db)
      await db
        .update(developmentAdapterDefinitions)
        .set({ archivedAt: input.now, updatedAt: input.now })
        .where(eq(developmentAdapterDefinitions.id, input.id))
    },
    async getRevision(id, revision) {
      const { developmentAdapterDefinitionRevisions } = tablesOf(db)
      const rows = await db
        .select({
          contentJson: developmentAdapterDefinitionRevisions.contentJson,
          contentDigest: developmentAdapterDefinitionRevisions.contentDigest,
        })
        .from(developmentAdapterDefinitionRevisions)
        .where(
          and(
            eq(developmentAdapterDefinitionRevisions.adapterId, id),
            eq(developmentAdapterDefinitionRevisions.revision, revision),
          ),
        )
        .limit(1)
      return rows[0] ?? null
    },
  }
}

/** The removed tool connection reads (the same statements as the store's three reads). */
function removedToolReads(db: PersistenceDb, grantees: DevelopmentToolGrantees) {
  return {
    async identity(id: string) {
      const { developmentAdapterDefinitions } = tablesOf(db)
      const rows = await db
        .select()
        .from(developmentAdapterDefinitions)
        .where(eq(developmentAdapterDefinitions.id, id))
        .limit(1)
      const row = rows[0]
      return row === undefined ? null : removedIdentityRow(row)
    },
    async identities() {
      const { developmentAdapterDefinitions } = tablesOf(db)
      const rows = await db
        .select()
        .from(developmentAdapterDefinitions)
        .orderBy(...creationOrder(developmentAdapterDefinitions))
      return rows.map(removedIdentityRow)
    },
    async revision(id: string, revision: number) {
      const { developmentAdapterDefinitionRevisions } = tablesOf(db)
      const rows = await db
        .select({
          contentJson: developmentAdapterDefinitionRevisions.contentJson,
          contentDigest: developmentAdapterDefinitionRevisions.contentDigest,
        })
        .from(developmentAdapterDefinitionRevisions)
        .where(
          and(
            eq(developmentAdapterDefinitionRevisions.adapterId, id),
            eq(developmentAdapterDefinitionRevisions.revision, revision),
          ),
        )
        .limit(1)
      return rows[0] ?? null
    },
    async grantedUserIds(id: string) {
      return new Set(await grantees.granteeUserIds('development_adapter', id))
    },
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The comparison: the owner on database 0, the oracle on database 1, the same rows on both.
// ---------------------------------------------------------------------------------------------------------------------

const T0 = 1_700_000_000_000
const ULID_PATTERN = /\b[0-9A-HJKMNP-TV-Z]{26}\b/g

/** JSON with every ULID replaced by its order of first appearance (the ids `create` mints differ between the sides). */
function masked(value: unknown): unknown {
  const seen = new Map<string, string>()
  const text = JSON.stringify(value, (_key, item: unknown) =>
    item instanceof Set
      ? { set: [...(item as Set<unknown>)].sort() }
      : item === undefined
        ? '<undefined>'
        : item,
  )
  return JSON.parse(
    (text ?? '"<undefined>"').replace(ULID_PATTERN, (id) => {
      if (!seen.has(id)) seen.set(id, `<id ${seen.size}>`)
      return seen.get(id)!
    }),
  )
}

function described(error: unknown) {
  const e = error as { readonly constructor?: { readonly name?: string }; readonly code?: unknown }
  return {
    class: e.constructor?.name ?? typeof error,
    code: e.code ?? null,
    message: error instanceof Error ? error.message : String(error),
  }
}

/** Runs `body` on one database: its value or error, every dispatched statement (BEGIN / COMMIT / ROLLBACK and failure codes included) and the rows afterwards. */
async function observed(harness: ProviderDatabaseHarness, body: () => Promise<unknown>) {
  const recording = harness.recordStatements()
  let outcome: unknown
  try {
    outcome = { value: await body() }
  } catch (error) {
    outcome = { error: described(error) }
  } finally {
    recording.stop()
  }
  const statements = recording.dispatched.map((statement) => ({
    sql: statement.sql,
    values: statement.values,
    failedWith: statement.failedWith ?? null,
  }))
  return masked({ outcome, statements, rows: await rowsOf(harness.db) })
}

async function rowsOf(db: PersistenceDb) {
  const { developmentAdapterDefinitions: d, developmentAdapterDefinitionRevisions: r } =
    tablesOf(db)
  return {
    definitions: await db
      .select()
      .from(d)
      .orderBy(asc(d.name), asc(d.ownerUserId), asc(d.createdAt), asc(d.draftJson)),
    revisions: await db
      .select()
      .from(r)
      .orderBy(asc(r.publishedAt), asc(r.contentDigest), asc(r.revision)),
  }
}

/** Four users, three rows (two owners share a name; one has no owner), one published revision and one grant. */
async function seed(db: PersistenceDb) {
  const {
    developmentAdapterDefinitions,
    developmentAdapterDefinitionRevisions,
    resourceGrants,
    users,
  } = tablesOf(db)
  for (const id of ['rfc680-u1', 'rfc680-u2', 'rfc680-u3', 'rfc680-u4'])
    await insertOne(db, users, {
      id,
      username: id,
      displayName: id,
      role: 'user',
      status: 'active',
      forcePasswordChange: false,
      createdAt: T0,
      updatedAt: T0,
    })
  for (const [id, name, ownerUserId, purpose, publishedRevision, archivedAt] of [
    ['rfc680-a', 'alpha', 'rfc680-u1', 'requirement-source', 1, null],
    ['rfc680-b', 'alpha', 'rfc680-u2', 'pipeline-gate', null, T0 + 5],
    ['rfc680-c', 'gamma', null, 'approval-gateway', null, null],
  ] as const)
    await insertOne(db, developmentAdapterDefinitions, {
      id,
      name,
      purpose,
      draftJson: `{"draft":"${id}"}`,
      publishedRevision,
      ownerUserId,
      visibility: 'private',
      aclRevision: 0,
      createdAt: T0,
      updatedAt: T0,
      archivedAt,
    })
  await insertOne(db, developmentAdapterDefinitionRevisions, {
    adapterId: 'rfc680-a',
    revision: 1,
    contentJson: '{"revision":1}',
    contentDigest: 'rfc680-digest-1',
    publishedAt: T0 + 1,
    publishedBy: 'rfc680-u1',
  })
  await insertOne(db, resourceGrants, {
    resourceType: 'development_adapter',
    resourceId: 'rfc680-a',
    userId: 'rfc680-u3',
    level: 'read',
    addedBy: 'rfc680-u1',
    addedAt: T0,
  })
}

describeEachProvider(
  'RFC-680 — the owner runs the removed statements',
  (harness) => {
    const sides = () => {
      const owner = harness.database(0)
      const oracle = harness.database(1)
      return {
        owner,
        oracle,
        ownerStore: createDevelopmentAdapterDefinitionRows(owner.db),
        oracleStore: removedStore(oracle.db),
      }
    }
    const same = async (
      label: string,
      run: (store: DevelopmentAdapterStore, side: ProviderDatabaseHarness) => Promise<unknown>,
    ) => {
      const { owner, oracle, ownerStore, oracleStore } = sides()
      const actual = await observed(owner, () => run(ownerStore, owner))
      const expected = await observed(oracle, () => run(oracleStore, oracle))
      expect([label, actual]).toEqual([label, expected])
      return actual as { readonly outcome: { readonly value?: unknown; readonly error?: unknown } }
    }

    test('create, reads, draft revision, archive and revisions: same statements, results, errors and rows', async () => {
      const { owner, oracle } = sides()
      for (const side of [owner, oracle]) await seed(side.db)
      const created = await same('create', (store) =>
        store.create({
          name: 'delta',
          purpose: 'pipeline-classifier',
          draftJson: '{"draft":"delta"}',
          ownerUserId: 'rfc680-u1',
          now: T0 + 10,
        }),
      )
      expect(created.outcome.value).toMatchObject({ name: 'delta', visibility: 'private' })
      const taken = await same('create: owner + name taken', (store) =>
        store.create({
          name: 'alpha',
          purpose: 'requirement-source',
          draftJson: '{"draft":"again"}',
          ownerUserId: 'rfc680-u1',
          now: T0 + 11,
        }),
      )
      expect(taken.outcome.error).toEqual({
        class: 'ConflictError',
        code: 'development-adapter-name-taken',
        message: "an adapter named 'alpha' already exists for this owner",
      })
      await same('create: no owner, name taken', (store) =>
        store.create({
          name: 'gamma',
          purpose: 'approval-gateway',
          draftJson: '{"draft":"gamma-again"}',
          ownerUserId: null,
          now: T0 + 12,
        }),
      )
      await same('create: same name, other owner', (store) =>
        store.create({
          name: 'alpha',
          purpose: 'requirement-source',
          draftJson: '{"draft":"alpha-u3"}',
          ownerUserId: 'rfc680-u3',
          now: T0 + 13,
        }),
      )
      await same('getById', (store) => store.getById('rfc680-a'))
      await same('getById: missing', (store) => store.getById('rfc680-missing'))
      await same('list (archived rows included, storage order)', (store) => store.list())
      await same('updateDraft: rename', (store) =>
        store.updateDraft({
          id: 'rfc680-a',
          draftJson: '{"draft":"a2"}',
          name: 'alpha-2',
          now: T0 + 20,
        }),
      )
      await same('updateDraft: same name', (store) =>
        store.updateDraft({ id: 'rfc680-a', draftJson: '{"draft":"a3"}', now: T0 + 21 }),
      )
      const ownName = await same('updateDraft: rename to the row’s own name', (store) =>
        store.updateDraft({
          id: 'rfc680-b',
          draftJson: '{"draft":"b2"}',
          name: 'alpha',
          now: T0 + 22,
        }),
      )
      expect(ownName.outcome).toEqual({ value: '<undefined>' })
      const ownerTaken = await same(
        'updateDraft: rename taken by the same owner',
        async (store) => {
          await store.updateDraft({
            id: 'rfc680-a',
            draftJson: '{"draft":"a4"}',
            name: 'alpha',
            now: T0 + 23,
          })
          return await store.updateDraft({
            id: 'rfc680-a',
            draftJson: '{"draft":"a5"}',
            name: 'delta',
            now: T0 + 24,
          })
        },
      )
      expect(ownerTaken.outcome.error).toMatchObject({ code: 'development-adapter-name-taken' })
      await same('updateDraft: missing row', (store) =>
        store.updateDraft({ id: 'rfc680-missing', draftJson: '{}', name: 'zeta', now: T0 + 25 }),
      )
      await same('archive', (store) => store.archive({ id: 'rfc680-c', now: T0 + 30 }))
      await same('archive: missing row', (store) =>
        store.archive({ id: 'rfc680-missing', now: T0 + 31 }),
      )
      await same('getRevision', (store) => store.getRevision('rfc680-a', 1))
      await same('getRevision: missing revision', (store) => store.getRevision('rfc680-a', 2))
      await same('list after the writes', (store) => store.list())
    })

    test('publish: one transaction (insert the revision, then advance), and its rollback', async () => {
      const { owner, oracle } = sides()
      for (const side of [owner, oracle]) await seed(side.db)
      const published = await same('publish', (store) =>
        store.publish({
          id: 'rfc680-a',
          revision: 2,
          contentJson: '{"revision":2}',
          contentDigest: 'rfc680-digest-2',
          publishedBy: null,
          now: T0 + 40,
        }),
      )
      const statements = (published as unknown as { statements: { sql: string }[] }).statements.map(
        (statement) => statement.sql,
      )
      const insertAt = statements.findIndex((sql) =>
        /insert into .*development_adapter_definition_revisions/i.test(sql),
      )
      const advanceAt = statements.findIndex((sql) =>
        /update .*development_adapter_definitions/i.test(sql),
      )
      expect(/^begin\b/i.test(statements[0]!)).toBe(true)
      expect(insertAt).toBeGreaterThan(0)
      expect(advanceAt).toBeGreaterThan(insertAt)
      expect(statements.at(-1)).toMatch(/^commit\b/i)
      // A duplicate revision fails the insert and rolls the transaction back (the identity row unchanged).
      const duplicate = await same('publish: duplicate revision', (store) =>
        store.publish({
          id: 'rfc680-a',
          revision: 2,
          contentJson: '{"revision":"again"}',
          contentDigest: 'rfc680-digest-again',
          publishedBy: 'rfc680-u9',
          now: T0 + 41,
        }),
      )
      expect(
        (duplicate as unknown as { statements: { sql: string }[] }).statements.at(-1)?.sql,
      ).toMatch(/^rollback\b/i)
      await same('publish: missing adapter', (store) =>
        store.publish({
          id: 'rfc680-missing',
          revision: 1,
          contentJson: '{}',
          contentDigest: 'rfc680-digest-missing',
          publishedBy: null,
          now: T0 + 42,
        }),
      )
      await same('getById after publish', (store) => store.getById('rfc680-a'))
    })

    test('the constraint classification: another unique constraint is no name conflict on PostgreSQL, any is on SQLite', async () => {
      const { owner, oracle } = sides()
      for (const side of [owner, oracle]) await seed(side.db)
      for (const side of [owner, oracle])
        await side.executeFixtureDdl(
          'CREATE UNIQUE INDEX rfc680_draft_unique ON development_adapter_definitions (draft_json)',
        )
      try {
        await same('create: another unique constraint', (store) =>
          store.create({
            name: 'epsilon',
            purpose: 'requirement-source',
            draftJson: '{"draft":"rfc680-a"}',
            ownerUserId: 'rfc680-u4',
            now: T0 + 50,
          }),
        )
        await same('updateDraft: another unique constraint, renamed', (store) =>
          store.updateDraft({
            id: 'rfc680-c',
            draftJson: '{"draft":"rfc680-a"}',
            name: 'gamma-2',
            now: T0 + 51,
          }),
        )
        await same('updateDraft: another unique constraint, same name', (store) =>
          store.updateDraft({ id: 'rfc680-c', draftJson: '{"draft":"rfc680-a"}', now: T0 + 52 }),
        )
      } finally {
        for (const side of [owner, oracle])
          await side.executeFixtureDdl('DROP INDEX rfc680_draft_unique')
      }
    })

    test('ACL identity: revision on the root handle; load, collision probe and CAS on the caller’s transaction', async () => {
      const { owner, oracle } = sides()
      for (const side of [owner, oracle]) await seed(side.db)
      await same('getRevision', (store) => store.resourceAclIdentity.getRevision('rfc680-a'))
      await same('getRevision: missing row', (store) =>
        store.resourceAclIdentity.getRevision('rfc680-missing'),
      )
      expect(createDevelopmentAdapterDefinitionRows(owner.db).resourceAclIdentity.type).toBe(
        'development_adapter',
      )
      await same('serializable write: load, probes, CAS current, CAS stale', (store, side) =>
        databaseSessionFor(side.db).serializable(async (tx) => {
          const mutation = await store.resourceAclIdentity.loadForMutation(tx, 'rfc680-a')
          if (mutation === undefined) return 'missing'
          return [
            mutation.current,
            mutation.ownerNameIsUnique,
            await mutation.hasOwnerNameCollision('rfc680-u2'),
            await mutation.hasOwnerNameCollision('rfc680-u3'),
            await mutation.update({
              ownerUserId: 'rfc680-u1',
              visibility: 'public',
              aclRevision: 1,
              updatedAt: T0 + 60,
            }),
            await mutation.update({
              ownerUserId: 'rfc680-u3',
              visibility: 'private',
              aclRevision: 2,
              updatedAt: T0 + 61,
            }),
          ]
        }),
      )
      await same('serializable write: missing row', (store, side) =>
        databaseSessionFor(side.db).serializable(
          async (tx) =>
            (await store.resourceAclIdentity.loadForMutation(tx, 'rfc680-missing')) ?? 'none',
        ),
      )
      // Handles: the load and the probe see the transaction's own uncommitted writes, the revision read does not run in
      // it (PostgreSQL: another connection, the committed value); the CAS rolls back with the caller's transaction.
      await same('handles: reads', (store, side) =>
        databaseSessionFor(side.db).serializable(async (tx) => {
          const { developmentAdapterDefinitions } = tablesOf(tx)
          await tx
            .update(developmentAdapterDefinitions)
            .set({ aclRevision: 5 })
            .where(eq(developmentAdapterDefinitions.id, 'rfc680-a'))
          await tx
            .update(developmentAdapterDefinitions)
            .set({ ownerUserId: 'rfc680-u4', name: 'alpha-2' })
            .where(eq(developmentAdapterDefinitions.id, 'rfc680-c'))
          await tx
            .update(developmentAdapterDefinitions)
            .set({ name: 'alpha-2' })
            .where(eq(developmentAdapterDefinitions.id, 'rfc680-a'))
          const mutation = await store.resourceAclIdentity.loadForMutation(tx, 'rfc680-a')
          const seen = [
            mutation?.current,
            await mutation?.hasOwnerNameCollision('rfc680-u4'),
            await store.resourceAclIdentity.getRevision('rfc680-a'),
          ]
          throw new Error(`rfc680-rollback ${JSON.stringify(seen)}`)
        }),
      )
      await same('handles: the CAS rolls back with the transaction', async (store, side) => {
        await databaseSessionFor(side.db)
          .serializable(async (tx) => {
            const mutation = await store.resourceAclIdentity.loadForMutation(tx, 'rfc680-a')
            await mutation?.update({
              ownerUserId: 'rfc680-u4',
              visibility: 'public',
              aclRevision: 9,
              updatedAt: T0 + 70,
            })
            throw new Error('rfc680-rollback')
          })
          .catch(() => undefined)
        return await store.resourceAclIdentity.getRevision('rfc680-a')
      })
    })

    test('tool connection reads: the port’s three reads issue the removed statements; grantees unchanged', async () => {
      const { owner, oracle } = sides()
      for (const side of [owner, oracle]) await seed(side.db)
      const ownerTools = createDevelopmentToolConnectionStore(
        createDevelopmentAdapterDefinitionRows(owner.db),
        createForeignResourceGrantRows(owner.db),
      )
      const oracleTools = removedToolReads(oracle.db, createForeignResourceGrantRows(oracle.db))
      const both = async (label: string, run: (tools: typeof oracleTools) => Promise<unknown>) => {
        const actual = await observed(owner, () => run(ownerTools as typeof oracleTools))
        const expected = await observed(oracle, () => run(oracleTools))
        expect([label, actual]).toEqual([label, expected])
      }
      await both('identity', (tools) => tools.identity('rfc680-a'))
      await both('identity: missing', (tools) => tools.identity('rfc680-missing'))
      await both('identities', (tools) => tools.identities())
      await both('revision', (tools) => tools.revision('rfc680-a', 1))
      await both('revision: missing', (tools) => tools.revision('rfc680-a', 3))
      await both('grantees', (tools) => tools.grantedUserIds('rfc680-a'))
    })

    test('negative control: the comparison sees a changed statement, an extra statement and a changed error', async () => {
      const { owner, oracle } = sides()
      for (const side of [owner, oracle]) await seed(side.db)
      const listOrdered = async (db: PersistenceDb) => {
        const { developmentAdapterDefinitions } = tablesOf(db)
        return (
          await db
            .select()
            .from(developmentAdapterDefinitions)
            .orderBy(asc(developmentAdapterDefinitions.id))
        ).map(removedIdentityRow)
      }
      const plain = await observed(oracle, () => removedStore(oracle.db).list())
      expect(await observed(owner, () => listOrdered(owner.db))).not.toEqual(plain)
      const inTransaction = await observed(owner, () =>
        databaseSessionFor(owner.db).transaction(async (tx) =>
          removedAclIdentity(tx as PersistenceDb).getRevision('rfc680-a'),
        ),
      )
      expect(inTransaction).not.toEqual(
        await observed(oracle, () => removedAclIdentity(oracle.db).getRevision('rfc680-a')),
      )
      const conflict = await observed(owner, async () => {
        throw new ConflictError(
          'development-adapter-name-taken',
          "an adapter named '' already exists for this owner",
        )
      })
      expect(conflict).not.toEqual(
        await observed(oracle, async () => {
          throw new ConflictError(
            'development-adapter-name-taken',
            "an adapter named 'undefined' already exists for this owner",
          )
        }),
      )
    })
  },
  { databaseCount: 2 },
)
