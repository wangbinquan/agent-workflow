// RFC-033: Batch import driver for the `/repos` page.
//
// Responsibilities:
//   - `startBatchImport`: validate + dedupe + queue rows, return synchronously
//     with a snapshot so the HTTP caller never blocks on `git clone`.
//   - `pumpQueue` / `runRow`: consume the queue concurrently (capped by a
//     global cross-batch semaphore, default 3), delegate the actual clone to
//     `resolveCachedRepo` (RFC-024).
//   - `retryBatchRow`: re-enqueue a terminated row, optionally with a new URL.
//   - `gcBatches`: drop completed batches older than the retention TTL.
//   - RFC-370 §10 V17: a hosted deployment registers each URL through
//     `register` (the remote is verified, no mirror is cloned: tasks clone
//     inside their own volumes); rows then report `verifiedOnly`.
//   - All row state lives in a `RepositoryBatchImports` instance (RFC-548: the
//     daemon application composes one); daemon restart wipes in-flight progress
//     but never loses successfully cloned cache rows (those are committed by
//     `resolveCachedRepo` before this module sees them).
//
// Concurrency:
//   - The instance's semaphore caps simultaneous `runRow` calls across every batch,
//     preventing 2 batches × 3 workers = 6 clones from saturating I/O.
//   - Same-URL serialization is delegated to `resolveCachedRepo`'s own
//     per-URL mutex — duplicate URLs across batches will simply cache-hit.
//
// Redaction:
//   - The original `inputUrl` is retained in memory so retries / cache hits
//     keep working with credential-bearing URLs.
//   - Every wire-bound copy (snapshot row, WS message, log line, error
//     message) passes through `redactGitUrl` or `clipAndRedact`.

import {
  BATCH_IMPORT_MAX_URLS,
  type BatchImportRow,
  type BatchImportSnapshot,
  type BatchImportState,
  type BatchImportRowStatus,
  redactGitUrl,
  parseGitUrl,
  type RepoImportWsMessage,
} from '@agent-workflow/shared'
import { ulid } from 'ulid'
import type { SecretBox } from '@/platform/contracts/secretBox'
import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import type { RepositoryWorkspaceStore } from '../../application/ports/repositoryWorkspaceStore'
import type { RepositoryRegistration } from '../../application/ports/repositoryMirrors'
import { DomainError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import { createLogger } from '@/platform/logging/logger'
import { resolveCachedRepo as defaultResolveCachedRepo } from './repositoryMirrorCache'
import { HOUR_MS, MAINTENANCE_PHASE } from '@/platform/background/daemonCadence'
import { startMaintenanceTicker } from '@/platform/background/maintenanceTicker'

const log = createLogger('repo-batch-import')

const DEFAULT_CONCURRENCY = 3
const DEFAULT_RETENTION_MS = 60 * 60 * 1000

const MESSAGE_CLIP = 400

interface MutableRow {
  rowId: string
  /** Original input URL — may contain credentials. Never leaves the module. */
  inputUrl: string
  status: BatchImportRowStatus
  cold: boolean | null
  fetchOk: boolean | null
  /** RFC-370 §10 V17: registered from a verified remote, no mirror cloned. */
  verifiedOnly: boolean
  cachedRepoId: string | null
  errorCode: string | null
  message: string | null
  queuedAt: number
  startedAt: number | null
  finishedAt: number | null
}

interface BatchRecord {
  batchId: string
  /** RFC-285 B6②：批次发起者——WS 升级门（发起者 ∨ `resource-acl:bypass`）的判定依据。 */
  ownerUserId: string
  state: BatchImportState
  createdAt: number
  completedAt: number | null
  rows: Map<string, MutableRow>
  order: string[]
  pendingQueue: string[]
  inFlight: Set<string>
  /** Awaiter callbacks signalled when any in-flight row finishes. */
  waiters: Array<() => void>
  /** True while a pumpQueue loop is running for this batch. */
  pumping: boolean
}

/** The cross-batch clone semaphore: caps the total `runRow` operations across batches. */
interface BatchImportSlots {
  limit: number
  inFlight: number
  readonly waiters: Array<() => void>
}

/**
 * RFC-548: one daemon's batch imports — every batch by id and the cross-batch clone semaphore. The daemon
 * application composes one and hands it to the HTTP operations, the realtime owner lookup and the GC ticker.
 */
export interface RepositoryBatchImports {
  readonly batches: Map<string, BatchRecord>
  readonly slots: BatchImportSlots
}

export function createRepositoryBatchImports(): RepositoryBatchImports {
  return Object.freeze({
    batches: new Map<string, BatchRecord>(),
    slots: { limit: DEFAULT_CONCURRENCY, inFlight: 0, waiters: [] },
  })
}

/**
 * RFC-285 B6②：WS 升级门的判定读点。缺行返回 null——门以「与不存在同形」
 * 拒绝（batch-not-found），不泄露批次存在性。
 */
export function batchOwnerUserId(imports: RepositoryBatchImports, batchId: string): string | null {
  return imports.batches.get(batchId)?.ownerUserId ?? null
}

export interface RepoBatchImportDeps {
  store: RepositoryWorkspaceStore
  appHome?: string
  /** Seal imported private-repo URLs so later refreshes survive a daemon reload. */
  secretBox?: SecretBox
  /** Override clone executor (tests). Defaults to `resolveCachedRepo`. */
  resolveCachedRepo?: typeof defaultResolveCachedRepo
  /** RFC-370 §10 V17: registers a verified remote instead of cloning (hosted). */
  register?: (url: string) => Promise<RepositoryRegistration>
  /** Concurrency cap shared across batches. Default 3 (1..8). */
  concurrency?: number
  /** TTL for completed batches before GC. Default 60 min. */
  retentionMs?: number
  /** RFC-668: where progress goes — the cached-repository operations bind it to the application's repo-import topic. */
  emit: (batchId: string, msg: RepoImportWsMessage) => void
  /**
   * RFC-713: the application's work admission. Each row's clone runs as its abortable work: a provider switch's freeze
   * kills the clone (the row fails as `repository-import-interrupted`, retryable; finished rows stay) and waits for it;
   * a row reaching a closed admission fails the same way without cloning.
   */
  work: ApplicationWork
  now?: () => number
}

/** RFC-713: the application work admission's kind for one batch-import row. */
export const REPOSITORY_IMPORT_WORK_KIND = 'repository-import'
/** RFC-713: the neutral code of a row the admission stopped (or refused) — import it again. */
export const REPOSITORY_IMPORT_INTERRUPTED = 'repository-import-interrupted'

export interface StartBatchImportInput {
  urls: string[]
}

export interface StartBatchImportResult {
  batchId: string
  snapshot: BatchImportSnapshot
}

/**
 * Validate, dedupe, and queue a batch. Returns synchronously — the actual
 * clones happen in the background via `pumpQueue`.
 */
export function startBatchImport(
  imports: RepositoryBatchImports,
  deps: RepoBatchImportDeps,
  input: StartBatchImportInput,
  // RFC-285 B6②：ownership 随创建落地（此前批次无归属，/ws/repo-imports 完全
  // 无门——RFC-152 D4 登记的缺口）。owner 来自路由 actor，绝不来自请求体。
  owner: { userId: string },
): StartBatchImportResult {
  if (typeof deps.concurrency === 'number') {
    resizeSlots(imports.slots, deps.concurrency)
  }
  const now = deps.now ?? Date.now

  // Trim + drop blanks + de-duplicate while preserving order.
  const seen = new Set<string>()
  const uniq: string[] = []
  for (const raw of input.urls) {
    const trimmed = raw.trim()
    if (trimmed.length === 0) continue
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    uniq.push(trimmed)
  }

  if (uniq.length === 0) {
    throw new DomainError('batch-empty', 'no non-empty URLs provided', 'invalid-request')
  }
  if (uniq.length > BATCH_IMPORT_MAX_URLS) {
    throw new DomainError(
      'batch-too-large',
      `batch size ${uniq.length} exceeds max ${BATCH_IMPORT_MAX_URLS}`,
      'invalid-request',
      { max: BATCH_IMPORT_MAX_URLS },
    )
  }

  const batchId = ulid()
  const record: BatchRecord = {
    batchId,
    ownerUserId: owner.userId,
    state: 'running',
    createdAt: now(),
    completedAt: null,
    rows: new Map(),
    order: [],
    pendingQueue: [],
    inFlight: new Set(),
    waiters: [],
    pumping: false,
  }

  for (const url of uniq) {
    const rowId = ulid()
    const queuedAt = now()
    const parsed = parseGitUrl(url)
    if (parsed === null) {
      const failed: MutableRow = {
        rowId,
        inputUrl: url,
        status: 'failed',
        cold: null,
        fetchOk: null,
        verifiedOnly: false,
        cachedRepoId: null,
        errorCode: 'repo-url-invalid',
        message: clipAndRedact('unsupported or malformed Git URL', url),
        queuedAt,
        startedAt: null,
        finishedAt: queuedAt,
      }
      record.rows.set(rowId, failed)
      record.order.push(rowId)
      // Row is born terminal — no queue, no worker. Snapshot will reflect it.
      continue
    }
    const queued: MutableRow = {
      rowId,
      inputUrl: url,
      status: 'queued',
      cold: null,
      fetchOk: null,
      verifiedOnly: false,
      cachedRepoId: null,
      errorCode: null,
      message: null,
      queuedAt,
      startedAt: null,
      finishedAt: null,
    }
    record.rows.set(rowId, queued)
    record.order.push(rowId)
    record.pendingQueue.push(rowId)
  }

  imports.batches.set(batchId, record)

  // If every row was invalid, the batch is already done.
  if (record.pendingQueue.length === 0 && record.inFlight.size === 0) {
    record.state = 'completed'
    record.completedAt = now()
    emit(deps, batchId, {
      type: 'batch.completed',
      batchId,
      completedAt: new Date(record.completedAt).toISOString(),
    })
  } else {
    queueMicrotask(() => {
      void pumpQueue(imports.slots, deps, record)
    })
  }

  return { batchId, snapshot: serialize(record) }
}

/** Read-only snapshot. Returns null when the batch has been GC'd or never existed. */
export function getBatchSnapshot(
  imports: RepositoryBatchImports,
  batchId: string,
): BatchImportSnapshot | null {
  const record = imports.batches.get(batchId)
  if (!record) return null
  return serialize(record)
}

export interface RetryBatchRowOverride {
  url?: string
}

/**
 * Re-enqueue a terminated row. If the batch was already `completed` we rewind
 * its state to `running` and restart the pump so the new row gets picked up.
 */
export function retryBatchRow(
  imports: RepositoryBatchImports,
  deps: RepoBatchImportDeps,
  batchId: string,
  rowId: string,
  override: RetryBatchRowOverride = {},
): BatchImportSnapshot {
  const record = imports.batches.get(batchId)
  if (!record) {
    throw new NotFoundError('batch-not-found', `batch ${batchId} not found or expired`)
  }
  const row = record.rows.get(rowId)
  if (!row) {
    throw new NotFoundError('row-not-found', `row ${rowId} not found in batch ${batchId}`)
  }
  if (row.status !== 'failed' && row.status !== 'done') {
    throw new DomainError(
      'row-not-retryable',
      `row ${rowId} is in status ${row.status}; only terminated rows can be retried`,
      'conflict',
    )
  }

  const now = deps.now ?? Date.now
  if (typeof override.url === 'string' && override.url.trim().length > 0) {
    row.inputUrl = override.url.trim()
  }

  // Reset terminal state.
  row.cold = null
  row.fetchOk = null
  row.verifiedOnly = false
  row.cachedRepoId = null
  row.errorCode = null
  row.message = null
  row.startedAt = null
  row.finishedAt = null
  row.queuedAt = now()

  const parsed = parseGitUrl(row.inputUrl)
  if (parsed === null) {
    row.status = 'failed'
    row.errorCode = 'repo-url-invalid'
    row.message = clipAndRedact('unsupported or malformed Git URL', row.inputUrl)
    row.finishedAt = now()
    emit(deps, batchId, { type: 'row.update', row: rowToWire(row) })
    // If the batch was already completed, it stays completed (no change in
    // terminal-set membership).
    if (record.state === 'completed') {
      // no-op: still completed
    }
    return serialize(record)
  }

  row.status = 'queued'
  record.pendingQueue.push(rowId)
  emit(deps, batchId, { type: 'row.update', row: rowToWire(row) })

  if (record.state === 'completed') {
    record.state = 'running'
    record.completedAt = null
  }
  if (!record.pumping) {
    queueMicrotask(() => {
      void pumpQueue(imports.slots, deps, record)
    })
  }
  return serialize(record)
}

export interface GcResult {
  evicted: number
}

/**
 * Start an hourly ticker that GC's completed batches past their retention.
 * Mirrors the shape of `startWorktreeGc` / `startEventsArchiver`.
 */
export function startBatchImportGc(
  imports: RepositoryBatchImports,
  intervalMs: number = HOUR_MS,
  retentionMs: number = DEFAULT_RETENTION_MS,
  // RFC-322：错峰相位。原实现的 handle 没有 unref()，收编后统一 unref——本 GC 的
  // 定时器不该独自把进程吊活着，daemon 寿命由 HTTP server 与 shutdown 路径决定。
  phaseOffsetMs: number = MAINTENANCE_PHASE.batchImportGc,
): { stop: () => void } {
  return startMaintenanceTicker({
    job: 'batchImportGc',
    intervalMs,
    phaseOffsetMs,
    onTick: () => {
      try {
        gcBatches(imports, { retentionMs })
      } catch (err) {
        log.warn('gcBatches threw', {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    },
  })
}

export function gcBatches(
  imports: RepositoryBatchImports,
  deps: { retentionMs?: number; now?: () => number } = {},
): GcResult {
  const now = (deps.now ?? Date.now)()
  const ttl = deps.retentionMs ?? DEFAULT_RETENTION_MS
  let evicted = 0
  for (const [id, record] of imports.batches) {
    if (record.state !== 'completed') continue
    if (record.completedAt === null) continue
    if (now - record.completedAt > ttl) {
      imports.batches.delete(id)
      evicted += 1
    }
  }
  if (evicted > 0) {
    log.info('gc evicted completed batches', { evicted, ttl })
  }
  return { evicted }
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function resizeSlots(slots: BatchImportSlots, n: number): void {
  const clamped = Math.max(1, Math.min(8, Math.floor(n)))
  if (clamped === slots.limit) return
  slots.limit = clamped
  // Wake any waiters that may now fit under the new cap.
  while (slots.inFlight < slots.limit && slots.waiters.length > 0) {
    const wake = slots.waiters.shift()!
    wake()
  }
}

async function acquireSlot(slots: BatchImportSlots): Promise<void> {
  if (slots.inFlight < slots.limit) {
    slots.inFlight += 1
    return
  }
  await new Promise<void>((resolve) => {
    slots.waiters.push(() => {
      slots.inFlight += 1
      resolve()
    })
  })
}

function releaseSlot(slots: BatchImportSlots): void {
  slots.inFlight -= 1
  if (slots.inFlight < 0) slots.inFlight = 0
  if (slots.inFlight < slots.limit && slots.waiters.length > 0) {
    const wake = slots.waiters.shift()!
    wake()
  }
}

async function pumpQueue(
  slots: BatchImportSlots,
  deps: RepoBatchImportDeps,
  record: BatchRecord,
): Promise<void> {
  if (record.pumping) return
  record.pumping = true
  try {
    while (record.pendingQueue.length > 0 || record.inFlight.size > 0) {
      while (record.pendingQueue.length > 0) {
        const rowId = record.pendingQueue.shift()!
        record.inFlight.add(rowId)
        // Fire-and-forget; runRow always finalizes via finally.
        void acquireSlot(slots)
          .then(() => runRow(slots, deps, record, rowId))
          .catch((err) => {
            log.warn('runRow leaked exception', {
              batchId: record.batchId,
              rowId,
              error: err instanceof Error ? err.message : String(err),
            })
          })
      }
      if (record.inFlight.size === 0) break
      await new Promise<void>((resolve) => record.waiters.push(resolve))
    }
    record.state = 'completed'
    record.completedAt = (deps.now ?? Date.now)()
    emit(deps, record.batchId, {
      type: 'batch.completed',
      batchId: record.batchId,
      completedAt: new Date(record.completedAt).toISOString(),
    })
  } finally {
    record.pumping = false
  }
}

async function runRow(
  slots: BatchImportSlots,
  deps: RepoBatchImportDeps,
  record: BatchRecord,
  rowId: string,
): Promise<void> {
  const row = record.rows.get(rowId)
  if (!row) {
    releaseSlot(slots)
    record.inFlight.delete(rowId)
    resolveAnyWaiter(record)
    return
  }
  const now = deps.now ?? Date.now
  row.status = 'cloning'
  row.startedAt = now()
  emit(deps, record.batchId, { type: 'row.update', row: rowToWire(row) })

  let admission: AbortSignal | undefined
  try {
    const register = deps.register
    const launched = deps.work.launch(
      REPOSITORY_IMPORT_WORK_KIND,
      async (signal) => {
        admission = signal
        if (register !== undefined) {
          return { kind: 'registered' as const, registration: await register(row.inputUrl) }
        }
        const resolver = deps.resolveCachedRepo ?? defaultResolveCachedRepo
        const resolved = await resolver(
          {
            store: deps.store,
            ...(deps.appHome === undefined ? {} : { appHome: deps.appHome }),
            ...(deps.secretBox === undefined ? {} : { secretBox: deps.secretBox }),
            // RFC-713: the freeze's abort kills this row's git children (a cold clone leaves no row behind).
            signal,
          },
          { url: row.inputUrl },
        )
        return { kind: 'resolved' as const, resolved }
      },
      { abortOnClose: true },
    )
    if (!launched.admitted) throw new RowInterruptedError()
    const outcome = await launched.settled
    if (outcome.kind === 'registered') {
      const registration = outcome.registration
      row.status = 'done'
      row.cold = registration.created
      row.fetchOk = null
      row.verifiedOnly = true
      row.cachedRepoId = registration.cachedRepoId
      row.message = registration.created
        ? 'remote verified; registered'
        : 'already registered; remote verified'
      return
    }
    const result = outcome.resolved
    row.status = 'done'
    row.cold = result.cold
    row.fetchOk = result.cold ? null : result.fetchOk
    row.cachedRepoId = result.cached.id
    row.message = result.cold
      ? 'cloned'
      : result.fetchOk
        ? 'cache hit (fetched)'
        : 'cache hit (fetch failed; cache reused)'
  } catch (err) {
    row.status = 'failed'
    if (err instanceof RowInterruptedError || admission?.aborted === true) {
      // RFC-713: stopped by the application's work admission (a database provider switch): import it again.
      row.errorCode = REPOSITORY_IMPORT_INTERRUPTED
      row.message = 'interrupted by a database switch; import this repository again'
    } else if (err instanceof DomainError || err instanceof ValidationError) {
      row.errorCode = err.code
      row.message = clipAndRedact(err.message, row.inputUrl)
    } else {
      row.errorCode = 'internal-error'
      const msg = err instanceof Error ? err.message : String(err)
      row.message = clipAndRedact(msg, row.inputUrl)
    }
  } finally {
    row.finishedAt = now()
    record.inFlight.delete(rowId)
    releaseSlot(slots)
    emit(deps, record.batchId, { type: 'row.update', row: rowToWire(row) })
    resolveAnyWaiter(record)
  }
}

/** RFC-713: the row never ran, or ran under an aborted admission. */
class RowInterruptedError extends Error {
  constructor() {
    super(REPOSITORY_IMPORT_INTERRUPTED)
    this.name = 'RowInterruptedError'
  }
}

function resolveAnyWaiter(record: BatchRecord): void {
  const wake = record.waiters.shift()
  if (wake) wake()
}

function clipAndRedact(s: string, url: string): string {
  // Belt-and-suspenders: pass both the raw string and the URL through redact
  // so any embedded credential-bearing form is scrubbed before clipping.
  const redacted = redactGitUrl(s).replace(url, redactGitUrl(url))
  return redacted.length > MESSAGE_CLIP ? redacted.slice(0, MESSAGE_CLIP) : redacted
}

function rowToWire(row: MutableRow): BatchImportRow {
  return {
    rowId: row.rowId,
    inputUrl: redactGitUrl(row.inputUrl),
    inputUrlRedacted: redactGitUrl(row.inputUrl),
    status: row.status,
    cold: row.cold,
    fetchOk: row.fetchOk,
    ...(row.verifiedOnly ? { verifiedOnly: true } : {}),
    cachedRepoId: row.cachedRepoId,
    errorCode: row.errorCode,
    message: row.message,
    queuedAt: new Date(row.queuedAt).toISOString(),
    startedAt: row.startedAt === null ? null : new Date(row.startedAt).toISOString(),
    finishedAt: row.finishedAt === null ? null : new Date(row.finishedAt).toISOString(),
  }
}

function serialize(record: BatchRecord): BatchImportSnapshot {
  return {
    batchId: record.batchId,
    state: record.state,
    createdAt: new Date(record.createdAt).toISOString(),
    completedAt: record.completedAt === null ? null : new Date(record.completedAt).toISOString(),
    rows: record.order
      .map((id) => record.rows.get(id))
      .filter((r): r is MutableRow => r !== undefined)
      .map(rowToWire),
  }
}

function emit(deps: RepoBatchImportDeps, batchId: string, msg: RepoImportWsMessage): void {
  deps.emit(batchId, msg)
}
