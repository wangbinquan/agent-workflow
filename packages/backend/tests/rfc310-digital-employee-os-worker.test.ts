import { describe, expect, test } from 'bun:test'

import { runDigitalEmployeeOsCycle } from '@/modules/digital-employee/application/osWorker'
import { runEventCenterCycle } from '@/modules/event-center/application/eventCenterWorker'

/** Records the warnings of a cycle. */
function warnings() {
  const said: Array<readonly [string, unknown]> = []
  return {
    said,
    log: { warn: (message: string, fields?: unknown) => void said.push([message, fields]) },
  }
}

describe('RFC-310 durable Digital Employee OS worker', () => {
  test('drives delivery, reaction, outbox and settlement in deterministic order', async () => {
    const calls: string[] = []
    let cycle = 0
    const { said, log } = warnings()
    const result = await runDigitalEmployeeOsCycle(
      {
        log,
        runtime: {
          async publishOneChannelResult() {
            return 'idle'
          },
          async pumpOneDelivery() {
            calls.push(`delivery:${cycle}`)
            return cycle === 0
          },
          async planOneReaction() {
            calls.push(`plan:${cycle}`)
            return cycle === 0 ? 'round-1' : null
          },
          async runOneOutbox() {
            calls.push(`outbox:${cycle}`)
            return cycle === 0 ? 'completed' : 'idle'
          },
          async dispatchOneReaction() {
            calls.push(`dispatch:${cycle}`)
            return cycle === 0 ? 'launched' : 'idle'
          },
          async inspectOneExecution() {
            calls.push(`inspect:${cycle}`)
            const result = cycle === 0 ? 'completed' : 'idle'
            cycle += 1
            return result
          },
        },
      },
      8,
    )

    expect(calls).toEqual([
      'delivery:0',
      'plan:0',
      'outbox:0',
      'dispatch:0',
      'inspect:0',
      'delivery:1',
      'plan:1',
      'outbox:1',
      'dispatch:1',
      'inspect:1',
    ])
    expect(result).toEqual({
      steps: 1,
      deliveries: 1,
      plannedRounds: 1,
      outboxSettlements: 1,
      reactionDispatches: 1,
      executionSettlements: 1,
      channelResults: 0,
      madeProgress: true,
    })
    expect(said).toEqual([])
  })

  test('is bounded even when every durable owner continuously reports progress, and says so', async () => {
    const { said, log } = warnings()
    const result = await runDigitalEmployeeOsCycle(
      {
        log,
        runtime: {
          publishOneChannelResult: async () => 'idle',
          pumpOneDelivery: async () => true,
          planOneReaction: async () => 'round',
          runOneOutbox: async () => 'completed',
          dispatchOneReaction: async () => 'idle',
          inspectOneExecution: async () => 'completed',
        },
      },
      3,
    )
    expect(result.steps).toBe(3)
    expect(result.plannedRounds).toBe(3)
    // RFC-739: the cycle knows its own budget, so it is the cycle that says when it was used up (the daemon's session
    // compared the steps with a second 32 of its own).
    expect(said).toEqual([
      [
        'digital employee OS reached its bounded step budget',
        {
          steps: 3,
          deliveries: 3,
          plannedRounds: 3,
          outboxSettlements: 3,
          reactionDispatches: 0,
          executionSettlements: 3,
          channelResults: 0,
          madeProgress: true,
        },
      ],
    ])
  })

  test('keeps the global event worker independent from employee business processing', async () => {
    const calls: string[] = []
    let cycle = 0
    const { said, log } = warnings()
    const result = await runEventCenterCycle(
      {
        log,
        // RFC-739: what a deployment's platform delivered is observed first, once per cycle, in the sources' order.
        // RFC-747: what a source could not take in is told to the round, and what waits for its next try comes back.
        sources: ['first', 'second'].map((name) => ({
          async drain(notReceived) {
            calls.push(`source:${name}`)
            notReceived(`bad event of ${name}`, 'the reason')
            return { open: [`waiting event of ${name}`] }
          },
        })),
        notReceived: (event, error) => void calls.push(`${event}: ${String(error)}`),
        worker: {
          async runOneDueObserver() {
            calls.push(`observer:${cycle}`)
            return cycle === 0 ? 'completed' : 'idle'
          },
          async runOneNotification() {
            calls.push(`notification:${cycle}`)
            const outcome = cycle === 0 ? 'completed' : 'idle'
            cycle += 1
            return outcome
          },
        },
      },
      8,
    )

    expect(calls).toEqual([
      'source:first',
      'bad event of first: the reason',
      'source:second',
      'bad event of second: the reason',
      'observer:0',
      'notification:0',
      'observer:1',
      'notification:1',
    ])
    expect(said).toEqual([])
    expect(result).toEqual({
      steps: 1,
      observerRuns: 1,
      notificationDeliveries: 1,
      madeProgress: true,
      open: ['waiting event of first', 'waiting event of second'],
    })
  })

  test('a source that fails ends the event cycle before its steps; a used-up budget is said by the cycle', async () => {
    const { said, log } = warnings()
    const notReceived = () => undefined
    let steps = 0
    const worker = {
      runOneDueObserver: async () => {
        steps += 1
        return 'completed' as const
      },
      runOneNotification: async () => 'idle' as const,
    }
    await expect(
      runEventCenterCycle({
        log,
        notReceived,
        sources: [
          {
            drain: async () => {
              throw new Error('the inbox cannot be read')
            },
          },
        ],
        worker,
      }),
    ).rejects.toThrow('the inbox cannot be read')
    expect({ steps, said }).toEqual({ steps: 0, said: [] })

    await runEventCenterCycle({ log, notReceived, sources: [], worker }, 2)
    expect({ steps, said }).toEqual({
      steps: 2,
      said: [
        [
          'event center reached its bounded step budget',
          {
            steps: 2,
            observerRuns: 2,
            notificationDeliveries: 0,
            madeProgress: true,
          },
        ],
      ],
    })
  })
})
