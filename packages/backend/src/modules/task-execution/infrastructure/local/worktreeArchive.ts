// RFC-213 G4a — same-machine worktree capture + reconstruction; RFC-717: Task Execution's archive member.
//
// A plain DB restore reverts the DB but leaves worktrees as they are; a non-terminal task whose worktree was lost would
// come back as a worktree-missing `interrupted` zombie. `backup --include-worktrees` captures each non-terminal task's
// worktree working state (tracked changes + untracked, EXCLUDING .git) into the backup, and a restore reconstructs any
// worktree that is now MISSING so the user's in-flight work returns — for inspection / manual salvage.
//
// Deliberately does NOT touch the resume/rollback path of a task: on resume a reconstructed worktree is rolled back to
// its pre_snapshot exactly like any other. The restore's owner normalization suspends auto-resume, keeping the user in
// control. Same-machine only: the base commits / branch live in the cached mirror under ~/.agent-workflow/repos, which
// the backup excludes.
//
// RFC-717 (RFC-294 W9-E, third batch): moved here from `platform/persistence/worktreeBackup.ts` (the archive mechanism)
// and `platform/persistence/portableApplicationAssets.ts` (the live-row selection over this module's `tasks`,
// `task_workspaces` and `task_repository_mounts`). System Operations drives it through its `WorktreeArchiveMember` port,
// satisfied structurally here; bootstrap binds it. New with RFC-717: the reconstruction records the worktrees it creates
// in the restore operation's work directory, so a resumed restore redoes one it left half-built (D2) and a rollback
// parks the ones it created (D3) — `../../domain/worktreeArchive.ts` decides.
import { LIVE_WORKTREE_TASK_STATUSES } from '@agent-workflow/shared'
import { eq, inArray, sql } from 'drizzle-orm'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'
import { extractTarGz, tarGz } from '@/platform/persistence/archive'
import { fsyncDirectory, fsyncFile } from '@/platform/persistence/archivePublication'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { first } from '@/platform/persistence/queryHelpers'
import { engineForHandle, tablesOf } from '@/platform/persistence/sessionTables'
import { moveTreePreservingLinks } from '@/platform/persistence/treeCopy'
import { runGit } from '@/platform/execution/local/gitProcess'
import { createLogger } from '@/platform/logging/logger'
import {
  decideWorktreeReconstruction,
  worktreeParkedOnRollback,
} from '../../domain/worktreeArchive'

const log = createLogger('worktreeBackup')

/** Per-task worktree that exceeding this is skipped (recorded), not captured. */
export const DEFAULT_MAX_WORKTREE_BYTES = 64 * 1024 * 1024

/** Crockford base32, 26 chars — a ULID. Validates the archive's only trusted field. */
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/i

/** Where a restore records the worktrees it creates, inside the operation's work directory. */
const RECORDS = 'worktrees'

interface WorktreeMeta {
  taskId: string
  worktreePath: string
  branch: string
  repoPath: string
  baseCommit: string | null
}

export interface WorktreeCaptureResult {
  captured: string[]
  skipped: { taskId: string; reason: string }[]
}

/** Provider-neutral row shape consumed by the filesystem archive mechanism. */
export interface WorktreeCaptureRow {
  readonly id: string
  readonly worktreePath: string
  readonly branch: string
  readonly repoPath: string
  readonly baseCommit: string | null
}

/** Bytes under `dir`, skipping a top-level `.git`. */
function dirSizeExclGit(dir: string): number {
  let total = 0
  const stack: string[] = [dir]
  while (stack.length > 0) {
    const cur = stack.pop()!
    let entries
    try {
      entries = readdirSync(cur, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (e.name === '.git') continue
      const p = join(cur, e.name)
      if (e.isDirectory()) stack.push(p)
      else {
        try {
          total += statSync(p).size
        } catch {
          /* vanished mid-walk */
        }
      }
    }
  }
  return total
}

/**
 * Capture already-selected worktree rows into `${stagingDir}/worktrees/`. Each becomes `<taskId>.tar.gz` (working tree
 * minus .git) + `<taskId>.json` (meta).
 */
export async function captureWorktreeRows(
  rows: readonly WorktreeCaptureRow[],
  stagingDir: string,
  opts?: {
    maxBytes?: number
    archive?: typeof tarGz
    /** A hosted child with unknown liveness must keep its files and receipt. */
    canDiscardFailedCapture?: () => boolean
  },
): Promise<WorktreeCaptureResult> {
  const maxBytes = opts?.maxBytes ?? DEFAULT_MAX_WORKTREE_BYTES
  const wtDir = join(stagingDir, 'worktrees')
  mkdirSync(wtDir, { recursive: true })
  const captured: string[] = []
  const skipped: { taskId: string; reason: string }[] = []

  for (const t of rows) {
    if (!existsSync(t.worktreePath)) {
      skipped.push({ taskId: t.id, reason: 'worktree missing on disk' })
      continue
    }
    const size = dirSizeExclGit(t.worktreePath)
    if (size > maxBytes) {
      skipped.push({ taskId: t.id, reason: `over cap (${size} > ${maxBytes} bytes)` })
      log.warn('worktree capture skipped (over cap)', { taskId: t.id, size, maxBytes })
      continue
    }
    const meta: WorktreeMeta = {
      taskId: t.id,
      worktreePath: t.worktreePath,
      branch: t.branch,
      repoPath: t.repoPath,
      baseCommit: t.baseCommit,
    }
    // Impl-gate P2-18: await the meta write (a floating promise turned an IO error into an unhandled rejection instead
    // of a caught skip).
    await Bun.write(join(wtDir, `${t.id}.json`), JSON.stringify(meta))
    // Impl-gate P2-7: one un-tarrable worktree (agent writing files mid-tar → GNU tar "file changed as we read it",
    // files vanishing) must SKIP that task, not abort the whole backup — same skip-not-fail contract as the size cap
    // above. Drop the meta json so reconstruct never sees a meta-without-tar orphan.
    try {
      await (opts?.archive ?? tarGz)(t.worktreePath, join(wtDir, `${t.id}.tar.gz`), {
        exclude: ['.git'],
      })
    } catch (err) {
      if (opts?.canDiscardFailedCapture?.() === false) throw err
      // Drop BOTH halves: the meta json (reconstruct is json-driven) AND the partial tar the failed run already
      // flushed (a torn archive in the backup would read as a capture that never happened).
      rmSync(join(wtDir, `${t.id}.json`), { force: true })
      rmSync(join(wtDir, `${t.id}.tar.gz`), { force: true })
      const reason = `tar failed: ${err instanceof Error ? err.message : String(err)}`
      skipped.push({ taskId: t.id, reason })
      log.warn('worktree capture skipped (tar failed)', { taskId: t.id, reason })
      continue
    }
    captured.push(t.id)
  }
  log.info('worktrees captured', { captured: captured.length, skipped: skipped.length })
  return { captured, skipped }
}

export interface WorktreeReconstructResult {
  reconstructed: string[]
  skipped: { taskId: string; reason: string }[]
}

/** Provider-neutral row returned by the active database. Archive metadata never supplies these filesystem paths or
 * the lifecycle status. */
export interface WorktreeReconstructionRow {
  readonly id: string
  readonly status: string
  readonly worktreePath: string
  readonly branch: string
  readonly repoPath: string
}

export interface WorktreeReconstructionRows {
  findById(
    taskId: string,
  ): WorktreeReconstructionRow | undefined | Promise<WorktreeReconstructionRow | undefined>
}

/** A record a restore keeps about a worktree it creates (`<work>/worktrees/<taskId>.started|.done`). */
interface ReconstructionRecord {
  readonly worktreePath: string
  readonly repoPath: string
}

/** Write a record durably (temporary file, fsync, rename, directory fsync): a SIGKILL leaves it or its absence. */
function writeRecord(directory: string, name: string, record: ReconstructionRecord): void {
  mkdirSync(directory, { recursive: true })
  const path = join(directory, name)
  const temporary = `${path}.${process.pid}-${crypto.randomUUID()}.tmp`
  writeFileSync(temporary, JSON.stringify(record), 'utf8')
  try {
    fsyncFile(temporary)
    renameSync(temporary, path)
    fsyncDirectory(directory)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function readRecord(path: string): ReconstructionRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<ReconstructionRecord>
    return typeof parsed.worktreePath === 'string' && typeof parsed.repoPath === 'string'
      ? { worktreePath: parsed.worktreePath, repoPath: parsed.repoPath }
      : null
  } catch {
    return null
  }
}

/**
 * Reconstruct worktrees captured under `${extractedDir}/worktrees/` for tasks that (a) still exist in the DB, (b) are
 * non-terminal, and (c) whose worktree is MISSING on disk — or that this operation (`work`) left half-built. `git worktree
 * add <path> <branch>` from the mirror, then overlay the captured working state. Never overwrites a worktree that
 * existed before the restore.
 */
export async function reconstructWorktreeRows(
  rows: WorktreeReconstructionRows,
  extractedDir: string,
  work: string,
  options?: { readonly checkpoint?: (point: string) => Promise<void> },
): Promise<WorktreeReconstructResult> {
  const wtDir = join(extractedDir, 'worktrees')
  const records = join(work, RECORDS)
  const reconstructed: string[] = []
  const skipped: { taskId: string; reason: string }[] = []
  let metaFiles: string[]
  try {
    metaFiles = readdirSync(wtDir)
      .filter((f) => f.endsWith('.json'))
      .sort()
  } catch {
    return { reconstructed, skipped } // no worktrees captured
  }

  for (const mf of metaFiles) {
    let meta: WorktreeMeta
    try {
      meta = JSON.parse(await Bun.file(join(wtDir, mf)).text()) as WorktreeMeta
    } catch {
      continue
    }
    // Impl-gate P0-2 (Codex 2026-07-22): trust ONLY the taskId from the archive — and only after validating it as a
    // ULID, since it names the tarball we `join` and keys the DB lookup (a `../` id would escape wtDir). Every filesystem
    // PATH below comes from the DB row, NOT the JSON, so a forged backup cannot aim `git worktree add` / extractTarGz at
    // an arbitrary host path.
    if (typeof meta.taskId !== 'string' || !ULID_RE.test(meta.taskId)) {
      skipped.push({ taskId: String(meta.taskId), reason: 'invalid task id in worktree meta' })
      continue
    }
    const row = await rows.findById(meta.taskId)
    if (row === undefined) {
      skipped.push({ taskId: meta.taskId, reason: 'task no longer in DB' })
      continue
    }
    if (!LIVE_WORKTREE_TASK_STATUSES.some((status) => status === row.status)) {
      skipped.push({ taskId: meta.taskId, reason: `terminal (${row.status})` })
      continue
    }
    // Paths are the daemon-written DB values, never the archive's.
    const worktreePath = row.worktreePath
    const repoPath = row.repoPath
    const branch = row.branch
    // Defense-in-depth lexical sanity on the DB-sourced worktree path (guards a tampered DB): must be absolute with no
    // `..` traversal component.
    if (!isAbsolute(worktreePath) || worktreePath.split(sep).includes('..')) {
      skipped.push({ taskId: meta.taskId, reason: 'worktree path is not a sane absolute path' })
      continue
    }
    const action = decideWorktreeReconstruction({
      started: existsSync(join(records, `${meta.taskId}.started`)),
      done: existsSync(join(records, `${meta.taskId}.done`)),
      present: existsSync(worktreePath),
    })
    if (action === 'present') {
      skipped.push({ taskId: meta.taskId, reason: 'worktree already present (not overwritten)' })
      continue
    }
    if (action === 'reconstructed') {
      reconstructed.push(meta.taskId)
      continue
    }
    const tarball = join(wtDir, `${meta.taskId}.tar.gz`)
    if (!existsSync(tarball)) {
      skipped.push({ taskId: meta.taskId, reason: 'captured tarball missing' })
      continue
    }
    if (!existsSync(repoPath)) {
      skipped.push({ taskId: meta.taskId, reason: 'source mirror gone (cross-machine?)' })
      continue
    }
    // D2: the half-built tree of an earlier attempt goes; its registration is pruned just below.
    if (action === 'redo') {
      rmSync(worktreePath, { recursive: true, force: true })
      log.warn('worktree reconstruction redone (an earlier attempt did not finish it)', {
        taskId: meta.taskId,
      })
    }
    // Clear any stale worktree registration, then re-create + overlay.
    await runGit(repoPath, ['worktree', 'prune'])
    rmSync(join(records, `${meta.taskId}.done`), { force: true })
    writeRecord(records, `${meta.taskId}.started`, { worktreePath, repoPath })
    const add = await runGit(repoPath, ['worktree', 'add', worktreePath, branch])
    if (add.exitCode !== 0) {
      skipped.push({ taskId: meta.taskId, reason: `worktree add failed: ${add.stderr.trim()}` })
      log.warn('worktree reconstruct failed', { taskId: meta.taskId, error: add.stderr.trim() })
      continue
    }
    await options?.checkpoint?.('restore-worktree-added')
    await extractTarGz(tarball, worktreePath)
    writeRecord(records, `${meta.taskId}.done`, { worktreePath, repoPath })
    reconstructed.push(meta.taskId)
  }
  log.info('worktrees reconstructed', {
    reconstructed: reconstructed.length,
    skipped: skipped.length,
  })
  return { reconstructed, skipped }
}

/**
 * D3: park the worktrees this operation created (`<work>/worktrees/<taskId>.started`) under `parkedRoot/<taskId>/` and
 * prune their mirrors' registrations. A worktree that existed before the restore has no record and is never touched.
 */
export async function parkRestoredWorktrees(
  work: string,
  parkedRoot: string,
): Promise<{ readonly parked: readonly string[] }> {
  const records = join(work, RECORDS)
  const mirrors = new Set<string>()
  for (const name of existsSync(records)
    ? readdirSync(records)
        .filter((entry) => entry.endsWith('.started'))
        .sort()
    : []) {
    const taskId = name.slice(0, -'.started'.length)
    if (!ULID_RE.test(taskId)) continue
    const record = readRecord(join(records, name))
    if (record === null) continue
    // Every recorded mirror is pruned, not only the ones parked now: a rollback that died after moving a worktree and
    // before pruning is retried with nothing left to move, and must still unregister it.
    mirrors.add(record.repoPath)
    if (!worktreeParkedOnRollback({ started: true, present: existsSync(record.worktreePath) }))
      continue
    mkdirSync(parkedRoot, { recursive: true })
    let target = join(parkedRoot, taskId)
    for (let n = 1; existsSync(target); n++) target = join(parkedRoot, `${taskId}-${n}`)
    moveTreePreservingLinks(record.worktreePath, target)
    fsyncDirectory(parkedRoot)
    log.warn('restore rollback parked a reconstructed worktree', {
      taskId,
      worktreePath: record.worktreePath,
      parkedAt: target,
    })
  }
  // Unregister every mirror a parked worktree belonged to (its admin entry points at a path that is gone now).
  for (const repoPath of mirrors)
    if (existsSync(repoPath)) await runGit(repoPath, ['worktree', 'prune'])
  // The folders under `parkedRoot` (`<taskId>` or `<taskId>-<n>`): everything this operation parked, so a retried
  // rollback that has nothing left to move still reports what an earlier attempt parked.
  return { parked: existsSync(parkedRoot) ? readdirSync(parkedRoot).sort() : [] }
}

/** The live tasks' worktree columns: the repository's first mount, else the workspace's requested source. */
function worktreeAssetColumns(db: PersistenceDb) {
  const { tasks, taskRepositoryMounts: mounts, taskWorkspaces: workspace } = tablesOf(db)
  const source = sql`(select ${workspace.requestedSource} from ${workspace} where ${workspace.taskId} = ${tasks.id})`
  return {
    branch: sql<string>`coalesce((select ${mounts.branch} from ${mounts} where ${mounts.taskId} = ${tasks.id} and ${mounts.ordinal} = 0), (select ${workspace.taskBranch} from ${workspace} where ${workspace.taskId} = ${tasks.id}))`,
    repoPath: sql<string>`coalesce((select ${mounts.repoPath} from ${mounts} where ${mounts.taskId} = ${tasks.id} and ${mounts.ordinal} = 0), ${engineForHandle(db).jsonMemberText(source, 'repoPath')})`,
    baseCommit: sql<
      string | null
    >`case when exists (select 1 from ${mounts} where ${mounts.taskId} = ${tasks.id} and ${mounts.ordinal} = 0)
      then (select ${mounts.baseCommit} from ${mounts} where ${mounts.taskId} = ${tasks.id} and ${mounts.ordinal} = 0)
      else ${engineForHandle(db).jsonMemberText(source, 'legacyBaseCommit')} end`,
  }
}

/** The live tasks (`LIVE_WORKTREE_TASK_STATUSES`) whose worktree a backup captures, one row each. */
export async function captureWorktrees(
  db: PersistenceDb,
  stagingDirectory: string,
  options?: { readonly maxBytes?: number },
): Promise<WorktreeCaptureResult> {
  const { tasks } = tablesOf(db)
  const rows = await db
    .select({
      id: tasks.id,
      worktreePath: sql<string>`coalesce(${tasks.workspaceRootRef}, '')`,
      branch: worktreeAssetColumns(db).branch,
      repoPath: worktreeAssetColumns(db).repoPath,
      baseCommit: worktreeAssetColumns(db).baseCommit,
    })
    .from(tasks)
    .where(inArray(tasks.status, [...LIVE_WORKTREE_TASK_STATUSES]))
  return await captureWorktreeRows(rows, stagingDirectory, options)
}

/**
 * Reconstruct by the archive's task ids, reading the CURRENT row of each (paths and branch always come from the
 * database; the archive's JSON only supplies the task id).
 */
export async function reconstructWorktrees(
  db: PersistenceDb,
  extractedDirectory: string,
  work: string,
  options?: { readonly checkpoint?: (point: string) => Promise<void> },
): Promise<WorktreeReconstructResult> {
  return await reconstructWorktreeRows(
    {
      async findById(taskId: string) {
        const { tasks } = tablesOf(db)
        return await first(
          db
            .select({
              id: tasks.id,
              status: tasks.status,
              worktreePath: sql<string>`coalesce(${tasks.workspaceRootRef}, '')`,
              branch: worktreeAssetColumns(db).branch,
              repoPath: worktreeAssetColumns(db).repoPath,
            })
            .from(tasks)
            .where(eq(tasks.id, taskId)),
        )
      },
    },
    extractedDirectory,
    work,
    options,
  )
}

/** Task Execution's worktree archive member (System Operations' `WorktreeArchiveMember`, satisfied structurally). */
export function createWorktreeArchiveMember(options?: { readonly maxWorktreeBytes?: number }) {
  return Object.freeze({
    async capture(root: string, db: PersistenceDb) {
      const result = await captureWorktrees(
        db,
        root,
        options?.maxWorktreeBytes === undefined
          ? undefined
          : { maxBytes: options.maxWorktreeBytes },
      )
      // A skipped worktree is recorded (log and the backup's receipt): before the platform selection was merged the
      // PostgreSQL side dropped this result, so an over-cap worktree left no trace there.
      log.info('backup captured worktrees', {
        captured: result.captured.length,
        skipped: result.skipped.length,
      })
      return { captured: result.captured.length, skipped: result.skipped }
    },
    reconstruct: reconstructWorktrees,
    rollback: parkRestoredWorktrees,
  })
}
