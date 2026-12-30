// RFC-739 §12.1: the contract between the platform and the hosted conversion job. The platform starts the job with an action
// in its environment and reads one line of its output; each of the nine actions is one row here — which variables it cannot
// do without, what it asks of the switch, and which line it ends with. (`rfc395-v3-hosted-job` runs the job on real
// databases.) RFC-749: a release with a floor refuses the five that convert; the rows are those of a job without one.
import { describe, expect, test } from 'bun:test'
import {
  parseHostedEpochJob,
  restoreHostedEpoch1Backup,
  runHostedEpochSwitchJob,
  verifyHostedEpochSwitch,
  type HostedEpochJobContract,
  type HostedEpochJobEntryDependencies,
} from '@/modules/system-operations/application/epochSwitch/hostedJob'
import { UPGRADE_FLOOR } from '@/modules/system-operations/domain/epochSwitch/upgradeFloor'
import type { EpochSwitchApplication } from '@/modules/system-operations/public/commands'
import type {
  EpochSwitchPlanView,
  EpochSwitchStatusView,
  EpochSwitchSummaryView,
} from '@/modules/system-operations/public/types'

type Action = HostedEpochJobContract['action']
type Environment = Readonly<Record<string, string | undefined>>

const OPERATION = 'dbm_e2_hosted_actions'
/** What every action needs. */
const BASE = {
  CS_DATABASE_MIGRATION_OPERATION_ID: OPERATION,
  CS_DATABASE_MIGRATION_TARGET_URL: 'postgresql://target.invalid/target',
  CS_DATABASE_MIGRATION_SOURCE_GENERATION: 'dbg_hosted_actions',
} as const
const SOURCE = {
  CS_DATABASE_MIGRATION_SOURCE_URL: 'postgresql://source.invalid/source',
} as const
const FREEZE = { CS_DATABASE_MIGRATION_FREEZE_REFERENCE: 'freeze-ack' } as const
/** What an action needs besides. */
const NEEDS: Readonly<Record<Action, Readonly<Record<string, string>>>> = {
  plan: SOURCE,
  acknowledge: {
    ...SOURCE,
    CS_DATABASE_MIGRATION_ACKNOWLEDGE_ITEMS: 'item-a\nitem-b',
    CS_DATABASE_MIGRATION_ACKNOWLEDGE_BY: 'operator',
    CS_DATABASE_MIGRATION_ACKNOWLEDGE_REASON: 'archive retired work',
  },
  run: { ...SOURCE, ...FREEZE },
  'new-run': SOURCE,
  verify: {},
  rollback: FREEZE,
  restore: { CS_DATABASE_RESTORE_REFERENCE: 'backup://epoch-1' },
  discard: { CS_DATABASE_MIGRATION_CONFIRM: 'discard' },
  complete: {},
}
const ACTIONS = Object.keys(NEEDS) as Action[]
const environmentOf = (action: Action): Environment => ({
  ...BASE,
  ...NEEDS[action],
  CS_DATABASE_MIGRATION_ACTION: action,
})

const PLAN = { operationId: OPERATION, plan: { digest: 'sha256:plan' } } as EpochSwitchPlanView

/** The switch of a job, which writes down what the job asks of it. */
function job(
  input: { readonly status?: Partial<EpochSwitchStatusView>; readonly known?: string[] } = {},
) {
  const calls: unknown[] = []
  const contracts: HostedEpochJobContract[] = []
  let closed = 0
  const status = { operationId: OPERATION, status: 'running', ...input.status }
  const planned = (command: string) => async (request: unknown) => {
    calls.push([command, request])
    return PLAN
  }
  const switched = (command: string) => async (request: unknown) => {
    calls.push([command, request])
    return status as EpochSwitchStatusView
  }
  const application: EpochSwitchApplication = {
    plan: planned('plan'),
    acknowledge: planned('acknowledge'),
    withdrawAcknowledgements: planned('withdrawAcknowledgements'),
    restoreBackup: planned('restoreBackup'),
    run: switched('run'),
    verify: switched('verify'),
    rollback: switched('rollback'),
    complete: switched('complete'),
    discard: switched('discard'),
    status: async (request) => {
      calls.push(['status', request])
      return (input.known ?? []).map((operationId) => ({ operationId }) as EpochSwitchSummaryView)
    },
    receipt: async (request) => {
      calls.push(['receipt', request])
      return { path: null, json: `{"kind":"${request.kind}"}` }
    },
    trace: async () => {
      throw new Error('a hosted job does not trace')
    },
  }
  const deps: HostedEpochJobEntryDependencies = {
    floor: null,
    async compose(contract) {
      contracts.push(contract)
      return { application, close: async () => void closed++ }
    },
  }
  return { calls, contracts, deps, closings: () => closed }
}

const PLAN_LINE = `CS_DATABASE_MIGRATION_PLAN=${JSON.stringify(PLAN)}`
const receiptLine = (kind: string) => `CS_DATABASE_MIGRATION_RECEIPT={"kind":"${kind}"}`
const operation = { operationId: OPERATION }
const postgresql = { target: { provider: 'postgresql' }, scratchUrlEnv: undefined }

/** What each action asks of the switch, in order, and the line the platform reads. */
const CONTRACT: Readonly<Record<Action, { calls: unknown[]; line: string }>> = {
  plan: {
    calls: [
      ['status', {}],
      ['plan', postgresql],
    ],
    line: PLAN_LINE,
  },
  acknowledge: {
    calls: [
      [
        'acknowledge',
        {
          ...operation,
          items: ['item-a', 'item-b'],
          by: 'operator',
          reason: 'archive retired work',
        },
      ],
    ],
    line: PLAN_LINE,
  },
  restore: {
    calls: [['restoreBackup', { artifact: 'backup://epoch-1', ...postgresql }]],
    line: PLAN_LINE,
  },
  run: {
    calls: [
      ['run', { ...operation, approve: undefined, newRun: false }],
      ['receipt', { ...operation, kind: 'activation' }],
    ],
    line: receiptLine('activation'),
  },
  'new-run': {
    calls: [
      ['run', { ...operation, approve: undefined, newRun: true }],
      ['receipt', { ...operation, kind: 'activation' }],
    ],
    line: receiptLine('activation'),
  },
  verify: {
    calls: [
      ['verify', operation],
      ['receipt', { ...operation, kind: 'switch' }],
    ],
    line: receiptLine('switch'),
  },
  complete: {
    calls: [
      ['complete', operation],
      ['receipt', { ...operation, kind: 'switch' }],
    ],
    line: receiptLine('switch'),
  },
  rollback: {
    calls: [
      ['rollback', operation],
      ['receipt', { ...operation, kind: 'rollback' }],
    ],
    line: receiptLine('rollback'),
  },
  discard: {
    calls: [
      ['discard', { ...operation, confirm: true }],
      ['receipt', { ...operation, kind: 'rollback' }],
    ],
    line: receiptLine('rollback'),
  },
}

/** The code a job refuses its environment with; null when it accepts it. */
function refusal(env: Environment): string | null {
  try {
    parseHostedEpochJob(env)
    return null
  } catch (error) {
    return (error as { code?: string }).code ?? String(error)
  }
}

describe('RFC-739 — the actions of the hosted conversion job', () => {
  for (const action of ACTIONS)
    test(`${action}: what it asks of the switch, and the line it ends with`, async () => {
      const f = job()
      expect(await runHostedEpochSwitchJob(environmentOf(action), f.deps)).toBe(
        CONTRACT[action].line,
      )
      expect(f.calls).toEqual(CONTRACT[action].calls)
      expect(f.contracts.map((contract) => contract.action)).toEqual([action])
      expect(f.closings()).toBe(1)
    })

  for (const action of ACTIONS)
    test(`${action}: refuses to start without one of its variables, before anything is opened`, async () => {
      const env = environmentOf(action)
      expect(refusal(env)).toBeNull()
      const needed = Object.keys({ ...BASE, ...NEEDS[action] })
      expect(
        Object.fromEntries(needed.map((name) => [name, refusal({ ...env, [name]: '' })])),
      ).toEqual(
        Object.fromEntries(
          needed.map((name) => [
            name,
            name === 'CS_DATABASE_MIGRATION_CONFIRM'
              ? 'v3-hosted-discard-confirm-required'
              : `v3-hosted-env-required:${name}`,
          ]),
        ),
      )
      const f = job()
      await expect(
        runHostedEpochSwitchJob({ ...env, CS_DATABASE_MIGRATION_TARGET_URL: undefined }, f.deps),
      ).rejects.toThrow('v3-hosted-env-required:CS_DATABASE_MIGRATION_TARGET_URL')
      expect(f.contracts).toEqual([])
    })

  // What opens the source, the target and the backup is behind `compose`, so an action that never gets there changed nothing.
  const DATABASE =
    'This database has the format of a release before v0.20.0. It was not changed. Deploy the release built from v0.20.1, complete its database job and let it serve once, then deploy this release.'
  const BACKUP =
    'This backup has the database format of a version before v0.20.0, and this version restores backups made by v0.20.0 or later. Nothing was restored. Restore it with the release built from v0.20.1, complete its database job and let it serve once, then deploy this release.'
  const REFUSED: Readonly<Partial<Record<Action, string>>> = {
    plan: DATABASE,
    acknowledge: DATABASE,
    run: DATABASE,
    'new-run': DATABASE,
    restore: BACKUP,
  }
  for (const action of ACTIONS)
    test(`${action}: with a floor ${REFUSED[action] ? 'it says what to deploy instead, and opens nothing' : 'it does what it always did'}`, async () => {
      const f = job()
      const run = (env: Environment) =>
        runHostedEpochSwitchJob(env, { ...f.deps, floor: UPGRADE_FLOOR })
      const refused = REFUSED[action]
      if (refused === undefined) {
        expect(await run(environmentOf(action))).toBe(CONTRACT[action].line)
        expect(f.calls).toEqual(CONTRACT[action].calls)
        return
      }
      await expect(run(environmentOf(action))).rejects.toMatchObject({
        code: 'source-version-unsupported',
        message: refused,
      })
      // An operation that converts a backup is told about the backup, whichever of its steps the platform asks for.
      await expect(run({ ...environmentOf(action), ...NEEDS.restore })).rejects.toThrow(BACKUP)
      expect([f.contracts.length, f.closings()]).toEqual([0, 0])
    })

  test('without an action the job plans; an unknown one is refused', () => {
    const env = { ...BASE, ...SOURCE }
    expect(parseHostedEpochJob(env).action).toBe('plan')
    expect(refusal({ ...env, CS_DATABASE_MIGRATION_ACTION: 'convert' })).toBe(
      'v3-hosted-action-invalid',
    )
  })

  test('verify and restore have entries of their own, whatever the environment asks for', async () => {
    const f = job()
    const env = { ...environmentOf('run'), ...NEEDS.restore }
    expect(await verifyHostedEpochSwitch(env, f.deps)).toBe(CONTRACT.verify.line)
    expect(await restoreHostedEpoch1Backup(env, f.deps)).toBe(CONTRACT.restore.line)
    expect(f.contracts.map((contract) => contract.action)).toEqual(['verify', 'restore'])
    expect(f.closings()).toBe(2)
  })

  test('a source is not asked for when an old backup is what gets converted', () => {
    for (const action of ['plan', 'acknowledge', 'run', 'new-run'] as const) {
      const { CS_DATABASE_MIGRATION_SOURCE_URL: _absent, ...rest } = environmentOf(action)
      expect(refusal({ ...rest, ...NEEDS.restore })).toBeNull()
    }
  })

  test('a plan of an operation the target does not know starts it, whichever others the target knows', async () => {
    const f = job({ known: ['dbm_e2_another_operation'] })
    await runHostedEpochSwitchJob(environmentOf('plan'), f.deps)
    expect(f.calls).toEqual(CONTRACT.plan.calls)
  })

  test('one acknowledged item is enough, none is not', () => {
    const env = (items: string) => ({
      ...environmentOf('acknowledge'),
      CS_DATABASE_MIGRATION_ACKNOWLEDGE_ITEMS: items,
    })
    expect(parseHostedEpochJob(env(' item-a ,')).acknowledgement?.items).toEqual(['item-a'])
    expect(parseHostedEpochJob(env('a,b')).acknowledgement?.items).toEqual(['a', 'b'])
    expect(refusal(env(' ,\n'))).toBe(
      'v3-hosted-env-required:CS_DATABASE_MIGRATION_ACKNOWLEDGE_ITEMS',
    )
  })

  test('a plan of an operation the target already knows continues it, and a scratch database is passed by name', async () => {
    const f = job({ known: ['dbm_e2_another_operation', OPERATION] })
    const env = {
      ...environmentOf('plan'),
      CS_DATABASE_MIGRATION_SCRATCH_URL: 'postgresql://scratch.invalid/scratch',
    }
    await runHostedEpochSwitchJob(env, f.deps)
    const scratchUrlEnv = 'CS_DATABASE_MIGRATION_SCRATCH_URL'
    expect(f.calls.at(-1)).toEqual(['plan', { ...operation, ...postgresql, scratchUrlEnv }])
    await restoreHostedEpoch1Backup({ ...env, ...NEEDS.restore }, f.deps)
    expect(f.calls.at(-1)).toEqual([
      'restoreBackup',
      { artifact: 'backup://epoch-1', ...postgresql, scratchUrlEnv },
    ])
  })

  test('a run that waits for approval ends with what is to be approved, not with a receipt', async () => {
    const approval = {
      operationId: OPERATION,
      runId: 'emr_2',
      planDigest: 'sha256:plan',
      approvalDigest: 'sha256:approval',
      planPath: null,
    }
    const waiting = job({ status: { status: 'awaiting-approval', approval } })
    const env = { ...environmentOf('run'), CS_DATABASE_MIGRATION_APPROVE: 'sha256:first' }
    expect(await runHostedEpochSwitchJob(env, waiting.deps)).toBe(
      `CS_DATABASE_MIGRATION_PLAN=${JSON.stringify(approval)}`,
    )
    expect(waiting.calls).toEqual([
      ['run', { ...operation, approve: 'sha256:first', newRun: false }],
    ])
    const silent = job({ status: { status: 'awaiting-approval', approval: undefined } })
    await expect(runHostedEpochSwitchJob(env, silent.deps)).rejects.toThrow(
      'v3-approval-request-missing',
    )
    expect(silent.closings()).toBe(1)
  })

  test('what the platform froze and what it kept reach the switch as they were named', () => {
    expect(parseHostedEpochJob(environmentOf('run')).freezeReference).toBe('freeze-ack')
    expect(parseHostedEpochJob(environmentOf('restore'))).toMatchObject({
      restoreReference: 'backup://epoch-1',
      freezeReference: undefined,
    })
  })

  test('the files of the job go to the directory it was given, or to the usual one', () => {
    const env = environmentOf('verify')
    expect(parseHostedEpochJob(env)).toMatchObject({
      scratchRoot: '/tmp/agent-workflow-epoch-migration',
      sourceGenerationId: 'dbg_hosted_actions',
      freezeReference: undefined,
      env,
    })
    expect(
      parseHostedEpochJob({ ...env, CS_DATABASE_MIGRATION_SCRATCH_ROOT: '/job' }).scratchRoot,
    ).toBe('/job')
  })
})
