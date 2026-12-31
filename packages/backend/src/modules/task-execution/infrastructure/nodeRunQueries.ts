import { projectNodeRunDisplayValues } from '../domain/nodeRunDisplayProjection'
import { readNodeRunLegacyEvidence, type NodeRunEvidenceContent } from './nodeRunLegacyEvidence'
import { decodeCanonicalRunSlot } from '../domain/runSelection/slotKey'
import {
  databaseSessionFor,
  databaseTransactionIsActive,
  engineOf,
} from '@/platform/persistence/databaseTransaction'
import {
  getTableColumns,
  type Column,
  type GetColumnData,
  type SQLWrapper,
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  isNull,
  sql,
  type AnyColumn,
} from 'drizzle-orm'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { workspaceRefFromStored } from '@/modules/source-control/public/types'
import { type ContentStore, contentRefColumns } from '@/platform/content/contentStore'

import { readDatabaseContent } from '@/platform/content/infrastructure/contentStore'
import type { NodeRunStatus } from '@agent-workflow/shared'
import type {
  NodeRunFactSnapshot,
  NodeRunHistoryFactSnapshot,
  NodeRunFactsQuery,
  TaskNodeRunReads,
} from '../application/ports/nodeRunQueries'
import {
  consumedRunsJson,
  type NodeRunSnapshotRows,
  projectNodeRunReadFacts,
  projectNodeRunHistoryFacts,
} from './nodeRunSnapshot'

import { humanGateCheckpointProjectionMember } from './humanGateProjection'

/** Scalar projections keep narrow reads in one statement; bytes and inputs are loaded explicitly. */
export function nodeRunReadColumns(db: object) {
  const {
    nodeRuns: r,
    nodeRunConfigs: c,
    nodeRunRuntimeStates: s,
    nodeRunResults: o,
  } = tablesOf(db)
  const field = <C extends Column>(column: C, table: SQLWrapper, id: SQLWrapper) =>
    sql<GetColumnData<C>>`(select ${column} from ${table} where ${id} = ${r.id})`.mapWith(column)
  return {
    ...getTableColumns(r),
    slot: sql<string>`${r.slotKey}`.mapWith(decodeCanonicalRunSlot),
    retryIndex: r.attemptIndex,
    parentNodeRunId: r.historicalParentId,
    runtime: field(c.runtime, c, c.nodeRunId),
    runtimeBinary: field(c.runtimeBinary, c, c.nodeRunId),
    runtimeParamsJson: field(c.runtimeParamsJson, c, c.nodeRunId),
    runtimeInventoryJson: field(c.runtimeInventoryJson, c, c.nodeRunId),
    inventorySnapshotJson: field(c.inventorySnapshotJson, c, c.nodeRunId),
    injectedMemoriesJson: field(c.injectedMemoriesJson, c, c.nodeRunId),
    agentOverrideName: field(c.agentOverrideName, c, c.nodeRunId),
    agentOverrideId: field(c.agentOverrideId, c, c.nodeRunId),
    shardValueHash: field(c.shardValueHash, c, c.nodeRunId),
    pid: field(s.pid, s, s.nodeRunId),
    spawnBinaryPath: field(s.spawnBinaryPath, s, s.nodeRunId),
    spawnLaunchNonce: field(s.spawnLaunchNonce, s, s.nodeRunId),
    opencodeSessionId: field(s.sessionId, s, s.nodeRunId),
    startupVerificationJson: field(s.startupVerificationJson, s, s.nodeRunId),
    wrapperProgressJson: field(s.wrapperProgressJson, s, s.nodeRunId),
    // RFC-727: the stored isolation root, decoded as the snapshot projection decodes it.
    isoWorktreePath: sql<
      string | null
    >`(select ${s.isolationRootRef} from ${s} where ${s.nodeRunId} = ${r.id})`.mapWith(
      workspaceRefFromStored,
    ),
    mergeState: field(s.mergeState, s, s.nodeRunId),
    tokInput: field(o.tokInput, o, o.nodeRunId),
    tokOutput: field(o.tokOutput, o, o.nodeRunId),
    tokCacheCreate: field(o.tokCacheCreate, o, o.nodeRunId),
    tokCacheRead: field(o.tokCacheRead, o, o.nodeRunId),
    tokTotal: field(o.tokTotal, o, o.nodeRunId),
    portValidationFailuresJson: field(o.portValidationFailuresJson, o, o.nodeRunId),
    commitPushJson: field(o.commitPushJson, o, o.nodeRunId),
    supersededByReview: field(o.supersededByReview, o, o.nodeRunId),
    rolledBack: field(o.rolledBack, o, o.nodeRunId),
  }
}

function nodeRunFactsWhere(db: object, input: NodeRunFactsQuery) {
  const { nodeRuns: run } = tablesOf(db)
  return and(
    input.taskIds === undefined ? undefined : inArray(run.taskId, [...input.taskIds]),
    input.taskId === undefined ? undefined : eq(run.taskId, input.taskId),
    input.nodeId === undefined ? undefined : eq(run.nodeId, input.nodeId),
    input.nodeIds === undefined ? undefined : inArray(run.nodeId, [...input.nodeIds]),
    input.containerRunId === undefined
      ? undefined
      : input.containerRunId === null
        ? isNull(run.containerRunId)
        : eq(run.containerRunId, input.containerRunId),
    input.iteration === undefined ? undefined : eq(run.iteration, input.iteration),
    input.runIds === undefined ? undefined : inArray(run.id, [...input.runIds]),
    input.shardKey === undefined
      ? undefined
      : input.shardKey === null
        ? isNull(run.shardKey)
        : eq(run.shardKey, input.shardKey),
    input.parentNodeRunId === undefined
      ? undefined
      : input.parentNodeRunId === null
        ? isNull(run.historicalParentId)
        : eq(run.historicalParentId, input.parentNodeRunId),
    input.reviewIteration === undefined
      ? undefined
      : eq(run.reviewIteration, input.reviewIteration),
    input.status === undefined ? undefined : eq(run.status, input.status),
  )
}

/** Read all companions in bounded batches; never reconstruct a checkpoint from scalar mirrors. */
export async function readNodeRunRows(
  db: PersistenceDb,
  input: NodeRunFactsQuery & { readonly executableOnly?: boolean },
): Promise<(NodeRunSnapshotRows & { readonly evidence: NodeRunEvidenceContent | null })[]> {
  return databaseTransactionIsActive(db)
    ? readNodeRunRowsInSnapshot(db, input)
    : databaseSessionFor(db).snapshotRead((tx) => readNodeRunRowsInSnapshot(tx, input))
}

type ConsumedInput = NodeRunSnapshotRows['inputs'][number]

/** What each of these runs has read, in the order in which it was written down. */
async function readConsumedInputs(
  db: PersistenceDb,
  runIds: readonly string[],
): Promise<ReadonlyMap<string, readonly ConsumedInput[]>> {
  const { nodeRunInputs: inputs } = tablesOf(db)
  const found = new Map<string, ConsumedInput[]>()
  for (let offset = 0; offset < runIds.length; offset += 400) {
    for (const row of await db
      .select({
        consumerRunId: inputs.consumerRunId,
        producerNodeId: inputs.producerNodeId,
        producerRunId: inputs.producerRunId,
      })
      .from(inputs)
      .where(
        and(
          inArray(inputs.consumerRunId, runIds.slice(offset, offset + 400)),
          eq(inputs.inputKind, 'frame-input'),
        ),
      )
      .orderBy(asc(inputs.ordinal))) {
      const values = found.get(row.consumerRunId) ?? []
      values.push({ producerNodeId: row.producerNodeId, producerRunId: row.producerRunId })
      found.set(row.consumerRunId, values)
    }
  }
  return found
}

async function readNodeRunRowsInSnapshot(
  db: PersistenceDb,
  input: NodeRunFactsQuery & { readonly executableOnly?: boolean },
): Promise<(NodeRunSnapshotRows & { readonly evidence: NodeRunEvidenceContent | null })[]> {
  if (input.taskIds?.length === 0 || input.runIds?.length === 0 || input.nodeIds?.length === 0)
    return []
  const {
    nodeRuns: run,
    nodeRunConfigs: config,
    nodeRunRuntimeStates: runtime,
    nodeRunResults: result,
    nodeRunRepoCheckpoints: checkpoint,
    taskRepositoryMounts: mounts,
    executionLegacyEvidence: evidence,
  } = tablesOf(db)
  const query = db
    .select({
      run,
      config,
      runtime,
      result,
      evidence: {
        contentRefJson: evidence.contentRefJson,
        contentInlineBytes: evidence.contentInlineBytes,
      },
    })
    .from(run)
    .leftJoin(config, eq(config.nodeRunId, run.id))
    .leftJoin(runtime, eq(runtime.nodeRunId, run.id))
    .leftJoin(result, eq(result.nodeRunId, run.id))
    .leftJoin(
      evidence,
      and(
        eq(evidence.taskId, run.taskId),
        eq(evidence.recordKind, 'node-run'),
        eq(evidence.recordId, run.id),
      ),
    )
    .where(
      and(
        nodeRunFactsWhere(db, input),
        input.executableOnly === true ? eq(run.recordMode, 'executable') : undefined,
      ),
    )
  const ordered =
    input.order === undefined
      ? query
      : query.orderBy(
          ...(input.order === 'retry-desc' ? [engineOf(db).descNullsLast(run.attemptIndex)] : []),
          input.order === 'seq-asc' ? asc(run.seq) : desc(run.seq),
        )
  const rows = await (input.limit === undefined ? ordered : ordered.limit(input.limit))
  if (rows.length === 0) return []
  const checkpoints = new Map<string, NodeRunSnapshotRows['checkpoints'][number][]>()
  for (let offset = 0; offset < rows.length; offset += 400) {
    const ids = rows.slice(offset, offset + 400).map((row) => row.run.id)
    const stored = await db
      .select({
        nodeRunId: checkpoint.nodeRunId,
        mountPath: mounts.mountPath,
        preSnapshot: checkpoint.preSnapshot,
        isolationBase: checkpoint.isolationBase,
        nodeTree: checkpoint.nodeTree,
        submodules: checkpoint.submodules,
      })
      .from(checkpoint)
      .innerJoin(
        mounts,
        and(eq(mounts.taskId, checkpoint.taskId), eq(mounts.repoKey, checkpoint.repoKey)),
      )
      .where(inArray(checkpoint.nodeRunId, ids))
      .orderBy(asc(mounts.ordinal))
    for (const row of stored) {
      const values = checkpoints.get(row.nodeRunId) ?? []
      values.push({
        mountPath: row.mountPath,
        ...(row.preSnapshot === null ? {} : { preSnapshot: row.preSnapshot }),
        ...(row.isolationBase === null ? {} : { isolationBase: row.isolationBase }),
        ...(row.nodeTree === null ? {} : { nodeTree: row.nodeTree }),
        ...(row.submodules === null ? {} : { submodules: JSON.parse(row.submodules) }),
      })
      checkpoints.set(row.nodeRunId, values)
    }
  }
  const consumed = await readConsumedInputs(
    db,
    rows.map((row) => row.run.id),
  )
  return rows.map((row) => ({
    ...row,
    checkpoints: checkpoints.get(row.run.id) ?? [],
    inputs: consumed.get(row.run.id) ?? [],
  }))
}

export async function projectNodeRunFacts(
  rows: NodeRunSnapshotRows,
  content: Pick<ContentStore, 'read'>,
): Promise<NodeRunFactSnapshot> {
  const ref = contentRefColumns.decode(
    rows.config?.promptRefJson ?? null,
    rows.config?.promptInlineBytes ?? null,
  )
  const promptText =
    ref && ref.kind !== 'inline' && !(ref.kind === 'local-file' && ref.location.codec === 'prompt')
      ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(await content.read(ref))
      : null
  const {
    checkpoints: _checkpoints,
    checkpointInheritance: _inheritance,
    ...facts
  } = projectNodeRunReadFacts(rows, promptText)
  return facts
}

export function createNodeRunQueries(
  db: PersistenceDb,
  content: Pick<ContentStore, 'read'> = { read: (ref) => readDatabaseContent(db, ref) },
): TaskNodeRunReads {
  async function listWithCheckpoints(input: NodeRunFactsQuery) {
    const rows = await readNodeRunRows(db, { ...input, executableOnly: true })
    return Promise.all(
      rows.map(async (row) => ({
        ...(await projectNodeRunFacts(row, content)),
        checkpoints: row.checkpoints,
        checkpointInheritance: row.checkpoints.flatMap(({ mountPath, preSnapshot }) =>
          preSnapshot === undefined ? [] : [{ mountPath, preSnapshot }],
        ),
        rollback: {
          id: row.run.id,
          checkpoints: row.checkpoints,
        },
      })),
    )
  }
  async function listFields<K extends keyof NodeRunFactSnapshot>(
    input: NodeRunFactsQuery,
    fields: readonly K[],
    executableOnly: boolean,
  ): Promise<readonly Pick<NodeRunHistoryFactSnapshot, K>[]> {
    if (input.taskIds?.length === 0 || input.runIds?.length === 0 || input.nodeIds?.length === 0)
      return []
    const columns = nodeRunReadColumns(db)
    const promptFields = fields.includes('promptText' as K) || fields.includes('promptPath' as K)
    const consumedField = fields.includes('consumedUpstreamRunsJson' as K)
    if (
      (executableOnly || input.order !== 'retry-desc') &&
      fields.every(
        (field) =>
          Object.hasOwn(columns, field) ||
          field === 'promptText' ||
          field === 'promptPath' ||
          field === 'consumedUpstreamRunsJson',
      )
    ) {
      const { nodeRuns, nodeRunConfigs, executionLegacyEvidence: evidence } = tablesOf(db)
      const historySelection = {
        historyRun: {
          id: nodeRuns.id,
          taskId: nodeRuns.taskId,
          recordMode: nodeRuns.recordMode,
          role: nodeRuns.role,
          slotKey: nodeRuns.slotKey,
          attemptIndex: nodeRuns.attemptIndex,
          scopePath: nodeRuns.scopePath,
        },
        historyEvidence: {
          contentRefJson: evidence.contentRefJson,
          contentInlineBytes: evidence.contentInlineBytes,
        },
      }
      const selection = {
        ...(executableOnly ? {} : historySelection),
        ...Object.fromEntries(
          fields
            .filter((field) => Object.hasOwn(columns, field))
            .map((field) => [field, columns[field as keyof typeof columns]]),
        ),
        ...(consumedField
          ? { consumer: { id: nodeRuns.id, inputsRecorded: nodeRuns.inputsRecorded } }
          : {}),
        ...(promptFields
          ? {
              promptRefJson: sql<
                string | null
              >`(select ${nodeRunConfigs.promptRefJson} from ${nodeRunConfigs} where ${nodeRunConfigs.nodeRunId} = ${nodeRuns.id})`,
              promptInlineBytes: sql<Uint8Array | null>`(select ${nodeRunConfigs.promptInlineBytes} from ${nodeRunConfigs} where ${nodeRunConfigs.nodeRunId} = ${nodeRuns.id})`,
            }
          : {}),
      }
      const baseQuery = db.select(selection).from(nodeRuns)
      const query = (
        executableOnly
          ? baseQuery
          : baseQuery.leftJoin(
              evidence,
              and(
                eq(evidence.taskId, nodeRuns.taskId),
                eq(evidence.recordKind, 'node-run'),
                eq(evidence.recordId, nodeRuns.id),
              ),
            )
      ).where(
        and(
          nodeRunFactsWhere(db, input),
          executableOnly ? eq(nodeRuns.recordMode, 'executable') : undefined,
        ),
      )
      const ordered =
        input.order === undefined
          ? query
          : query.orderBy(
              ...(input.order === 'retry-desc'
                ? [engineOf(db).descNullsLast(nodeRuns.attemptIndex)]
                : []),
              input.order === 'seq-asc' ? asc(nodeRuns.seq) : desc(nodeRuns.seq),
            )
      const rows = await (input.limit === undefined ? ordered : ordered.limit(input.limit))
      const consumed = await readConsumedInputs(
        db,
        rows.flatMap(({ consumer }) => (consumer?.inputsRecorded === true ? [consumer.id] : [])),
      )
      return await Promise.all(
        rows.map(async (row) => {
          const value: Record<string, unknown> = { ...row }
          if (row.consumer !== undefined) {
            const { id, inputsRecorded } = row.consumer
            value.consumedUpstreamRunsJson = consumedRunsJson(
              inputsRecorded,
              consumed.get(id) ?? [],
            )
            delete value.consumer
          }
          if (promptFields) {
            const ref = contentRefColumns.decode(
              row.promptRefJson ?? null,
              row.promptInlineBytes ?? null,
            )
            const legacy =
              ref?.kind === 'local-file' && ref.location.codec === 'prompt'
                ? ref.location.value
                : null
            if (fields.includes('promptText' as K))
              value.promptText =
                ref === null || legacy !== null
                  ? null
                  : new TextDecoder('utf-8', { ignoreBOM: true }).decode(
                      ref.kind === 'inline' ? ref.bytes : await content.read(ref),
                    )
            if (fields.includes('promptPath' as K))
              value.promptPath =
                legacy !== null &&
                typeof legacy === 'object' &&
                'promptPath' in legacy &&
                typeof legacy.promptPath === 'string'
                  ? legacy.promptPath
                  : null
            delete value.promptRefJson
            delete value.promptInlineBytes
          }
          delete value.historyRun
          delete value.historyEvidence
          return projectNodeRunDisplayValues(
            value,
            row.historyRun === undefined
              ? null
              : await readNodeRunLegacyEvidence(
                  row.historyRun,
                  row.historyEvidence ?? null,
                  content,
                ),
            row.historyRun?.id ?? (typeof value.id === 'string' ? value.id : ''),
          ) as unknown as Pick<NodeRunHistoryFactSnapshot, K>
        }),
      )
    }
    return (await (executableOnly ? queries.list(input) : queries.listHistory(input))).map(
      (row) =>
        Object.fromEntries(fields.map((field) => [field, row[field]])) as Pick<
          NodeRunHistoryFactSnapshot,
          K
        >,
    )
  }

  const queries: TaskNodeRunReads = {
    async humanGateProjection(runIds) {
      const rows = await listWithCheckpoints({ runIds })
      const { taskRepositoryMounts } = tablesOf(db)
      if (rows.length === 0) return []
      const mounts = await db
        .select({ taskId: taskRepositoryMounts.taskId, mountPath: taskRepositoryMounts.mountPath })
        .from(taskRepositoryMounts)
        .where(inArray(taskRepositoryMounts.taskId, [...new Set(rows.map((row) => row.taskId))]))
        .orderBy(asc(taskRepositoryMounts.ordinal))
      return rows.map((row) =>
        humanGateCheckpointProjectionMember(
          row,
          mounts.filter((mount) => mount.taskId === row.taskId).map((mount) => mount.mountPath),
        ),
      )
    },
    async listDispatchFacts(input) {
      return queries.listFields(input, [
        'id',
        'seq',
        'taskId',
        'nodeId',
        'status',
        'iteration',
        'retryIndex',
        'parentNodeRunId',
        'childTaskId',
        'shardKey',
        'wgRound',
        'reviewIteration',
        'mergeState',
        'forceActivated',
        'startedAt',
        'finishedAt',
        'pid',
        'exitCode',
        'errorMessage',
        'failureCode',
        'opencodeSessionId',
        'rerunCause',
        'supersededByReview',
        'rolledBack',
      ])
    },
    async listHistoryDispatchFacts(input) {
      return queries.listHistoryFields(input, [
        'id',
        'seq',
        'taskId',
        'nodeId',
        'status',
        'iteration',
        'retryIndex',
        'parentNodeRunId',
        'childTaskId',
        'shardKey',
        'wgRound',
        'reviewIteration',
        'mergeState',
        'forceActivated',
        'startedAt',
        'finishedAt',
        'pid',
        'exitCode',
        'errorMessage',
        'failureCode',
        'opencodeSessionId',
        'rerunCause',
        'supersededByReview',
        'rolledBack',
      ])
    },
    async latestHistoryPerNode(taskIds) {
      const rows = await queries.listHistoryFields({ taskIds, order: 'seq-desc' }, [
        'taskId',
        'nodeId',
        'status',
        'retryIndex',
        'finishedAt',
        'id',
      ])
      const seen = new Set<string>()
      return rows
        .filter((row) => {
          const key = JSON.stringify([row.taskId, row.nodeId])
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
        .reverse()
    },
    async read(runId) {
      return (await queries.list({ runIds: [runId], limit: 1 }))[0] ?? null
    },
    async list(input) {
      return Promise.all(
        (await readNodeRunRows(db, { ...input, executableOnly: true })).map((row) =>
          projectNodeRunFacts(row, content),
        ),
      )
    },
    async readFields(runId, fields) {
      return (await queries.listFields({ runIds: [runId], limit: 1 }, fields))[0] ?? null
    },
    async listFields(input, fields) {
      return (await listFields(input, fields, true)) as readonly Pick<
        NodeRunFactSnapshot,
        (typeof fields)[number]
      >[]
    },
    listHistoryFields: (input, fields) => listFields(input, fields, false),
    async listHistory(input) {
      const history = await Promise.all(
        (
          await readNodeRunRows(
            db,
            input.order === 'retry-desc' ? { ...input, limit: undefined } : input,
          )
        ).map(async (rows) => {
          const ref = contentRefColumns.decode(
            rows.config?.promptRefJson ?? null,
            rows.config?.promptInlineBytes ?? null,
          )
          const promptText =
            ref &&
            ref.kind !== 'inline' &&
            !(ref.kind === 'local-file' && ref.location.codec === 'prompt')
              ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(await content.read(ref))
              : null
          return projectNodeRunDisplayValues(
            projectNodeRunHistoryFacts(rows, promptText),
            await readNodeRunLegacyEvidence(rows.run, rows.evidence, content),
            rows.run.id,
          )
        }),
      )
      if (input.order === 'retry-desc')
        history.sort((a, b) => b.retryIndex - a.retryIndex || b.seq - a.seq)
      return input.limit === undefined ? history : history.slice(0, input.limit)
    },
    async readWithCheckpoints(runId) {
      return (await listWithCheckpoints({ runIds: [runId], limit: 1 }))[0] ?? null
    },
    listWithCheckpoints,
  }
  return queries
}

export function nodeRunStatusCondition(db: PersistenceDb, runId: AnyColumn, status: NodeRunStatus) {
  const { nodeRuns } = tablesOf(db)
  return exists(
    db
      .select({ one: sql`1` })
      .from(nodeRuns)
      .where(and(eq(nodeRuns.id, runId), eq(nodeRuns.status, status))),
  )
}
