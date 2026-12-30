// RFC-735: the WAL checkpoint as the daemon decides it. The maintenance service looks once a minute and queues the Worker's
// `walCheckpoint` job unless a whole-file snapshot of its session's database is in flight; the tests that used to call a
// checkpoint tick of their own drive that look. No connection, no Worker and no waiting for the minute: the calling test's
// `withScopedSpy` scope sees the timers the service starts, and is over when the beat has started.
import { uncheckedOutcomes } from './jobOutcomes'
import { DEFAULT_CONFIG } from '@agent-workflow/shared'
import {
  createMaintenanceService,
  type MaintenanceServiceOptions,
} from '@/platform/background/maintenanceService'
import type { MaintenanceRunStore } from '@/platform/background/maintenanceRunStorePort'
import type { ScopedSpyHandle } from './scopedSpy'

const LOOK_EVERY_MS = 60_000

export interface CheckpointBeat {
  /** One look of the service: did it queue a checkpoint? */
  look(): Promise<'queued' | 'skipped'>
  stop(): Promise<void>
}

export async function startCheckpointBeat(
  fileSnapshotInFlight: MaintenanceServiceOptions['fileSnapshotInFlight'],
  spies: Pick<ScopedSpyHandle, 'spy'>,
): Promise<CheckpointBeat> {
  let queued = 0
  const store = {
    async enqueue(input: { readonly jobKey: string }) {
      if (input.jobKey === 'walCheckpoint') queued += 1
      return { row: null as never, inserted: true, coalesced: false }
    },
    readProjection: async () => ({ active: null, last: null, backlog: [] }),
    failuresSinceLastSuccess: async () => [],
  } as unknown as MaintenanceRunStore
  const service = createMaintenanceService({
    provider: 'sqlite',
    appHome: '/unused/maintenance-checkpoint-beat',
    configApplied: { register: () => () => undefined },
    // A checkpoint is due as soon as a millisecond has passed since the last one that succeeded.
    loadConfig: () => ({ ...DEFAULT_CONFIG, walCheckpointIntervalMs: 1 }),
    fileSnapshotInFlight,
    jobOutcomes: uncheckedOutcomes(),
    payloadSources: {
      activeTaskIds: () => [],
      activeIntentApplyJournalIds: () => [],
      activeResourceBundleApplyIds: () => [],
      bootIntentTurnIds: () => [],
    },
    openAdmissionStore: () => ({ store }),
    startSupervisor: () => ({
      wake() {},
      live: () => ({ state: 'ready', lastHeartbeatAt: null, error: null, active: null }),
      pause: async () => undefined,
      resume: async () => undefined,
      stop: async () => undefined,
    }),
  })
  await service.captureBootSnapshot()
  const intervals = spies.spy(globalThis, 'setInterval')
  await service.start()
  const looks = intervals.mock.calls.filter((call) => call[1] === LOOK_EVERY_MS)
  if (looks.length !== 1) throw new Error(`expected one checkpoint look, found ${looks.length}`)
  const look = looks[0]![0] as () => void
  await Bun.sleep(2)
  return {
    // The service decides synchronously, at the moment of the call.
    async look() {
      const before = queued
      look()
      // The admission reaches the store within microtasks.
      await Bun.sleep(0)
      return queued > before ? 'queued' : 'skipped'
    },
    stop: () => service.stop(),
  }
}
