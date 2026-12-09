// RFC-657 (RFC-294 S17 batch 4) — locks seven cross-context table reads closed.
//
// Memory's two distill stores read collaboration's `docVersions`, `reviewComments` and `taskFeedback`; integration's
// webhook delivery detail read collaboration's `taskCollaborators`; collaboration's committed-event WebSocket projection
// read the platform's `committedEvents`. RFC-657 moves the five distill reads into collaboration
// (`createReviewFeedbackSourceQueries`, typed by the public `ReviewFeedbackSourceQueries`), the membership probe into a
// dependency-free collaboration read (`createTaskMembershipProbe`, bound by bootstrap into integration's
// `WebhookDeliveryTaskMembership`) and the event read into the platform (`listCommittedEventPayloadsSince`). This guard:
//   · keeps the seven (table, file) keys out of the crossing set and out of the module ledger, and the consumer files
//     free of the tables (since RFC-661 the rfc317 gate's INITIAL_DEBT no longer holds their hashes either);
//   · locks the wiring: the new dependencies are required, bootstrap hands the owners' implementations, the stores and
//     the delivery detail delegate, the projection passes the same filter, and integration and collaboration import none
//     of each other;
//   · proves on both providers that each owner read returns what the removed statement returned (inlined below as the
//     oracle), with the same SQL and the same statement count, on rows each filter excludes.
import { readFileSync } from 'node:fs'
import { memoryRealtimeOf } from './helpers/realtimeTopics'
import { resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { and, asc, eq, gte, inArray } from 'drizzle-orm'
import { ulid } from 'ulid'
import { SYSTEM_USER_ID } from '@agent-workflow/shared'
import moduleDebt from './fixtures/rfc395-module-table-ownership-debt.json'
import {
  importEdges,
  packageSrcUnits,
  sourceUnit,
  tableOwnershipCrossings,
  targetModule,
} from './architecture/census'
import {
  horizontalTableReferences,
  referencedPersistenceTables,
} from './architecture/tableOwnership'
import { persistenceSchema } from '@/bootstrap/persistenceSchema'
import {
  createReviewFeedbackSourceQueries,
  createTaskMembershipProbe,
} from '@/modules/collaboration/composition'
import type {
  ComposeMemoryOperationsOptions,
  composeMemoryDistillQueries,
} from '@/modules/memory/composition'
import { DrizzleMemoryDistillReadStore } from '@/modules/memory/infrastructure/memoryDistillReadStore'
import { DrizzleMemoryDistillWorkStore } from '@/modules/memory/infrastructure/memoryDistillWorkStore'
import { composeWebhookDeliveryRuntimeFor } from '@/modules/integration/composition/webhookIngress'
import type { createWebhookDeliveryQueries } from '@/modules/integration/infrastructure/webhookDeliveryQueries'
import { buildActor } from './helpers/auth/actor'
import { createTaskTriggerQueries } from '@/modules/task-execution/composition'
import { listCommittedEventPayloadsSince } from '@/platform/events/committed/committedEventReads'
import { legacyContentRef } from '@/platform/content/contentRef'
import {
  contentRefOf,
  contentRowColumns,
  databaseContentColumnsInTx,
  databaseContentText,
  inlineContentColumns,
} from '@/platform/content/infrastructure/contentStore'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createClarifyAnswerQueries } from '@/modules/collaboration/composition'
import { createNodeOutputQueries, createNodeRunQueries } from '@/modules/task-execution/composition'
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { taskKnowledgeQueriesFor } from './helpers/taskKnowledge'
import { describeEachProvider } from './helpers/eachProvider'
import { nodeRunFixture, taskFixture } from './helpers/model'
import { seedUsers } from './helpers/observationSeed'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = 'packages/backend/src/'
const MODULES = `${SRC}modules/`

const BATCH = [
  ['docVersions', 'memory/infrastructure/memoryDistillReadStore.ts'],
  ['taskFeedback', 'memory/infrastructure/memoryDistillReadStore.ts'],
  ['docVersions', 'memory/infrastructure/memoryDistillWorkStore.ts'],
  ['reviewComments', 'memory/infrastructure/memoryDistillWorkStore.ts'],
  ['taskFeedback', 'memory/infrastructure/memoryDistillWorkStore.ts'],
  ['taskCollaborators', 'integration/infrastructure/webhookDeliveryQueries.ts'],
  ['committedEvents', 'collaboration/infrastructure/collaborationCommittedEventWsProjector.ts'],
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

// Compile-time: every new dependency is required (no optional fallback that would quietly read "no sources" or
// "no membership").
type RequiredArgument<
  Args extends readonly unknown[],
  Prefix extends readonly unknown[],
> = Prefix extends Args ? 'optional' : 'required'
type RequiredKey<T, K extends keyof T> =
  Pick<T, K> extends Required<Pick<T, K>> ? 'required' : 'optional'
type DeliveryArgs = Parameters<typeof createWebhookDeliveryQueries>
type RuntimeArgs = Parameters<typeof composeWebhookDeliveryRuntimeFor>
type DistillQueryArgs = Parameters<typeof composeMemoryDistillQueries>
type ReadStoreArgs = ConstructorParameters<typeof DrizzleMemoryDistillReadStore>
type WorkStoreArgs = ConstructorParameters<typeof DrizzleMemoryDistillWorkStore>

describe('RFC-657 — the seven crossings stay closed', () => {
  test('corpus floor: the scan really reads the backend sources', () => {
    expect(units.length).toBeGreaterThanOrEqual(701)
  })

  test('none of the seven pairs is a live crossing or in the ledger, and the consumers read none of the tables', () => {
    const live = new Set(crossings(units))
    expect(BATCH_KEYS.filter((pair) => live.has(pair))).toEqual([])
    const ledger = new Set(moduleDebt.entries.map(key))
    expect(BATCH_KEYS.filter((pair) => ledger.has(pair))).toEqual([])
    for (const [table, file] of BATCH)
      expect([
        file,
        referencedPersistenceTables(unitAt(`${MODULES}${file}`), persistenceSchema.tables).includes(
          table,
        ),
      ]).toEqual([file, false])
  })

  test('positive control: the owners read their own tables, which the scan sees and does not count', () => {
    const sources = unitAt(`${MODULES}collaboration/infrastructure/reviewFeedbackSourceQueries.ts`)
    expect([...referencedPersistenceTables(sources, persistenceSchema.tables)].sort()).toEqual([
      'docVersions',
      'reviewComments',
      'taskFeedback',
    ])
    const members = unitAt(`${MODULES}collaboration/infrastructure/taskMembershipProbe.ts`)
    expect(referencedPersistenceTables(members, persistenceSchema.tables)).toEqual([
      'taskCollaborators',
    ])
    expect(crossings([sources, members])).toEqual([])
    // The platform read is a horizontal (non-module) reference the rfc317 gate allows file by file.
    const events = unitAt(`${SRC}platform/events/committed/committedEventReads.ts`)
    expect(horizontalTableReferences([events], persistenceSchema.tables)).toEqual([
      {
        table: 'committedEvents',
        owner: 'platform/committed-events',
        file: 'platform/events/committed/committedEventReads.ts',
      },
    ])
  })

  test('negative control: a table re-added to a consumer, or moved verbatim into a sibling, is reported', () => {
    // One scan for the seven and the move (each scan reads the whole corpus; eight of them overran the 15 s budget on a
    // loaded CI runner, run 47626654509): each consumer file gets its batch tables back, one probe per table.
    const byFile = new Map<string, string[]>()
    for (const [table, file] of BATCH) byFile.set(file, [...(byFile.get(file) ?? []), table])
    const mutated = [...byFile].map(([file, tables]) =>
      sourceUnit(
        `${MODULES}${file}`,
        unitAt(`${MODULES}${file}`).text +
          `\nimport { tablesOf as rfc657Tables } from '@/platform/persistence/sessionTables'\n` +
          tables
            .map(
              (table) => `export const rfc657${table} = (db: never) => rfc657Tables(db).${table}\n`,
            )
            .join(''),
      ),
    )
    const replaced = new Set(mutated.map((unit) => unit.path))
    const moved = sourceUnit(
      `${MODULES}memory/infrastructure/memoryDistillSourceStore.ts`,
      "import { tablesOf } from '@/platform/persistence/sessionTables'\n" +
        'export const feedback = (db: never) => tablesOf(db).taskFeedback\n',
    )
    const movedKey = 'taskFeedback|memory/infrastructure/memoryDistillSourceStore.ts'
    const live = new Set(
      crossings([...units.filter((unit) => !replaced.has(unit.path)), ...mutated, moved]),
    )
    expect([...BATCH_KEYS, movedKey].filter((pair) => !live.has(pair))).toEqual([])
    expect(moduleDebt.entries.map(key)).not.toContain(movedKey)
  })
})

describe('RFC-657 — the owners are bound into the consumers', () => {
  test('every new dependency is required', () => {
    const verdicts = [
      ((): RequiredArgument<DeliveryArgs, [DeliveryArgs[0], DeliveryArgs[1]]> => 'required')(),
      ((): RequiredArgument<RuntimeArgs, [RuntimeArgs[0], RuntimeArgs[1]]> => 'required')(),
      ((): RequiredArgument<DistillQueryArgs, [DistillQueryArgs[0], DistillQueryArgs[1]]> =>
        'required')(),
      ((): RequiredArgument<ReadStoreArgs, [ReadStoreArgs[0], ReadStoreArgs[1]]> => 'required')(),
      ((): RequiredKey<ComposeMemoryOperationsOptions, 'reviewFeedbackSources'> => 'required')(),
    ]
    expect(verdicts).toEqual(['required', 'required', 'required', 'required', 'required'])
    // The work store takes the record right after the clarify answers (before the task-execution reads).
    const third: WorkStoreArgs[2] extends { listReviewComments: unknown } ? 'sources' : 'other' =
      'sources'
    expect(third).toBe('sources')
  })

  test('bootstrap hands the owners’ implementations, built on the root db', () => {
    const memory = read(`${SRC}bootstrap/daemonModules/memory.ts`)
    expect(memory).toMatch(
      // RFC-676: memory's assembly also binds the task-gate reads with Collaboration's member task ids subquery.
      /import \{\s*createClarifyAnswerQueries,\s*createReviewFeedbackSourceQueries,\s*taskMembershipSubquery,\s*\} from '@\/modules\/collaboration\/composition'/,
    )
    // Anchored between its neighbours, so the record cannot be swapped for a stand-in behind the real call text.
    expect(memory).toMatch(
      /createTaskGateQueries: bindTaskGateQueries\(taskMembershipSubquery\),\s*\}\),\s*\/\/ RFC-657: [^\n]*\n\s*reviewFeedbackSources: createReviewFeedbackSourceQueries\(input\.db\),\n\s*taskNodeRuns,\n/,
    )
    expect(memory).toMatch(/\| 'clarifyAnswers'\n\s*\| 'reviewFeedbackSources'\n/)
    const integration = read(`${SRC}bootstrap/daemonModules/integration.ts`)
    expect(integration).toContain(
      "import { createTaskMembershipProbe } from '@/modules/collaboration/composition'",
    )
    expect(integration).toMatch(
      /const webhookDeliveryRuntime = composeWebhookDeliveryRuntimeFor\(\s*input\.db,\s*taskTriggers,\s*createTaskMembershipProbe\(input\.db\),\s*\)\n\s*return Object\.freeze\(\{/,
    )
  })

  test('memory’s composition and stores delegate to the record they are given', () => {
    const composition = read(`${MODULES}memory/composition.ts`)
    expect(composition).toMatch(
      /new DrizzleMemoryDistillReadStore\(db, clarifyAnswers, reviewFeedbackSources\)/,
    )
    expect(composition).toMatch(
      /readStore: new DrizzleMemoryDistillReadStore\(\s*input\.db,\s*input\.clarifyAnswers,\s*input\.reviewFeedbackSources,\s*\)/,
    )
    expect(composition).toMatch(
      /workStore: new DrizzleMemoryDistillWorkStore\(\s*input\.db,\s*input\.clarifyAnswers,\s*input\.reviewFeedbackSources,/,
    )
    const readStore = read(`${MODULES}memory/infrastructure/memoryDistillReadStore.ts`)
    for (const line of [
      'private readonly reviewFeedbackSources: ReviewFeedbackSourceQueries,',
      'return this.reviewFeedbackSources.listReviewDocuments(ids)',
      'return this.reviewFeedbackSources.listFeedback(ids)',
    ])
      expect([line, readStore.includes(line)]).toEqual([line, true])
    const workStore = read(`${MODULES}memory/infrastructure/memoryDistillWorkStore.ts`)
    for (const line of [
      'private readonly reviewFeedbackSources: ReviewFeedbackSourceQueries,',
      'return this.reviewFeedbackSources.listReviewSources(ids)',
      'return this.reviewFeedbackSources.listReviewComments(ids)',
      'return this.reviewFeedbackSources.listFeedbackSources(ids)',
    ])
      expect([line, workStore.includes(line)]).toEqual([line, true])
  })

  test('the delivery detail and the projection read through the owner', () => {
    const ingress = read(`${MODULES}integration/composition/webhookIngress.ts`)
    expect(ingress).toContain('queries: createWebhookDeliveryQueries(db, taskTriggers, members),')
    const delivery = read(`${MODULES}integration/infrastructure/webhookDeliveryQueries.ts`)
    expect(delivery).toMatch(
      /actor\.permissions\.has\('tasks:read:all'\) \|\| actor\.user\.id === SYSTEM_USER_ID\s*\?\s*new Set\(taskIds\)\s*:\s*new Set\(\s*taskIds\.length === 0 \? \[\] : await members\.memberTaskIds\(actor\.user\.id, taskIds\),?\s*\)/,
    )
    const projector = read(
      `${MODULES}collaboration/infrastructure/collaborationCommittedEventWsProjector.ts`,
    )
    expect(projector).toMatch(
      /const dispatchEvents = await listCommittedEventPayloadsSince\(db, \{\s*producer: 'collaboration',\s*family: 'questions',\s*eventType: 'collaboration\.question-dispatch-committed\.v1',\s*occurredAtFrom: Date\.parse\(event\.occurredAt\),\s*limit: 256,\s*\}\)\n\s*for \(const stored of dispatchEvents\) \{/,
    )
  })

  test('integration and collaboration import none of each other; memory takes collaboration’s public only', () => {
    const contextOf = (path: string) =>
      /^packages\/backend\/src\/modules\/([^/]+)\//.exec(path)?.[1]
    const forbidden: Readonly<Record<string, ReadonlySet<string>>> = {
      integration: new Set(['collaboration']),
      collaboration: new Set(['integration', 'memory']),
    }
    const scanned = units.filter((unit) => forbidden[contextOf(unit.path) ?? ''] !== undefined)
    expect(scanned.length).toBeGreaterThanOrEqual(300)
    expect(
      scanned.flatMap((unit) =>
        importEdges(unit)
          .filter((edge) => {
            const target = targetModule(edge)
            return target !== null && forbidden[contextOf(unit.path)!]!.has(target.context)
          })
          .map((edge) => `${unit.path} -> ${edge.specifier}`),
      ),
    ).toEqual([])
    const memory = units.filter((unit) => contextOf(unit.path) === 'memory')
    expect(
      memory.flatMap((unit) =>
        importEdges(unit)
          .filter((edge) => targetModule(edge)?.context === 'collaboration')
          .filter((edge) => !edge.specifier.startsWith('@/modules/collaboration/public/'))
          .map((edge) => `${unit.path} -> ${edge.specifier}`),
      ),
    ).toEqual([])
  })
})

const NOW = 1_700_000_000_000

async function seedTask(db: PersistenceDb, ownerUserId: string) {
  const id = `t_${ulid()}`
  await taskFixture(db, {
    id,
    workflowId: 'workflow',
    workflowSnapshot: '{}',
    repoPath: '/repo',
    worktreePath: `/worktree/${id}`,
    baseBranch: 'main',
    branch: id,
    status: 'running',
    inputs: '{}',
    startedAt: 1,
    ownerUserId,
  })
  return id
}

async function seedDocument(
  db: PersistenceDb,
  input: {
    readonly id: string
    readonly taskId: string
    readonly decision: 'pending' | 'approved' | 'rejected'
    readonly versionIndex: number
    readonly content: ReturnType<typeof contentRowColumns>
  },
) {
  await nodeRunFixture(db, {
    id: `run-${input.id}`,
    taskId: input.taskId,
    nodeId: `review-${input.id}`,
    status: 'done',
    retryIndex: 0,
    startedAt: 1,
  })
  const { docVersions } = tablesOf(db)
  await insertOne(db, docVersions, {
    id: input.id,
    taskId: input.taskId,
    reviewNodeId: `review-${input.id}`,
    reviewNodeRunId: `run-${input.id}`,
    sourceNodeId: 'agent-1',
    sourcePortName: 'result',
    versionIndex: input.versionIndex,
    reviewIteration: 0,
    ...input.content,
    decision: input.decision,
    createdAt: NOW,
  })
}

async function seedComment(
  db: PersistenceDb,
  input: {
    readonly docVersionId: string
    readonly paragraph: number
    readonly offset: number
    readonly body: string
  },
) {
  const id = `rc_${ulid()}`
  await databaseSessionFor(db).transaction(async (tx) => {
    const { reviewComments } = tablesOf(tx)
    await insertOne(tx, reviewComments, {
      id,
      docVersionId: input.docVersionId,
      anchorSectionPath: '',
      anchorParagraphIdx: input.paragraph,
      anchorOffsetStart: input.offset,
      anchorOffsetEnd: input.offset + 1,
      selectedText: `sel-${input.paragraph}-${input.offset}`,
      contextBefore: '',
      contextAfter: '',
      occurrenceIndex: 0,
      // Bodies above the inline limit are stored as database bytes (two more reads each).
      ...(await databaseContentColumnsInTx(tx, 'review-comment', id, Buffer.from(input.body))),
      author: 'u-reviewer',
      createdAt: NOW,
    })
  })
}

async function seedFeedback(db: PersistenceDb, id: string, taskId: string, createdAt: number) {
  const { taskFeedback } = tablesOf(db)
  await insertOne(db, taskFeedback, {
    id,
    taskId,
    authorUserId: null,
    bodyMd: `feedback ${id}`,
    createdAt,
    distilled: 0,
    distillJobId: null,
  })
}

const byId = (rows: unknown): unknown[] =>
  [...(rows as readonly { readonly id: string }[])].sort((a, b) => a.id.localeCompare(b.id))

async function seedCommittedEvent(
  db: PersistenceDb,
  input: {
    readonly id: string
    readonly producer: 'collaboration' | 'task-execution'
    readonly family: 'questions' | 'clarify'
    readonly eventType: string
    readonly occurredAt: number
    readonly createdAt: number
  },
) {
  const { committedEvents } = tablesOf(db)
  await insertOne(db, committedEvents, {
    id: input.id,
    eventGroupId: `eg-${input.id}`,
    eventGroupOrdinal: 0,
    producer: input.producer,
    family: input.family,
    eventType: input.eventType,
    schemaVersion: 1,
    aggregateKind: 'question-gate',
    aggregateId: `gate-${input.id}`,
    aggregateSeq: 1,
    operationRef: `op-${input.id}`,
    correlationRef: null,
    causationRef: null,
    occurredAt: input.occurredAt,
    payloadJson: JSON.stringify({ id: input.id }),
    payloadDigest: 'd'.repeat(64),
    deliveryMode: 'dispatchable',
    producerEpoch: 1,
    createdAt: input.createdAt,
  })
}

describeEachProvider(
  'RFC-657 — the owner reads return what the removed statements returned',
  (harness) => {
    test('review documents, comments and feedback: same rows, same SQL, same statement count', async () => {
      const db = harness.db
      await seedUsers(db, [{ id: 'u-owner', role: 'user' }], NOW)
      const taskA = await seedTask(db, 'u-owner')
      const taskB = await seedTask(db, 'u-owner')
      // A review body path, a `review-body` codec, an inline document (its reference is `doc-content:<id>`), and a
      // document on another task that is not asked for.
      await seedDocument(db, {
        id: 'dv-path',
        taskId: taskA,
        decision: 'approved',
        versionIndex: 2,
        content: contentRowColumns(legacyContentRef('review-body-path', 'local-file', 'docs/a.md')),
      })
      await seedDocument(db, {
        id: 'dv-body',
        taskId: taskA,
        decision: 'rejected',
        versionIndex: 1,
        content: contentRowColumns(legacyContentRef('review-body', 'local-file', 'docs/b.md')),
      })
      await seedDocument(db, {
        id: 'dv-inline',
        taskId: taskB,
        decision: 'pending',
        versionIndex: 3,
        content: inlineContentColumns(Buffer.from('inline document'), 'text/markdown'),
      })
      await seedDocument(db, {
        id: 'dv-other',
        taskId: taskB,
        decision: 'approved',
        versionIndex: 1,
        content: inlineContentColumns(Buffer.from('not asked for'), 'text/markdown'),
      })
      const large = 'x'.repeat(70 * 1024)
      // Seeded out of order: the read sorts by anchor paragraph, then anchor offset.
      await seedComment(db, { docVersionId: 'dv-path', paragraph: 2, offset: 0, body: 'third' })
      await seedComment(db, { docVersionId: 'dv-inline', paragraph: 0, offset: 7, body: large })
      await seedComment(db, { docVersionId: 'dv-path', paragraph: 0, offset: 3, body: 'first' })
      await seedComment(db, { docVersionId: 'dv-other', paragraph: 0, offset: 0, body: 'excluded' })
      await seedFeedback(db, 'fb-a', taskA, 5)
      await seedFeedback(db, 'fb-b', taskB, 6)
      await seedFeedback(db, 'fb-other', taskB, 7)

      const documentIds = ['dv-path', 'dv-body', 'dv-inline', 'dv-missing']
      const feedbackIds = ['fb-a', 'fb-b', 'fb-missing']
      const { docVersions, reviewComments, taskFeedback } = tablesOf(db)
      // The removed statements (memoryDistillReadStore.ts / memoryDistillWorkStore.ts at 624ed4885), verbatim.
      const oracle = {
        listReviewDocuments: (ids: readonly string[]) =>
          db
            .select({
              id: docVersions.id,
              taskId: docVersions.taskId,
              decision: docVersions.decision,
              versionIndex: docVersions.versionIndex,
            })
            .from(docVersions)
            .where(inArray(docVersions.id, [...ids])),
        listReviewSources: (ids: readonly string[]) =>
          db
            .select({
              id: docVersions.id,
              taskId: docVersions.taskId,
              reviewNodeId: docVersions.reviewNodeId,
              decision: docVersions.decision,
              contentRefJson: docVersions.contentRefJson,
              contentInlineBytes: docVersions.contentInlineBytes,
            })
            .from(docVersions)
            .where(inArray(docVersions.id, [...ids]))
            .then((rows) =>
              rows.map((row) => {
                const ref = contentRefOf(row)
                return {
                  id: row.id,
                  taskId: row.taskId,
                  reviewNodeId: row.reviewNodeId,
                  decision: row.decision,
                  bodyPath:
                    ref.kind === 'local-file' &&
                    ['review-body', 'review-body-path'].includes(ref.location.codec) &&
                    typeof ref.location.value === 'string'
                      ? ref.location.value
                      : `doc-content:${row.id}`,
                }
              }),
            ),
        listReviewComments: (ids: readonly string[]) =>
          db
            .select({
              docVersionId: reviewComments.docVersionId,
              contentRefJson: reviewComments.contentRefJson,
              contentInlineBytes: reviewComments.contentInlineBytes,
              anchorParagraphIdx: reviewComments.anchorParagraphIdx,
              selectedText: reviewComments.selectedText,
            })
            .from(reviewComments)
            .where(inArray(reviewComments.docVersionId, [...ids]))
            .orderBy(asc(reviewComments.anchorParagraphIdx), asc(reviewComments.anchorOffsetStart))
            .then((rows) =>
              Promise.all(
                rows.map(async (row) => ({
                  docVersionId: row.docVersionId,
                  body: await databaseContentText(db, row),
                  anchorParagraphIdx: row.anchorParagraphIdx,
                  selectedText: row.selectedText,
                })),
              ),
            ),
        listFeedback: (ids: readonly string[]) =>
          db
            .select({
              id: taskFeedback.id,
              taskId: taskFeedback.taskId,
              bodyMd: taskFeedback.bodyMd,
            })
            .from(taskFeedback)
            .where(inArray(taskFeedback.id, [...ids])),
        listFeedbackSources: (ids: readonly string[]) =>
          db
            .select({
              id: taskFeedback.id,
              taskId: taskFeedback.taskId,
              bodyMd: taskFeedback.bodyMd,
              createdAt: taskFeedback.createdAt,
            })
            .from(taskFeedback)
            .where(inArray(taskFeedback.id, [...ids])),
      }
      const owner = createReviewFeedbackSourceQueries(db)
      const sides = async (run: (side: typeof oracle) => Promise<unknown>) => {
        const out: { value: unknown; sql: string[]; selects: number }[] = []
        for (const side of [oracle, owner as unknown as typeof oracle]) {
          const recording = harness.recordStatements()
          try {
            const value = await run(side)
            out.push({
              value,
              sql: recording.selects().map((statement) => statement.sql),
              selects: recording.selects().length,
            })
          } finally {
            recording.stop()
          }
        }
        expect(out[1]).toEqual(out[0]!)
        return out[1]!
      }

      const documents = await sides((side) => side.listReviewDocuments(documentIds))
      expect(byId(documents.value)).toEqual([
        { id: 'dv-body', taskId: taskA, decision: 'rejected', versionIndex: 1 },
        { id: 'dv-inline', taskId: taskB, decision: 'pending', versionIndex: 3 },
        { id: 'dv-path', taskId: taskA, decision: 'approved', versionIndex: 2 },
      ])
      expect(documents.selects).toBe(1)
      const sources = await sides((side) => side.listReviewSources(documentIds))
      expect(byId(sources.value)).toEqual([
        {
          id: 'dv-body',
          taskId: taskA,
          reviewNodeId: 'review-dv-body',
          decision: 'rejected',
          bodyPath: 'docs/b.md',
        },
        {
          id: 'dv-inline',
          taskId: taskB,
          reviewNodeId: 'review-dv-inline',
          decision: 'pending',
          bodyPath: 'doc-content:dv-inline',
        },
        {
          id: 'dv-path',
          taskId: taskA,
          reviewNodeId: 'review-dv-path',
          decision: 'approved',
          bodyPath: 'docs/a.md',
        },
      ])
      expect(sources.selects).toBe(1)
      const comments = await sides((side) => side.listReviewComments(documentIds))
      expect(comments.value).toEqual([
        { docVersionId: 'dv-path', body: 'first', anchorParagraphIdx: 0, selectedText: 'sel-0-3' },
        { docVersionId: 'dv-inline', body: large, anchorParagraphIdx: 0, selectedText: 'sel-0-7' },
        { docVersionId: 'dv-path', body: 'third', anchorParagraphIdx: 2, selectedText: 'sel-2-0' },
      ])
      // The comments, then the catalog row and the bytes of the one stored as database bytes.
      expect(comments.selects).toBe(3)
      const feedback = await sides((side) => side.listFeedback(feedbackIds))
      expect(byId(feedback.value)).toEqual([
        { id: 'fb-a', taskId: taskA, bodyMd: 'feedback fb-a' },
        { id: 'fb-b', taskId: taskB, bodyMd: 'feedback fb-b' },
      ])
      const feedbackSources = await sides((side) => side.listFeedbackSources(feedbackIds))
      expect(byId(feedbackSources.value)).toEqual([
        { id: 'fb-a', taskId: taskA, bodyMd: 'feedback fb-a', createdAt: 5 },
        { id: 'fb-b', taskId: taskB, bodyMd: 'feedback fb-b', createdAt: 6 },
      ])
      // Empty input reads nothing.
      for (const run of [
        () => owner.listReviewDocuments([]),
        () => owner.listReviewSources([]),
        () => owner.listReviewComments([]),
        () => owner.listFeedback([]),
        () => owner.listFeedbackSources([]),
      ]) {
        const recording = harness.recordStatements()
        try {
          expect(await run()).toEqual([])
          expect(recording.statements).toHaveLength(0)
        } finally {
          recording.stop()
        }
      }

      // Through memory's composed read path and its work store (the shapes the distillation consumes).
      const readStore = new DrizzleMemoryDistillReadStore(
        db,
        createClarifyAnswerQueries(db, taskExecutionParticipants),
        owner,
      )
      expect(byId(await readStore.listReviewSources(documentIds))).toEqual(byId(documents.value))
      expect(byId(await readStore.listFeedbackSources(feedbackIds))).toEqual(byId(feedback.value))
      const workStore = new DrizzleMemoryDistillWorkStore(
        db,
        createClarifyAnswerQueries(db, taskExecutionParticipants),
        owner,
        createNodeRunQueries(db),
        createNodeOutputQueries(db),
        taskKnowledgeQueriesFor(db),
        memoryRealtimeOf(),
      )
      expect(byId(await workStore.listReviewSources(documentIds))).toEqual(byId(sources.value))
      expect((await workStore.listReviewComments(documentIds)) as unknown).toEqual(comments.value)
      expect(byId(await workStore.listFeedbackSources(feedbackIds))).toEqual(
        byId(feedbackSources.value),
      )
    })

    test('membership probe and the delivery detail: same task ids, same visible and hidden targets', async () => {
      const db = harness.db
      await seedUsers(
        db,
        [
          { id: 'u-owner', role: 'user' },
          { id: 'u-operator', role: 'user' },
          { id: 'u-other', role: 'user' },
        ],
        NOW,
      )
      const owned = await seedTask(db, 'u-operator')
      const collaborator = await seedTask(db, 'u-owner')
      const observer = await seedTask(db, 'u-owner')
      const twoRoles = await seedTask(db, 'u-owner')
      const stranger = await seedTask(db, 'u-owner')
      const otherMember = await seedTask(db, 'u-owner')
      const { taskCollaborators, webhookMrControlEffects, webhookMrControlTargets } = tablesOf(db)
      for (const [taskId, userId, role] of [
        [collaborator, 'u-operator', 'collaborator'],
        [observer, 'u-operator', 'observer'],
        [twoRoles, 'u-operator', 'collaborator'],
        [twoRoles, 'u-operator', 'owner'],
        [otherMember, 'u-other', 'collaborator'],
      ] as const)
        await insertOne(db, taskCollaborators, {
          taskId,
          userId,
          role,
          addedBy: 'u-owner',
          addedAt: NOW,
        })
      const probe = [collaborator, observer, twoRoles, stranger, otherMember, 't-missing']
      // The removed statement (webhookDeliveryQueries.ts at 624ed4885), verbatim.
      const oracle = (userId: string, taskIds: string[]) =>
        db
          .select({ taskId: taskCollaborators.taskId })
          .from(taskCollaborators)
          .where(
            and(inArray(taskCollaborators.taskId, taskIds), eq(taskCollaborators.userId, userId)),
          )
          .then((rows) => rows.map((row) => row.taskId))
      const facts = createTaskMembershipProbe(db)
      const sides: { ids: readonly string[]; sql: string[] }[] = []
      for (const run of [
        () => oracle('u-operator', probe),
        () => facts.memberTaskIds('u-operator', probe),
      ]) {
        const recording = harness.recordStatements()
        try {
          sides.push({
            ids: [...(await run())].sort(),
            sql: recording.selects().map((statement) => statement.sql),
          })
        } finally {
          recording.stop()
        }
      }
      expect(sides[1]).toEqual(sides[0]!)
      // Any role counts; a second role of the same task is a second id.
      expect(sides[1]!.ids).toEqual([collaborator, observer, twoRoles, twoRoles].sort())
      // The probe's own empty-input check runs no statement either (implementation gate, RFC-657 §8).
      const emptyProbe = harness.recordStatements()
      try {
        expect(await facts.memberTaskIds('u-operator', [])).toEqual([])
        expect(emptyProbe.statements).toHaveLength(0)
      } finally {
        emptyProbe.stop()
      }

      const effectId = `effect_${ulid()}`
      await insertOne(db, webhookMrControlEffects, {
        id: effectId,
        deliveryId: 'dl-rfc657',
        endpointId: 'ep-rfc657',
        streamKey: 'gitlab:77:9',
        binding: 'binding-1',
        revision: 2,
        observedEventType: 'mr_closed',
        kind: 'fence-closed',
        status: 'succeeded',
        nextAttemptAt: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      const targets = [owned, collaborator, observer, twoRoles, stranger, otherMember, 't-missing']
      for (const taskId of targets)
        await insertOne(db, webhookMrControlTargets, {
          effectId,
          taskId,
          priorStatus: 'running',
          fenceOutcome: 'fenced-closed',
          cancelOutcome: 'canceled',
          releaseOutcome: 'released',
          updatedAt: 1,
        })
      const runtime = composeWebhookDeliveryRuntimeFor(
        db,
        createTaskTriggerQueries(db),
        createTaskMembershipProbe(db),
      )
      const actor = (id: string, role: 'admin' | 'user' = 'user') =>
        buildActor({
          user: { id, username: id, displayName: id, role, status: 'active' },
          source: 'session',
        })
      const visible = async (who: ReturnType<typeof actor>, statements: number) => {
        const recording = harness.recordStatements()
        try {
          const detail = await runtime.queries.terminalControl('dl-rfc657', who)
          // effect, targets, task workspaces, and the membership probe only for an ordinary operator.
          expect(recording.selects()).toHaveLength(statements)
          return {
            total: detail?.totalTargetCount,
            hidden: detail?.hiddenTargetCount,
            ids: [...(detail?.targets.map((target) => target.taskId) ?? [])].sort(),
          }
        } finally {
          recording.stop()
        }
      }
      expect(await visible(actor('u-operator'), 4)).toEqual({
        total: 7,
        hidden: 3,
        ids: [owned, collaborator, observer, twoRoles].sort(),
      })
      expect(await visible(actor('u-other'), 4)).toEqual({
        total: 7,
        hidden: 6,
        ids: [otherMember],
      })
      expect(await visible(actor('u-admin', 'admin'), 3)).toEqual({
        total: 7,
        hidden: 1,
        ids: [owned, collaborator, observer, twoRoles, stranger, otherMember].sort(),
      })
      expect((await visible(actor(SYSTEM_USER_ID), 3)).hidden).toBe(1)
    })

    test('committed events: same payloads in the same order, same SQL', async () => {
      const db = harness.db
      const type = 'collaboration.question-dispatch-committed.v1'
      // Matching rows (out of insertion order; the read sorts by occurred, then created) and one row each filter
      // excludes: earlier, another producer, another family, another type.
      for (const row of [
        { id: 'e-late', occurredAt: 3_000, createdAt: 3_000 },
        { id: 'e-tie-2', occurredAt: 2_000, createdAt: 2_002 },
        { id: 'e-tie-1', occurredAt: 2_000, createdAt: 2_001 },
        { id: 'e-from', occurredAt: 1_000, createdAt: 1_500 },
      ])
        await seedCommittedEvent(db, {
          ...row,
          producer: 'collaboration',
          family: 'questions',
          eventType: type,
        })
      await seedCommittedEvent(db, {
        id: 'x-earlier',
        producer: 'collaboration',
        family: 'questions',
        eventType: type,
        occurredAt: 999,
        createdAt: 999,
      })
      await seedCommittedEvent(db, {
        id: 'x-producer',
        producer: 'task-execution',
        family: 'questions',
        eventType: type,
        occurredAt: 1_100,
        createdAt: 1_100,
      })
      await seedCommittedEvent(db, {
        id: 'x-family',
        producer: 'collaboration',
        family: 'clarify',
        eventType: type,
        occurredAt: 1_200,
        createdAt: 1_200,
      })
      await seedCommittedEvent(db, {
        id: 'x-type',
        producer: 'collaboration',
        family: 'questions',
        eventType: 'collaboration.human-gate-opened.v1',
        occurredAt: 1_300,
        createdAt: 1_300,
      })
      const { committedEvents } = tablesOf(db)
      // The removed statement (collaborationCommittedEventWsProjector.ts at 624ed4885), verbatim but for the limit.
      const oracle = (from: number, limit: number) =>
        db
          .select({ payloadJson: committedEvents.payloadJson })
          .from(committedEvents)
          .where(
            and(
              eq(committedEvents.producer, 'collaboration'),
              eq(committedEvents.family, 'questions'),
              eq(committedEvents.eventType, type),
              gte(committedEvents.occurredAt, from),
            ),
          )
          .orderBy(asc(committedEvents.occurredAt), asc(committedEvents.createdAt))
          .limit(limit)
      const platform = (from: number, limit: number) =>
        listCommittedEventPayloadsSince(db, {
          producer: 'collaboration',
          family: 'questions',
          eventType: type,
          occurredAtFrom: from,
          limit,
        })
      const ids = (rows: readonly { readonly payloadJson: string }[]) =>
        rows.map((row) => (JSON.parse(row.payloadJson) as { id: string }).id)
      for (const [from, limit, expected] of [
        [1_000, 256, ['e-from', 'e-tie-1', 'e-tie-2', 'e-late']],
        [1_000, 2, ['e-from', 'e-tie-1']],
        [2_000, 256, ['e-tie-1', 'e-tie-2', 'e-late']],
        [3_001, 256, []],
      ] as const) {
        const sql: string[][] = []
        const results: string[][] = []
        for (const run of [() => oracle(from, limit), () => platform(from, limit)]) {
          const recording = harness.recordStatements()
          try {
            results.push(ids(await run()))
            sql.push(recording.selects().map((statement) => statement.sql))
          } finally {
            recording.stop()
          }
        }
        expect(results).toEqual([[...expected], [...expected]])
        expect(sql[1]).toEqual(sql[0]!)
        expect(sql[1]).toHaveLength(1)
      }
    })
  },
)
