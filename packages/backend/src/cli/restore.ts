// `agent-workflow restore <tarball>` — RFC-213 PR-1a cold restore.
//
// Destructive + daemon-must-be-stopped. Without --yes it prints the plan and
// stops (so a fat-fingered restore can't overwrite data); --yes applies it.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type {
  ActivateLocalRestoreCommand,
  StageRestoreCommand,
} from '@/modules/system-operations/public/commands'
import type { PlanLocalRestoreQuery } from '@/modules/system-operations/public/queries'
import type {
  LocalSystemOperationContext,
  RestoreArtifactRef,
} from '@/modules/system-operations/public/types'

export interface RestoreCommandResult {
  output: string
  status: 'ok' | 'error'
}

export interface RestoreCommandDeps {
  readonly context: LocalSystemOperationContext
  readonly planLocalRestore: PlanLocalRestoreQuery
  readonly stageRestore: StageRestoreCommand
  readonly activateLocalRestore: ActivateLocalRestoreCommand
  prepareRestoreArtifact(path: string): Promise<RestoreArtifactRef>
  releaseRestoreArtifact(ref: RestoreArtifactRef): void
}

export const RESTORE_USAGE =
  'usage: agent-workflow restore <tarball> [--yes] [--stage] [--dry-run] ' +
  '[--no-safety-backup] [--no-migrate] [--skip-integrity-check]\n' +
  '       agent-workflow restore status | resume <operationId> | rollback <operationId> | cancel\n'

/** RFC-715: the restore operation verbs (`restore status | resume | rollback | cancel`). */
export const RESTORE_OPERATION_VERBS = ['status', 'resume', 'rollback', 'cancel'] as const
export type RestoreOperationVerb = (typeof RESTORE_OPERATION_VERBS)[number]

export function isRestoreOperationVerb(value: string | undefined): value is RestoreOperationVerb {
  return (RESTORE_OPERATION_VERBS as readonly (string | undefined)[]).includes(value)
}

interface RestoreOperationLike {
  readonly payload: {
    readonly operationId: string
    readonly mode: string
    readonly provider: string
    readonly phase: string
    readonly status: string
    readonly boundGenerationId: string | null
    readonly generationId: string
    readonly times: Readonly<Record<string, number | null>>
    readonly failure: {
      readonly step: string
      readonly code: string
      readonly message: string
    } | null
    readonly endReason: string | null
    /** RFC-717: verification's skipped worktrees (only when there were some). */
    readonly result?: {
      readonly worktreesSkipped?: readonly { readonly taskId: string; readonly reason: string }[]
    } | null
    /** RFC-717: the folders a rollback parked under `restore-operations/<op>/rolled-back-worktrees/`. */
    readonly worktreesParked?: readonly string[]
    /** RFC-723: the request that accepted the operation (only when its journal recorded one). */
    readonly request?: { readonly origin: string; readonly requestId: string | null }
  }
}

/** Where the command can say parked worktrees are (the data directory, when the caller knows it). */
export interface RestoreOperationCommandOptions {
  readonly dataDirectory?: string
}

export interface RestoreOperationCommandDeps {
  status(): Promise<{
    readonly operation: RestoreOperationLike | null
    readonly rollback: { readonly eligible: boolean; readonly reason?: string } | null
  }>
  resume(operationId: string): Promise<RestoreOperationLike>
  rollback(operationId: string): Promise<RestoreOperationLike>
  cancel(): Promise<{ readonly cleared: boolean; readonly operation: RestoreOperationLike | null }>
}

const LISTED_WORKTREES = 10

function listed(items: readonly string[]): string {
  const shown = items.slice(0, LISTED_WORKTREES).join(', ')
  return items.length > LISTED_WORKTREES
    ? `${shown}, … (${items.length - LISTED_WORKTREES} more)`
    : shown
}

function describeOperation(
  operation: RestoreOperationLike,
  options: RestoreOperationCommandOptions = {},
): string[] {
  const p = operation.payload
  const time = (value: number | null | undefined) =>
    value === null || value === undefined ? '-' : new Date(value).toISOString()
  const skipped = p.result?.worktreesSkipped ?? []
  const parked = p.worktreesParked ?? []
  const parkedRoot = join(
    options.dataDirectory ?? '<data directory>',
    'restore-operations',
    p.operationId,
    'rolled-back-worktrees',
  )
  return [
    `restore operation ${p.operationId}`,
    `  mode:       ${p.mode} (${p.provider})`,
    `  status:     ${p.status}${p.endReason ? ` (${p.endReason})` : ''}`,
    `  phase:      ${p.phase}`,
    `  generation: ${p.boundGenerationId ?? '(none)'} -> ${p.generationId}`,
    `  accepted:   ${time(p.times.acceptedAt)}  staged: ${time(p.times.stagedAt)}  replaced: ${time(p.times.replacedAt)}  verified: ${time(p.times.verifiedAt)}`,
    ...(p.failure
      ? [`  failure:    ${p.failure.step} ${p.failure.code}: ${p.failure.message}`]
      : []),
    ...(skipped.length > 0
      ? [
          `  worktrees:  ${skipped.length} not rebuilt: ${listed(skipped.map((s) => `${s.taskId} (${s.reason})`))}`,
        ]
      : []),
    ...(parked.length > 0
      ? [`  parked:     ${parked.length} worktree(s) in ${parkedRoot}: ${listed(parked)}`]
      : []),
  ]
}

export async function restoreOperationCommand(
  verb: RestoreOperationVerb,
  argv: readonly string[],
  deps: RestoreOperationCommandDeps,
  options: RestoreOperationCommandOptions = {},
): Promise<RestoreCommandResult> {
  try {
    switch (verb) {
      case 'status': {
        let status: Awaited<ReturnType<typeof deps.status>>
        try {
          status = await deps.status()
        } catch (error) {
          // Report an unreadable journal instead of failing the command (design §0.8, implementation gate).
          if ((error as { code?: unknown }).code !== 'restore-operation-corrupt') throw error
          return {
            output: `restore operation journal is corrupt: ${(error as Error).message}\n`,
            status: 'error',
          }
        }
        if (status.operation === null) return { output: 'no restore operation\n', status: 'ok' }
        const lines = describeOperation(status.operation, options)
        // RFC-723: who started it — the HTTP request (with its request id) or the CLI.
        const request = status.operation.payload.request
        if (request !== undefined)
          lines.push(
            `  request:    ${request.origin}${request.requestId === null ? '' : ` (request id ${request.requestId})`}`,
          )
        if (status.rollback !== null)
          lines.push(
            `  rollback:   ${status.rollback.eligible ? 'eligible' : `not eligible (${status.rollback.reason})`}`,
          )
        return { output: `${lines.join('\n')}\n`, status: 'ok' }
      }
      case 'cancel': {
        const canceled = await deps.cancel()
        if (canceled.cleared && canceled.operation)
          return {
            output: `canceled restore operation ${canceled.operation.payload.operationId}\n`,
            status: 'ok',
          }
        return {
          output:
            canceled.operation === null
              ? 'no restore operation to cancel\n'
              : `restore operation ${canceled.operation.payload.operationId} can no longer be canceled; resume it (agent-workflow restore resume ${canceled.operation.payload.operationId}) — agent-workflow restore status shows the options\n`,
          status: canceled.operation === null ? 'ok' : 'error',
        }
      }
      case 'resume':
      case 'rollback': {
        const operationId = argv[0]
        if (operationId === undefined) return { output: RESTORE_USAGE, status: 'error' }
        const operation =
          verb === 'resume' ? await deps.resume(operationId) : await deps.rollback(operationId)
        return {
          output: `${[`restore ${verb === 'resume' ? 'resumed' : 'rolled back'}:`, ...describeOperation(operation, options)].join('\n')}\n`,
          status: 'ok',
        }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { output: `restore ${verb} failed: ${msg}\n`, status: 'error' }
  }
}

export function parseRestoreArguments(argv: readonly string[]) {
  const flags = new Set<string>()
  let artifact: string | undefined
  let contentRoot: string | undefined
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index]!
    if (value === '--content-root') {
      contentRoot = argv[++index]
      if (!contentRoot || contentRoot.startsWith('--'))
        throw new Error('--content-root requires a value')
    } else if (value.startsWith('--')) flags.add(value)
    else if (artifact === undefined) artifact = value
    else throw new Error(`unexpected restore argument: ${value}`)
  }
  return { artifact, contentRoot, flags }
}

export async function restoreCommand(
  argv: string[],
  deps: RestoreCommandDeps,
): Promise<RestoreCommandResult> {
  const { flags, artifact: tarball } = parseRestoreArguments(argv)
  if (tarball === undefined) return { output: RESTORE_USAGE, status: 'error' }
  if (!existsSync(tarball)) {
    return { output: `restore failed: no such file: ${tarball}\n`, status: 'error' }
  }

  // Keep preparation outside the result-mapping try: embedded migration-asset
  // failures historically reject the command promise rather than becoming a
  // `restore failed:` result. Composition also converts the CLI path to an
  // application artifact ref, so paths do not cross the application seam.
  const artifactRef = await deps.prepareRestoreArtifact(tarball)

  try {
    const plan = await deps.planLocalRestore.execute(deps.context, {
      artifactRef,
      skipIntegrityCheck: flags.has('--skip-integrity-check'),
    })
    const planLines = [
      `restore plan for ${tarball}:`,
      `  kind:      ${plan.backupKind ?? 'unknown (legacy backup)'}`,
      // RFC-716: the backup this archive is (its receipt, matched by the digest the door just verified).
      plan.receipt !== null
        ? `  backup id: ${plan.receipt.backupId} (verified ${new Date(plan.receipt.verifiedAt).toISOString()})`
        : flags.has('--skip-integrity-check')
          ? '  receipt:   not checked (--skip-integrity-check)'
          : '  receipt:   none (made before RFC-716, by an older binary, or copied without its .receipt.json)',
      `  direction: ${plan.direction}`,
      `  backup migration: ${plan.backupMigrationCreatedAt ?? 'unknown'}`,
      `  this binary:      ${plan.binaryMigrationCreatedAt}`,
    ]
    if (plan.direction === 'downgrade') {
      return {
        output:
          planLines.join('\n') +
          '\nrefused: the backup is NEWER than this binary; cannot downgrade.\n',
        status: 'error',
      }
    }

    const applyOpts = {
      noSafetyBackup: flags.has('--no-safety-backup'),
      noMigrate: flags.has('--no-migrate'),
      skipIntegrityCheck: flags.has('--skip-integrity-check'),
    }

    // Read-only outcomes first (impl-gate P2-15: a dry-run / plan print must not
    // be refused just because the daemon is up — nothing is changed).
    if (flags.has('--dry-run') || (!flags.has('--yes') && !flags.has('--stage'))) {
      const hint = flags.has('--dry-run')
        ? '\n(dry-run — nothing changed)\n'
        : '\nre-run with --yes to APPLY (this OVERWRITES current data).\n'
      return { output: planLines.join('\n') + hint, status: 'ok' }
    }

    // --stage: write a pending marker to apply on the NEXT daemon boot (the swap
    // then runs while the DB is closed). Safe to run WHILE the daemon is up.
    // Impl-gate P1-1: validate the tarball to the SAME depth the boot apply will
    // enforce (db.sqlite present + quick_check unless the escape hatch rides
    // along) — staging an invalid package used to arm a boot-loop brick.
    if (flags.has('--stage')) {
      const staged = await deps.stageRestore.execute(deps.context, { artifactRef, ...applyOpts })
      return {
        output:
          planLines.join('\n') +
          (staged.outcome === 'duplicate'
            ? `\nalready restored by operation ${staged.operationId} onto the live generation; nothing staged.\n`
            : `\nSTAGED as restore operation ${staged.operationId} — restart the daemon to apply (agent-workflow stop && agent-workflow start).\n`),
        status: 'ok',
      }
    }

    // Cold restore requires the daemon STOPPED. A stale/dead-pid lock (the exact
    // state after the crash that motivates a restore) must NOT block us — but a
    // LIVE daemon must (impl-gate P2-10: the old one-shot pid probe left a TOCTOU
    // window where a daemon started mid-restore and kept writing the old inode;
    // holding the daemon's own flock for the whole swap closes it).
    const res = await deps.activateLocalRestore.execute(deps.context, {
      artifactRef,
      ...applyOpts,
    })
    if (res.status === 'daemon-running') {
      return {
        output:
          `restore refused: a daemon is running (pid ${res.pid}). ` +
          `Stop it first (or use --stage to apply on next boot): agent-workflow stop\n`,
        status: 'error',
      }
    }
    if (res.status === 'lock-unavailable') {
      return {
        output:
          'restore refused: could not take the daemon lock (a daemon is starting?). ' +
          'Stop it first, or use --stage to apply on next boot.\n',
        status: 'error',
      }
    }
    const lines = [
      res.outcome === 'duplicate'
        ? 'restore already complete (the same backup was restored onto this generation; nothing done again):'
        : 'restore complete:',
      `  operation:     ${res.operationId}`,
      `  generation:    ${res.previousGenerationId ?? '(none)'} -> ${res.generationId}`,
      `  direction:     ${res.direction}`,
      `  migrated:      ${res.migrated}`,
      `  safety backup: ${res.safetyBackupPath ?? 'skipped'}`,
      `  restored:      db=${res.restored.db} config=${res.restored.config} skills=${res.restored.skills}`,
    ]
    return { output: lines.join('\n') + '\n', status: 'ok' }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { output: `restore failed: ${msg}\n`, status: 'error' }
  } finally {
    deps.releaseRestoreArtifact(artifactRef)
  }
}
