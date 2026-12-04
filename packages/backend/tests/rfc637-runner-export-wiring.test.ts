// RFC-637 §3.5 / §3.6: what the run hands the receipt export. The export needs to know whether the
// journal already holds this run's `receipt-export.json`: v0.20.0 could store an export of the
// earlier format in the new database and then fail to publish it (a hosted callback takes 32 MiB
// at most), and such an export must be replaced, while one the journal holds stays bound to the
// activation. It also gets the operation's artifact store (a hosted deployment keeps the files
// there) and the progress callback (the export reports how many rows it has written).
import { afterEach, describe, expect, test } from 'bun:test'
import { createEpochSwitchApplication } from '@/modules/system-operations/application/epochSwitch/application'
import { directSwitchFixture, type DirectSwitchFixture } from './helpers/rfc626DirectSwitch'
import { plannedFixture } from './helpers/rfc395V3SwitchFixture'

const fixtures: DirectSwitchFixture[] = []
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close()
})
function fixture(): DirectSwitchFixture {
  const f = directSwitchFixture()
  fixtures.push(f)
  return f
}

describe('RFC-637 —— 编排交给回执导出的入参', () => {
  test('first export: not yet in the journal, with the artifact store and the progress callback', async () => {
    const f = fixture()
    expect((await f.start()).outcome).toBe('done')
    expect(f.seen.exportReceipts).toHaveLength(1)
    const input = f.seen.exportReceipts[0]!
    expect(input.exportPublished).toBe(false)
    expect(input.artifacts).toBeDefined()
    expect(input.progress).toBe(f.deps.progress)
    expect(input.operationRoot).toBe(f.deps.journal.operationRoot(f.operationId))
  })

  test('a run killed after the journal took the export says so when it exports again', async () => {
    const f = fixture()
    f.killAt({ fault: 'after-receipt-export' })
    expect((await f.start()).outcome).toBe('error')
    f.disarm()
    expect((await f.start()).outcome).toBe('done')
    expect(f.seen.exportReceipts.map((input) => input.exportPublished)).toEqual([false, true])
  })

  // The manual (staged) flow exports at its own call site; hosted and manual runs take it
  // (implementation gate P2-1).
  test('manual run: the staged call hands over the same three inputs', async () => {
    const f = await plannedFixture()
    try {
      await f.app.run({ operationId: f.operationId, approve: f.plan.plan.approvalDigest })
      expect(f.control.exportInputs).toHaveLength(1)
      const input = f.control.exportInputs[0]!
      expect(input.exportPublished).toBe(false)
      expect(input.artifacts).toBeDefined()
      expect(input.progress).toBe(f.deps.progress)
      expect(input.operationRoot).toBe(f.deps.journal.operationRoot(f.operationId))
    } finally {
      f.close()
    }
  })

  test('manual run killed after the journal took the export says so when it exports again', async () => {
    const f = await plannedFixture()
    try {
      let fired = false
      f.control.inject = (point) => {
        if (!fired && point === 'after-receipt-export') {
          fired = true
          throw new Error('crash:after-receipt-export')
        }
      }
      await expect(
        f.app.run({ operationId: f.operationId, approve: f.plan.plan.approvalDigest }),
      ).rejects.toThrow('crash:after-receipt-export')
      const resumed = await createEpochSwitchApplication(f.deps).run({
        operationId: f.operationId,
        approve: f.plan.plan.approvalDigest,
      })
      expect(resumed.phase).toBe('activated')
      expect(f.control.exportInputs.map((input) => input.exportPublished)).toEqual([false, true])
    } finally {
      f.close()
    }
  })
})
