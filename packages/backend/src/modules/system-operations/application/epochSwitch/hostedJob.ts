// RFC-739: one run of the hosted conversion job — its environment says which of nine actions the platform wants, and it ends
// with one line for the platform: the plan to approve, or the receipt of what was done. The platform supplies persistent
// artifacts, freeze confirmation and switch observation; the assembly hands them in behind `compose`.
import type { EpochSwitchApplication } from '../../public/commands'
import { EpochOperationIdSchema, EpochSwitchError } from '../../domain/epochSwitch/model'
import {
  hostedBackupBelowFloor,
  hostedDatabaseBelowFloor,
  sourceVersionUnsupported,
  type UpgradeFloor,
} from '../../domain/epochSwitch/upgradeFloor'

type Environment = Readonly<Record<string, string | undefined>>

export interface HostedEpochJobContract {
  operationId: string
  action:
    | 'plan'
    | 'acknowledge'
    | 'run'
    | 'new-run'
    | 'verify'
    | 'rollback'
    | 'restore'
    | 'discard'
    | 'complete'
  approve: string | undefined
  /**
   * RFC-395 user ruling: stranded legacy code work is archived only after an operator confirms
   * each item explicitly. The hosted Job takes the same input as the standalone CLI.
   */
  acknowledgement: { items: readonly string[]; by: string; reason: string } | undefined
  sourceGenerationId: string
  freezeReference: string | undefined
  restoreReference: string | undefined
  scratchRoot: string
  env: Environment
}
export function parseHostedEpochJob(
  env: Environment,
  action?: HostedEpochJobContract['action'],
): HostedEpochJobContract {
  const requireValue = (name: string) => {
    const value = env[name]
    if (!value) throw new EpochSwitchError(`v3-hosted-env-required:${name}`)
    return value
  }
  const selected = action ?? env.CS_DATABASE_MIGRATION_ACTION ?? 'plan'
  if (
    ![
      'plan',
      'acknowledge',
      'run',
      'new-run',
      'verify',
      'rollback',
      'restore',
      'discard',
      'complete',
    ].includes(selected)
  )
    throw new EpochSwitchError('v3-hosted-action-invalid')
  requireValue('CS_DATABASE_MIGRATION_TARGET_URL')
  // acknowledge replaces the plan, which reads the source again.
  if (
    ['plan', 'acknowledge', 'run', 'new-run'].includes(selected) &&
    !env.CS_DATABASE_RESTORE_REFERENCE
  )
    requireValue('CS_DATABASE_MIGRATION_SOURCE_URL')
  if (['run', 'rollback'].includes(selected)) requireValue('CS_DATABASE_MIGRATION_FREEZE_REFERENCE')
  if (selected === 'restore') requireValue('CS_DATABASE_RESTORE_REFERENCE')
  if (selected === 'discard' && env.CS_DATABASE_MIGRATION_CONFIRM !== 'discard')
    throw new EpochSwitchError('v3-hosted-discard-confirm-required')
  // One plan item id per line or comma; every acknowledged item is named, never selected in bulk.
  const acknowledgedItems = (env.CS_DATABASE_MIGRATION_ACKNOWLEDGE_ITEMS ?? '')
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  if (selected === 'acknowledge' && acknowledgedItems.length === 0)
    throw new EpochSwitchError('v3-hosted-env-required:CS_DATABASE_MIGRATION_ACKNOWLEDGE_ITEMS')
  return {
    operationId: EpochOperationIdSchema.parse(requireValue('CS_DATABASE_MIGRATION_OPERATION_ID')),
    action: selected as HostedEpochJobContract['action'],
    approve: env.CS_DATABASE_MIGRATION_APPROVE,
    acknowledgement:
      selected === 'acknowledge'
        ? {
            items: acknowledgedItems,
            by: requireValue('CS_DATABASE_MIGRATION_ACKNOWLEDGE_BY'),
            reason: requireValue('CS_DATABASE_MIGRATION_ACKNOWLEDGE_REASON'),
          }
        : undefined,
    sourceGenerationId: requireValue('CS_DATABASE_MIGRATION_SOURCE_GENERATION'),
    freezeReference: env.CS_DATABASE_MIGRATION_FREEZE_REFERENCE,
    restoreReference: env.CS_DATABASE_RESTORE_REFERENCE,
    scratchRoot: env.CS_DATABASE_MIGRATION_SCRATCH_ROOT ?? '/tmp/agent-workflow-epoch-migration',
    env,
  }
}
export interface HostedEpochJobHandle {
  application: EpochSwitchApplication
  close(): Promise<void>
}
export interface HostedEpochJobEntryDependencies {
  /** Null: this release still converts. */
  readonly floor: UpgradeFloor | null
  compose(contract: HostedEpochJobContract): Promise<HostedEpochJobHandle>
}

/**
 * The platform asks for these only when there is something of the previous format to convert, so no database and no backup
 * is opened to say no. What accepts or undoes a switch that was made stays.
 */
const CONVERTING: readonly HostedEpochJobContract['action'][] = [
  'plan',
  'acknowledge',
  'run',
  'new-run',
  'restore',
]

async function executeHostedJob(
  contract: HostedEpochJobContract,
  deps: HostedEpochJobEntryDependencies,
): Promise<string> {
  if (deps.floor && CONVERTING.includes(contract.action))
    throw sourceVersionUnsupported(
      contract.restoreReference
        ? hostedBackupBelowFloor(deps.floor)
        : hostedDatabaseBelowFloor(deps.floor),
    )
  const handle = await deps.compose(contract)
  try {
    const app = handle.application
    if (contract.action === 'restore') {
      const plan = await app.restoreBackup({
        artifact: contract.restoreReference!,
        target: { provider: 'postgresql' },
        scratchUrlEnv: contract.env.CS_DATABASE_MIGRATION_SCRATCH_URL
          ? 'CS_DATABASE_MIGRATION_SCRATCH_URL'
          : undefined,
      })
      return `CS_DATABASE_MIGRATION_PLAN=${JSON.stringify(plan)}`
    }
    if (contract.action === 'acknowledge') {
      // Returns the replacement plan; the operator approves its new approval digest with `run`.
      const plan = await app.acknowledge({
        operationId: contract.operationId,
        ...contract.acknowledgement!,
      })
      return `CS_DATABASE_MIGRATION_PLAN=${JSON.stringify(plan)}`
    }
    if (contract.action === 'plan') {
      const list = await app.status({})
      const exists =
        Array.isArray(list) && list.some((entry) => entry.operationId === contract.operationId)
      const plan = await app.plan({
        ...(exists ? { operationId: contract.operationId } : {}),
        target: { provider: 'postgresql' },
        scratchUrlEnv: contract.env.CS_DATABASE_MIGRATION_SCRATCH_URL
          ? 'CS_DATABASE_MIGRATION_SCRATCH_URL'
          : undefined,
      })
      return `CS_DATABASE_MIGRATION_PLAN=${JSON.stringify(plan)}`
    }
    const input = { operationId: contract.operationId }
    const status =
      contract.action === 'complete'
        ? await app.complete(input)
        : contract.action === 'discard'
          ? await app.discard({ ...input, confirm: true })
          : contract.action === 'verify'
            ? await app.verify(input)
            : contract.action === 'rollback'
              ? await app.rollback(input)
              : await app.run({
                  ...input,
                  approve: contract.approve,
                  newRun: contract.action === 'new-run',
                })
    if (status.status === 'awaiting-approval') {
      if (!status.approval) throw new EpochSwitchError('v3-approval-request-missing')
      return `CS_DATABASE_MIGRATION_PLAN=${JSON.stringify(status.approval)}`
    }
    const receipt = await app.receipt({
      ...input,
      kind: ['verify', 'complete'].includes(contract.action)
        ? 'switch'
        : ['rollback', 'discard'].includes(contract.action)
          ? 'rollback'
          : 'activation',
    })
    return `CS_DATABASE_MIGRATION_RECEIPT=${receipt.json}`
  } finally {
    await handle.close()
  }
}
export async function runHostedEpochSwitchJob(
  env: Environment,
  deps: HostedEpochJobEntryDependencies,
): Promise<string> {
  return executeHostedJob(parseHostedEpochJob(env), deps)
}
export async function verifyHostedEpochSwitch(
  env: Environment,
  deps: HostedEpochJobEntryDependencies,
): Promise<string> {
  return executeHostedJob(parseHostedEpochJob(env, 'verify'), deps)
}
export async function restoreHostedEpoch1Backup(
  env: Environment,
  deps: HostedEpochJobEntryDependencies,
): Promise<string> {
  return executeHostedJob(parseHostedEpochJob(env, 'restore'), deps)
}
