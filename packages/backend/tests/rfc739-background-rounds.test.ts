// RFC-739 (design §2.3): what one tick of a background job does, and what it says, belongs to the module whose job it is.
// The session only names the job, its interval and the text of a tick that failed. The cycles of the employees' worker and
// of the event center are in `rfc310-digital-employee-os-worker.test.ts`, a round of the distiller in
// `rfc739-distill-configuration.test.ts`, the review checks and comparisons in `rfc737-task-round-jobs.test.ts`.
// RFC-747: a round also says which pieces of its work failed and which are still open.
import { describe, expect, test } from 'bun:test'
import { createDevelopmentMissionWakeRounds } from '@/modules/development-automation/composition/missionWakeRounds'
import {
  runWebhookSpoolReplayRound,
  type WebhookSpoolReplayResult,
} from '@/modules/integration/application/webhookSpoolReplay'
import {
  createCrewStationEventSources,
  type CrewStationEventIngress,
} from '@/modules/integration/composition/crewstationEvents'
import { createApplicationWork } from '@/platform/background/applicationWork'
import { recordedLog } from './helpers/recordedLog'

describe('the wake sweep of the development missions', () => {
  function missions(recover: () => Promise<unknown> = async () => undefined) {
    const admission = createApplicationWork()
    const done: string[] = []
    const rounds = createDevelopmentMissionWakeRounds({
      work: admission.work,
      async recover() {
        done.push('recover')
        await recover()
      },
      sweepWakes: async () => void done.push('sweep'),
    })
    return { rounds, done, admission: admission.control }
  }

  test('recovers what an earlier life left in the first round, and only sweeps in the ones after it', async () => {
    const { rounds, done } = missions()
    await rounds.run()
    await rounds.run()
    await rounds.run()
    expect(done).toEqual(['recover', 'sweep', 'sweep', 'sweep'])
  })

  test('a round that was refused has recovered nothing: the first admitted one does', async () => {
    const { rounds, done, admission } = missions()
    admission.close('provider-switch')
    // RFC-747: it did nothing, so it says nothing about a mission that failed before.
    expect(await rounds.run()).toBe('not-due')
    expect(await rounds.run()).toBe('not-due')
    expect(done).toEqual([])
    admission.reopen()
    await rounds.run()
    await rounds.run()
    expect(done).toEqual(['recover', 'sweep', 'sweep'])
  })

  test('a recovery that failed is made again by the next round, until one succeeds', async () => {
    let failures = 2
    const { rounds, done } = missions(async () => {
      if (failures-- > 0) throw new Error('a mission could not be driven')
    })
    await expect(rounds.run()).rejects.toThrow('a mission could not be driven')
    await expect(rounds.run()).rejects.toThrow('a mission could not be driven')
    await rounds.run()
    await rounds.run()
    expect(done).toEqual(['recover', 'sweep', 'recover', 'sweep', 'recover', 'sweep', 'sweep'])
  })

  test('a job that starts again owes the recovery once more', async () => {
    const { rounds, done } = missions()
    rounds.startPeriod()
    await rounds.run()
    await rounds.run()
    rounds.startPeriod()
    await rounds.run()
    await rounds.run()
    expect(done).toEqual(['recover', 'sweep', 'sweep', 'recover', 'sweep', 'sweep'])
  })
})

describe('one pass over the deliveries that waited in the spool', () => {
  const everythingReceived = async () => ({ failed: [], open: [] })
  const noDeliveryFails = (delivery: string) => {
    throw new Error(`the delivery '${delivery}' was reported as failed`)
  }
  async function said(result: WebhookSpoolReplayResult) {
    const log = recordedLog()
    const replay = { replay: async () => result, unreceived: everythingReceived }
    expect(await runWebhookSpoolReplayRound(replay, noDeliveryFails, log)).toEqual({ open: [] })
    return log.lines
  }

  test('that recorded or set aside something says what it did', async () => {
    const recorded = { replayed: 2, quarantined: 0, kept: 1, stoppedBy: 'closed' as const }
    expect(await said(recorded)).toEqual([
      { level: 'info', message: 'webhook spool replay pass', fields: recorded },
    ])
    for (const one of [
      { replayed: 1, quarantined: 0, kept: 0, stoppedBy: null },
      { replayed: 0, quarantined: 1, kept: 0, stoppedBy: null },
    ])
      expect(await said(one)).toEqual([
        { level: 'info', message: 'webhook spool replay pass', fields: one },
      ])
  })

  test('that moved nothing says nothing, whether the spool was empty or could not be recorded yet', async () => {
    expect(await said({ replayed: 0, quarantined: 0, kept: 0, stoppedBy: null })).toEqual([])
    expect(await said({ replayed: 0, quarantined: 0, kept: 3, stoppedBy: 'not-recorded' })).toEqual(
      [],
    )
  })

  test('whose spool cannot be read fails the tick', async () => {
    const log = recordedLog()
    const unreadable = {
      replay: () => Promise.reject(new Error('the spool cannot be read')),
      unreceived: everythingReceived,
    }
    await expect(runWebhookSpoolReplayRound(unreadable, noDeliveryFails, log)).rejects.toThrow(
      'the spool cannot be read',
    )
    expect(log.lines).toEqual([])
  })
})

describe("what the event center empties before a cycle of a hosted deployment's events", () => {
  const publisher = {
    observe: () => Promise.reject(new Error('nothing is observed here')),
    wakeTerminalControl: () => undefined,
  }

  test('a standalone deployment has nothing to empty', () => {
    expect(createCrewStationEventSources(null, publisher)).toEqual([])
  })

  test('a hosted one publishes what waits in its inbox, through the publisher of this application', async () => {
    const published: unknown[] = []
    const ingress: CrewStationEventIngress = {
      mount: () => undefined,
      async runPending(to) {
        published.push(to)
        return {
          worked: 3,
          failed: [{ delivery: 'shop, today', error: 'the reason' }],
          open: ['crm, yesterday'],
        }
      },
    }
    const sources = createCrewStationEventSources(ingress, publisher)
    expect(published).toEqual([])
    expect(sources).toHaveLength(1)
    // RFC-747: an event that could not be taken in is told to the round; the one that waits is still open.
    const notReceived: unknown[] = []
    const drained = await sources[0]!.drain((...failed) => void notReceived.push(failed))
    expect(drained).toEqual({ open: ['crm, yesterday'] })
    expect(notReceived).toEqual([['shop, today', 'the reason']])
    expect(published).toEqual([publisher])
    expect(published[0]).toBe(publisher)
  })
})
