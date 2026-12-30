// RFC-746 D — an installation on SQLite as an earlier version left it: a NUL stands wherever that version stored what an
// agent, a person or another program had written.
//
// Whatever the program has yet to go on with is made by the program itself, around a stand-in, because today it cleans such a
// text. The old text takes the place of the stand-in afterwards, and the digests over it are made as the old version made
// them. The other rows are made up. They fill the columns that PostgreSQL reads as JSON, a plain text column, and a table
// whose key holds the text, with more rows than the copy takes at a time.
import type { Database } from 'bun:sqlite'
import { writeFileSync } from 'node:fs'
import { eq } from 'drizzle-orm'

import { getLogicalSchemaContract } from '@/bootstrap/persistenceSchema'
import { canonicalHumanGateValueJson } from '@/modules/collaboration/domain/canonicalGateRequest'
import { sha256Hex } from '@/platform/contracts/hash'
import { appendCommittedEvent } from '@/platform/events/committed/append'
import { committedEventGroupId } from '@/platform/events/committed/types'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { UnstorableTextRow } from '@/platform/persistence/unstorableText'

import { sqliteSourceHome } from './archiveMemberFixtures'
import { contractRow, contractTable, insertAsItIs } from './contractRows'
import { databaseFileOf } from './moveCoordinator'
import { OLD_TEXT, operationWith, STAND_IN, withText } from './oldGateOperations'
import { PARSED_JSON_COLUMNS } from './parsedJsonColumns'
import {
  answerAndStop,
  askNode,
  NOW,
  prepareClarifyOpening,
  seedRunningTask,
  type RunningTask,
  type WaitingAnswer,
} from './waitingGates'

/** In a JSON text the NUL is an escape. PostgreSQL refuses it there, and just so the escape of half an emoji. */
const OLD_JSON = '{"text":"a\\u0000b \\ud83d"}'

/** An event with this text in it that somebody waits for. The same one appended again is the event that is there. */
export async function appendEvent(db: PersistenceDb, name: string, text: string): Promise<string> {
  const { eventRef } = await databaseSessionFor(db).transaction((tx) =>
    appendCommittedEvent(tx, {
      producer: 'collaboration',
      family: 'review',
      type: 'fixture.changed.v1',
      aggregate: { kind: 'review-round', id: `round-${name}` },
      eventGroupId: committedEventGroupId('collaboration', `operation-${name}`),
      eventGroupOrdinal: 0,
      operationRef: `operation-${name}`,
      occurredAt: NOW,
      payload: { value: text },
      consumers: [{ id: 'event-center.fixture', deliveryClass: 'critical' }],
    }),
  )
  if (eventRef === null) throw new Error('nobody waits for this event')
  return eventRef.eventId
}

export interface OldInstallation {
  /** Every row PostgreSQL refuses, found by looking at each value for itself. */
  readonly refused: readonly UnstorableTextRow[]
  /** Questions of an agent that nobody was asked yet. */
  readonly opening: RunningTask & { readonly operationId: string }
  /** A question a person wrote for a node; the task has not stopped for it yet. */
  readonly question: { readonly taskId: string; readonly operationId: string }
  /** An answer of a person that nothing went on with yet. */
  readonly answer: WaitingAnswer
  /** Two events nobody took yet. The digest of one is a SHA-256, that of the other is its text in hex: an upgrade wrote it. */
  readonly events: { readonly hashed: string; readonly inHex: string }
  /** The rows of one task in a table whose key holds the text. */
  readonly shards: { readonly taskId: string; readonly keys: readonly string[] }
}

export async function writeOldInstallation(appHome: string): Promise<OldInstallation> {
  const db = sqliteSourceHome(appHome)
  const sqlite = db.$client
  try {
    const asking = await seedRunningTask(db, STAND_IN)
    const { operation } = await prepareClarifyOpening(db, asking, STAND_IN)
    const { taskId: askedTaskId } = await seedRunningTask(db)
    const { operationId } = await askNode(db, askedTaskId, STAND_IN)
    const answer = await answerAndStop(db, STAND_IN)
    const events = {
      hashed: await appendEvent(db, 'hashed', STAND_IN),
      inHex: await appendEvent(db, 'in-hex', STAND_IN),
    }
    await ageGateOperations(db)
    await ageEvents(db, events.inHex)
    ageColumns(sqlite)

    const { taskId } = await seedRunningTask(db)
    insertMadeUpRows(sqlite, taskId)
    const keys = Array.from({ length: 300 }, (_, number) =>
      // A NUL sorts before every letter: the first 250 keys all hold one, and rows with one are left after them.
      number < 260 ? `${OLD_TEXT}${String(number).padStart(3, '0')}` : `aa${number}`,
    )
    const directives = contractTable('task_node_clarify_directives')
    for (const [number, key] of keys.entries())
      insertAsItIs(
        sqlite,
        directives,
        contractRow(directives, number, {
          task_id: taskId,
          node_id: 'fan-out',
          shard_key: key,
          directive: 'continue',
        }),
      )

    writeFileSync(databaseFileOf(appHome), sqlite.serialize())
    return {
      refused: refusedRows(sqlite),
      opening: { ...asking, operationId: operation.id },
      question: { taskId: askedTaskId, operationId },
      answer,
      events,
      shards: { taskId, keys },
    }
  } finally {
    sqlite.close()
  }
}

async function ageGateOperations(db: PersistenceDb): Promise<void> {
  const { collaborationGateOperations } = tablesOf(db)
  for (const stored of await db.select().from(collaborationGateOperations)) {
    if (!stored.manifestJson.includes(STAND_IN)) continue
    const { manifestJson, requestHash } = operationWith(stored, OLD_TEXT)
    await db
      .update(collaborationGateOperations)
      .set({ manifestJson, requestHash })
      .where(eq(collaborationGateOperations.id, stored.id))
  }
}

async function ageEvents(db: PersistenceDb, inHex: string): Promise<void> {
  const { committedEvents } = tablesOf(db)
  for (const { id, payloadJson: around } of await db.select().from(committedEvents)) {
    if (!around.includes(STAND_IN)) continue
    const payloadJson = withText(around, OLD_TEXT)
    const payloadDigest =
      id === inHex
        ? `canonical-hex-v1:${Buffer.from(payloadJson).toString('hex')}`
        : sha256Hex(payloadJson)
    await db
      .update(committedEvents)
      .set({ payloadJson, payloadDigest })
      .where(eq(committedEvents.id, id))
  }
}

/** Every other column. The text goes in as bytes: the database client replaces a NUL in a text it is given. */
function ageColumns(sqlite: Database): void {
  const text = Buffer.from(OLD_TEXT)
  const escaped = Buffer.from(withText(STAND_IN, OLD_TEXT))
  for (const { sourceTable, columns } of getLogicalSchemaContract().tables)
    for (const { name, logicalCodec } of columns) {
      if (!['text', 'text-identity', 'json-text'].includes(logicalCodec)) continue
      sqlite
        .query(
          `UPDATE "${sourceTable}" SET "${name}" = replace("${name}", ?1, CAST(?2 AS TEXT)) WHERE instr("${name}", ?1) > 0`,
        )
        .run(STAND_IN, logicalCodec === 'json-text' ? escaped : text)
    }
}

function insertMadeUpRows(sqlite: Database, taskId: string): void {
  const insert = (id: string, values: Readonly<Record<string, unknown>>): void => {
    const table = contractTable(id)
    insertAsItIs(sqlite, table, contractRow(table, 1, values))
  }
  insert('task_feedback', { task_id: taskId, body_md: OLD_TEXT })
  insert('workflow_evaluations', { snapshot_json: OLD_JSON })
  insert('code_host_connections', {
    provider: 'gitlab',
    repository_url_prefixes_json: OLD_JSON,
    transport_mappings_json: OLD_JSON,
  })
  insert('repository_transport_connections', {
    provider: 'gitlab',
    endpoint_binding_digest: 'a'.repeat(64),
    transport_mappings_json: OLD_JSON,
    allowed_http_base_urls_json: OLD_JSON,
  })
  insert('maintenance_runs', {
    job_class: 'cleanup',
    state: 'failed',
    payload_json: OLD_JSON,
    cursor_json: OLD_JSON,
    counters_json: OLD_JSON,
  })
  for (const [table, column] of [
    ['task_definitions', 'workgroup_config_json'],
    ['task_workspaces', 'requested_source'],
  ])
    sqlite.query(`UPDATE "${table}" SET "${column}" = ? WHERE "task_id" = ?`).run(OLD_JSON, taskId)

  const operationId = 'operation-made-up'
  const gateRef = 'review:made-up'
  insert('collaboration_gate_operations', {
    id: operationId,
    task_id: taskId,
    gate_kind: 'review',
    operation_kind: 'legacy-seed',
    gate_ref: gateRef,
    state: 'failed',
    // An operation of this kind keeps nothing but its request.
    manifest_json: canonicalHumanGateValueJson({
      schemaVersion: 1,
      taskId,
      gateKind: 'review',
      operationKind: 'legacy-seed',
      gateRef,
      actorUserId: null,
      expectedTaskRevision: 1,
      expectedGateRevision: 1,
      payload: { kind: 'legacy-seed', factDigest: 'b'.repeat(64) },
    }),
    receipt_json: OLD_JSON,
    failure_json: OLD_JSON,
  })
  insert('collaboration_gate_artifacts', {
    operation_id: operationId,
    artifact_kind: 'review-doc',
    state: 'declared',
    receipt_json: OLD_JSON,
  })

  const path = JSON.stringify([
    { stableNodeKey: 'fan-out', frozenOccurrenceKey: OLD_TEXT, workflowRevision: 1 },
  ])
  const onPath = { slot_path_json: path, slot_path_digest: sha256Hex(path) }
  const intentId = 'intent-made-up'
  const effectId = 'effect-made-up'
  insert('task_execution_intents', {
    id: intentId,
    task_id: taskId,
    kind: 'launch',
    state: 'completed',
    source: 'rest',
    payload_json: OLD_JSON,
    slot_path_json: path,
    authorization_scope_json: OLD_JSON,
  })
  insert('task_execution_effects', {
    id: effectId,
    task_id: taskId,
    origin_intent_id: intentId,
    current_intent_id: intentId,
    kind: 'process',
    state: 'succeeded',
    settled_at: 1,
    receipt_json: OLD_JSON,
    ...onPath,
  })
  insert('task_execution_effect_attempts', {
    effect_id: effectId,
    intent_id: intentId,
    state: 'succeeded',
    retry_authority: 'none',
    receipt_json: OLD_JSON,
    recovery_descriptor_json: OLD_JSON,
  })
  insert('task_execution_lineage_operation_records', {
    record_kind: 'replay-decision',
    operation_generation: 0,
    decision_state: 'requires-actor',
    provider_coordinate_json: OLD_JSON,
    authorization_scope_json: OLD_JSON,
    ...onPath,
  })
  insert('task_execution_maintenance_claims', {
    root_task_id: taskId,
    operation: 'archive',
    state: 'claimed',
    cleanup_plan_json: OLD_JSON,
  })
}

/** PostgreSQL takes no text with a NUL. In what it reads as JSON, half an emoji does not survive the way to it either. */
function refuses(value: unknown): boolean {
  if (typeof value === 'string')
    return value.includes('\0') || Buffer.from(value).toString() !== value
  if (value === null || typeof value !== 'object') return false
  return Object.entries(value).some(([name, member]) => refuses(name) || refuses(member))
}

function refusedRows(sqlite: Database): UnstorableTextRow[] {
  return getLogicalSchemaContract().tables.flatMap((table) => {
    const rows = sqlite.query(`SELECT * FROM "${table.sourceTable}"`).all() as Record<
      string,
      unknown
    >[]
    return rows.flatMap((row) => {
      const columns = table.columns
        .filter(({ name, logicalCodec }) => {
          const value = row[name]
          if (typeof value !== 'string') return false
          if (`${table.id}.${name}` in PARSED_JSON_COLUMNS) return refuses(JSON.parse(value))
          return logicalCodec !== 'json-text' && value.includes('\0')
        })
        .map(({ name }) => name)
      const key = table.migrationKey.map((column) => String(row[column]))
      return columns.length === 0 ? [] : [{ table: table.id, key, columns }]
    })
  })
}
