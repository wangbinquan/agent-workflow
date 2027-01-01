// RFC-694 (RFC-294 S15 batch 9) — the task resume, the repository preparation retry and RFC-681's two guards keep HEAD
// c5d064a's behaviour on both engines.
//
// Why this file exists: RFC-694 moved the resume (`resumeTaskProjection` and its prepare / drive phases, out of
// `childTaskLifecycleParticipant.ts`), the repository preparation retry (out of the deleted
// `infrastructure/repositoryPreparationRetryCommand.ts`), the task history executable check (out of
// `taskRecoveryOperations.ts`) and the frozen trigger preflight (out of the deleted `frozenTaskTriggerPreflight.ts`) into
// application over one continuation store (`infrastructure/taskContinuationStore.ts`) and one history fragment. The
// behaviour suites assert responses and rows, not statement streams, the connection a statement runs on, the position of
// the fences, the generation, the continuation submit, the publication, the coordinator profile, the effects or the
// logger they write under, and CI reaches few of the refusals, races and replays — so this file replays the goldens
// recorded at HEAD (`tests/helpers/taskResumeRetryGoldens.ts` describes what each call keeps) and fails on any difference:
// a statement added, dropped, reordered, re-bound or moved to another connection, a port or effect call moved across a
// statement, a clock or id draw moved or repeated on a replay, a different response, error, row or log line.
// `AW_RFC694_RECORD_GOLDENS=1` re-records (only ever on HEAD).
//
// RFC-734 step 7 re-recorded: the live status writer's read (R09) has three columns less, because it no longer brings a terminal
// task back itself. Checked on the unhashed recordings of both engines: that statement's text is all that moved.
//
// R11 and T04 were re-recorded on 2026-12-31: the task that a resume hands back says whether it can be run again (`canRunAgain`).
// Without that field every recording replayed on both engines; only the digests of those responses moved.
// 2026-12-24: T04's two boot candidate reads join owner state and omit workgroup configuration. Both engines'
// full records agree with dab7fd8b4 on every other field, including bindings, connections, events and row diffs.
import { describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeEachProvider } from './helpers/eachProvider'
import {
  TASK_RESUME_RETRY_GOLDEN_SCENARIOS,
  lastTaskResumeRetryFullRecords,
  recordTaskResumeRetryGolden,
  type TaskResumeRetryGoldenCall,
} from './helpers/taskResumeRetryGoldens'

const FIXTURE = join(import.meta.dir, 'fixtures', 'rfc694-task-resume-retry-goldens.json')
const RECORD = process.env['AW_RFC694_RECORD_GOLDENS'] === '1'
/** Gate-only: the full normalized records of every call, for the deep comparison (never committed). */
const FULL_DUMP = process.env['AW_RFC694_FULL_DUMP']
type Goldens = Record<string, Record<string, readonly TaskResumeRetryGoldenCall[]>>
const goldens: Goldens = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Goldens

describe('RFC-694 goldens: the fixture covers every scenario on both engines', () => {
  test('every scenario has a recording per engine, and nothing is recorded that no scenario makes', () => {
    if (RECORD) return
    for (const engine of ['sqlite', 'postgresql'])
      expect(Object.keys(goldens[engine] ?? {}).sort()).toEqual(
        [...TASK_RESUME_RETRY_GOLDEN_SCENARIOS].sort(),
      )
  })
})

describeEachProvider('RFC-694 task resume and repository preparation retry goldens', (harness) => {
  for (const name of TASK_RESUME_RETRY_GOLDEN_SCENARIOS) {
    test(
      name,
      async () => {
        const engine = harness.applicationBinding.provider
        const recorded = await recordTaskResumeRetryGolden(harness, name)
        if (FULL_DUMP !== undefined) {
          const path = `${FULL_DUMP}.${engine}.json`
          let current: Record<string, unknown> = {}
          try {
            current = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
          } catch {
            // The first scenario of a run starts the dump.
          }
          current[name] = lastTaskResumeRetryFullRecords()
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
