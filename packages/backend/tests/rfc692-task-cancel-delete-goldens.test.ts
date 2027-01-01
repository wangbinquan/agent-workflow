// RFC-692 (RFC-294 S15 batch 8) — the task cancel and the task delete keep HEAD 1ac7db6's behaviour on both engines.
//
// Why this file exists: RFC-692 moved the cancel (`cancelTaskProjection`, out of `childTaskLifecycleParticipant.ts`) and the
// delete (`deleteTask`, out of the deleted `infrastructure/taskDelete.ts`) into application over their stores
// (`infrastructure/taskCancelStore.ts`, `infrastructure/taskDeletionStore.ts`). The behaviour suites assert responses and
// rows, not statement streams, the connection a statement runs on, or the position of the slot, the stop surface, the
// timer, the ownership calls, the write permit, the participants, the claim protocol, the effects or the frames, and CI
// reaches few of the refusals, races and replays — so this file replays the goldens recorded at HEAD
// (`tests/helpers/taskCancelDeleteGoldens.ts` describes what each call keeps) and fails on any difference: a statement
// added, dropped, reordered, re-bound or moved to another connection, a port call moved across a statement, a clock or id
// draw moved, a retry budget or swallowed error changed, a frame or claim transition moved, a different response, error or
// row. `AW_RFC692_RECORD_GOLDENS=1` re-records (only ever on HEAD).
//
// RFC-722 (RFC-294 W9-C2 step 2) changed the delete on purpose and re-recorded on its candidate: every delete call now
// writes its one `task-command` log line (`ok`, or `failed` with the error code); nothing else moved — checked field by
// field against the HEAD recording (rfc722 design §6).
//
// Re-recorded in one place (2026-12-31): the cancel route hands back the task, which now says whether it can be run again
// (`canRunAgain`). Checked on both engines: without this field the old recording fits, call by call.
import { describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeEachProvider } from './helpers/eachProvider'
import {
  TASK_CANCEL_DELETE_GOLDEN_SCENARIOS,
  lastTaskCancelDeleteFullRecords,
  recordTaskCancelDeleteGolden,
  type TaskCancelDeleteGoldenCall,
} from './helpers/taskCancelDeleteGoldens'

const FIXTURE = join(import.meta.dir, 'fixtures', 'rfc692-task-cancel-delete-goldens.json')
const RECORD = process.env['AW_RFC692_RECORD_GOLDENS'] === '1'
/** Gate-only: the full normalized records of every call, for the deep comparison (never committed). */
const FULL_DUMP = process.env['AW_RFC692_FULL_DUMP']
type Goldens = Record<string, Record<string, readonly TaskCancelDeleteGoldenCall[]>>
const goldens: Goldens = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Goldens

describe('RFC-692 goldens: the fixture covers every scenario on both engines', () => {
  test('every scenario has a recording per engine, and nothing is recorded that no scenario makes', () => {
    if (RECORD) return
    for (const engine of ['sqlite', 'postgresql'])
      expect(Object.keys(goldens[engine] ?? {}).sort()).toEqual(
        [...TASK_CANCEL_DELETE_GOLDEN_SCENARIOS].sort(),
      )
  })
})

describeEachProvider('RFC-692 task cancel and delete goldens', (harness) => {
  for (const name of TASK_CANCEL_DELETE_GOLDEN_SCENARIOS) {
    test(
      name,
      async () => {
        const engine = harness.applicationBinding.provider
        const recorded = await recordTaskCancelDeleteGolden(harness, name)
        if (FULL_DUMP !== undefined) {
          const path = `${FULL_DUMP}.${engine}.json`
          let current: Record<string, unknown> = {}
          try {
            current = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
          } catch {
            // The first scenario of a run starts the dump.
          }
          current[name] = lastTaskCancelDeleteFullRecords()
          writeFileSync(path, `${JSON.stringify(current, null, 1)}\n`)
        }
        if (RECORD) {
          const current = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Goldens
          current[engine] = { ...(current[engine] ?? {}), [name]: recorded }
          writeFileSync(FIXTURE, `${JSON.stringify(current, null, 1)}\n`)
          return
        }
        expect(recorded).toEqual(goldens[engine]![name]!)
      },
      120_000,
    )
  }
})
