// RFC-395 II-a A6 — 逐场景失败隔离与活动快照；真实 runner 接线见 rfc271-impl-gate-fixes。
// RFC-747：收敛的结果多一项——第一条没恢复成的记录与原因；场景没做完就抛错，不再有「返回 false」这一种说法。
import { expect, test } from 'bun:test'
import { createAtomicApplyRecovery } from '@/platform/atomic-apply/convergence'
import type { AtomicApplyRecoveryScene, AtomicApplyRow } from '@/platform/contracts/atomicApply'

function scene<Key extends string>(
  key: Key,
  rows: AtomicApplyRow[],
  calls: string[],
  warnings: unknown[],
): AtomicApplyRecoveryScene<Key> {
  return {
    key,
    now: () => 1_000_000,
    list: async () => rows,
    // RFC-401 T4：恢复先接管 claim；这里的假场景总能接管（租约判据由 rfc401-atomic-apply-lease 覆盖）。
    claim: async (row) => ({ kind: 'taken', row }),
    compareAndSet: async (row, patch) => {
      Object.assign(row, patch)
      return true
    },
    recover: async (row) => {
      calls.push(`${key}:${row.id}`)
    },
    errors: {
      abandoned: 'abandoned',
      retryable: () => 'retryable',
    },
    warn: (error) => {
      warnings.push(error)
    },
    warnScene: (error) => {
      warnings.push(error)
    },
  }
}
function row(id: string, state: AtomicApplyRow['state'] = 'prepared'): AtomicApplyRow {
  return { id, state, preparedArtifactsJson: '[]', receiptJson: null, error: null, updatedAt: 1 }
}

test.each(['clock', 'list', 'note'] as const)(
  'a scene %s failure preserves completed counts and runs the other scene',
  async (failure) => {
    const calls: string[] = [],
      warnings: unknown[] = []
    const original = new Error('scene unavailable')
    const intent = scene('intent', [row('completed', 'committed'), row('bad')], calls, warnings)
    const failing: typeof intent =
      failure === 'clock'
        ? {
            ...intent,
            now: () => {
              throw original
            },
          }
        : failure === 'list'
          ? {
              ...intent,
              list: async () => {
                throw original
              },
            }
          : {
              ...intent,
              recover: async (entry, action) => {
                if (entry.id === 'bad') throw new Error('effect failed')
                return intent.recover(entry, action)
              },
              compareAndSet: async () => {
                throw original
              },
            }
    const packageRow = row('p')
    const recovery = createAtomicApplyRecovery([
      failing,
      scene('resource-package', [packageRow], calls, warnings),
    ])
    expect(await recovery.converge({ intent: [], 'resource-package': [] })).toEqual({
      failed: 1,
      rolledForward: failure === 'note' ? 1 : 0,
      // The first thing that was not done: with nothing to be written, the end of the first record already is not.
      failure: {
        piece: failure === 'note' ? 'intent completed' : 'intent',
        code: 'job-failed',
        message: 'scene unavailable',
      },
    })
    expect(packageRow.state).toBe('failed')
    expect(warnings).toContain(original)
  },
)

test('one record that cannot be recovered keeps nobody waiting, and the first of them is named', async () => {
  const calls: string[] = [],
    warnings: unknown[] = []
  const rows = [row('good'), row('bad'), row('worse', 'committed'), row('last', 'committed')]
  const selected = scene('intent', rows, calls, warnings)
  const recovery = createAtomicApplyRecovery([
    {
      ...selected,
      recover: async (entry, action) => {
        if (entry.id === 'bad') throw new Error('the staged folder cannot be removed')
        if (entry.id === 'worse') throw new Error('the published folder is gone')
        return selected.recover(entry, action)
      },
    },
  ])
  expect(await recovery.converge({ intent: [] })).toEqual({
    failed: 1,
    rolledForward: 1,
    failure: {
      piece: 'intent bad',
      code: 'job-failed',
      message: 'the staged folder cannot be removed',
    },
  })
  expect(calls).toEqual(['intent:good', 'intent:last'])
  // Both stay as they were, for the next run.
  expect(rows.map(({ state, error }) => [state, error])).toEqual([
    ['failed', 'abandoned'],
    ['prepared', 'retryable'],
    ['committed', 'retryable'],
    ['committed', null],
  ])
})

test('missing or unknown registered activity keys fail before any recovery effect', async () => {
  const calls: string[] = [],
    warnings: unknown[] = []
  const recovery = createAtomicApplyRecovery([
    scene('intent', [row('i')], calls, warnings),
    scene('resource-package', [row('p')], calls, warnings),
  ])
  for (const active of [{ intent: [] }, { intent: [], 'resource-package': [], typo: [] }]) {
    await expect(
      recovery.converge(active as Parameters<typeof recovery.converge>[0]),
    ).rejects.toThrow('atomic-apply-active-scene-')
  }
  expect(calls).toEqual([])
  // @ts-expect-error scene keys are part of the registered contract
  const missing: Parameters<typeof recovery.converge>[0] = { intent: [] }
  // @ts-expect-error an unknown scene cannot silently replace resource-package
  const misspelled: Parameters<typeof recovery.converge>[0] = { intent: [], typo: [] }
  expect(Object.keys(missing)).toEqual(['intent'])
  expect(Object.keys(misspelled)).toEqual(['intent', 'typo'])
})
