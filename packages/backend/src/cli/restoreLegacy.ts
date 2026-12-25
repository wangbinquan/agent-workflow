// RFC-739: `restore` of a backup from before the epoch switch. Such an archive is not restored but converted, and `restore`
// only plans that: the operator reviews the plan and runs it.
import type { EpochSwitchApplication } from '@/modules/system-operations/public/commands'

export interface LegacyRestoreDeps {
  /** The verb of the operator goes along: a refusal repeats it. */
  classify(request: {
    readonly artifact: string
    readonly operation: 'restore' | 'stage'
    readonly skipIntegrityCheck: boolean
  }): Promise<'epoch1' | 'epoch2'>
  composeSwitchCommand(): Pick<EpochSwitchApplication, 'restoreBackup'>
}

/** The plan and the command that runs it, or null for a backup `restore` takes as it is. */
export async function restoreLegacyBackup(
  request: {
    readonly artifact: string
    readonly contentRoot: string | undefined
    readonly flags: ReadonlySet<string>
  },
  deps: LegacyRestoreDeps,
): Promise<string | null> {
  const { artifact, contentRoot, flags } = request
  const epoch = await deps.classify({
    artifact,
    operation: flags.has('--stage') ? 'stage' : 'restore',
    skipIntegrityCheck: flags.has('--skip-integrity-check'),
  })
  if (epoch !== 'epoch1') return null
  if (flags.has('--stage'))
    throw new Error(
      'epoch-1 backup requires offline db migration restore-backup; --stage is unavailable',
    )
  const plan = await deps.composeSwitchCommand().restoreBackup({
    artifact,
    restoreConfig: flags.has('--restore-config'),
    contentRoot,
  })
  return `${JSON.stringify(plan, null, 2)}\nRun db migration run ${plan.operationId} --approve ${plan.plan.approvalDigest} after reviewing this conversion plan.\n`
}
