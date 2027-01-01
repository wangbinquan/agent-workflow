// RFC-681 (RFC-294 S15 batch 4a) — the task route commands keep HEAD 68a8a1b0's behaviour on both engines.
//
// Why this file exists: RFC-681 moved node retry, workflow sync (its seven gates and preview), the continuation safety, the
// manual-execution gate and the visible-workflow read from `infrastructure/taskRouteOperations.ts` to task-execution's
// application, with every statement behind a transaction-scoped session and every read / effect behind a port. Nothing
// pinned these commands' statement streams before (the behaviour suites assert outcomes, not statements, orders or
// draws), so this file replays the goldens recorded at HEAD (`tests/helpers/taskRouteCommandGoldens.ts` describes what each
// call keeps) and fails on any difference: a statement added, dropped, reordered or re-bound, a transaction boundary
// moved, a port or effect call moved across a statement, a clock or id draw added or moved, a different error, a
// different committed event identity or row change. `AW_RFC681_RECORD_GOLDENS=1` re-records (only ever on HEAD).
//
// RFC-722 (RFC-294 W9-C2 step 2) changed the escalations on purpose and re-recorded on its candidate: the escalation and
// child-cancel scenarios (R11, R16, S03–S05 and S13's escalating case) now write their `failed` event with the command's
// two ids (RFC-663's convention extended to the failure paths), so those ids and the row / statement digests covering
// them are all that moved — checked field by field against the HEAD recording (rfc722 design §6).
//
// RFC-734 step 7 removed the live status writer's own way of bringing a terminal task back, and re-recorded: the writer's read
// has three columns less, and the resume behind this command — a stand-in, here — now runs the continuation admission's
// compare-and-set instead of that writer. Checked on the unhashed recordings of both engines: those two things and the statement
// numbers after them are all that moved; every outcome, row and committed event is as recorded at HEAD.
//
// RFC-751 re-recorded R12: a retry with what follows leaves a clarify node out before it looks for the run to build on, not
// after. Checked on the unhashed recordings of both engines, all scenarios: those two reads and the numbers after them are all
// that moved; every outcome, row and committed event is as before.
//
// On 2026-12-31 a task got a field that says whether it can be run again (`canRunAgain`), and the commands that hand one back were
// re-recorded. Without that field every recording replayed on both engines; only the digests of those responses moved.
import { afterAll, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeEachProvider } from './helpers/eachProvider'
import {
  TASK_ROUTE_GOLDEN_SCENARIOS,
  disposeTaskRouteGoldenWorld,
  recordTaskRouteGolden,
  type TaskRouteGoldenCall,
} from './helpers/taskRouteCommandGoldens'

const FIXTURE = join(import.meta.dir, 'fixtures', 'rfc681-task-route-command-goldens.json')
const RECORD = process.env['AW_RFC681_RECORD_GOLDENS'] === '1'
type Goldens = Record<string, Record<string, readonly TaskRouteGoldenCall[] | 'not-on-this-engine'>>
const goldens: Goldens = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Goldens

afterAll(() => disposeTaskRouteGoldenWorld())

describe('RFC-681 goldens: the fixture covers every scenario on both engines', () => {
  test('every scenario has a recording per engine, and nothing is recorded that no scenario makes', () => {
    // A recording run fills the fixture scenario by scenario; there is nothing to compare yet.
    if (RECORD) return
    for (const engine of ['sqlite', 'postgresql']) {
      expect(Object.keys(goldens[engine] ?? {}).sort()).toEqual(
        [...TASK_ROUTE_GOLDEN_SCENARIOS].sort(),
      )
    }
    // The PostgreSQL-only 40001 replay is recorded there and absent on SQLite.
    expect(goldens['sqlite']!['R08 PostgreSQL 40001 replay of the admission']).toBe(
      'not-on-this-engine',
    )
    const replay = goldens['postgresql']!['R08 PostgreSQL 40001 replay of the admission']
    expect(Array.isArray(replay)).toBe(true)
  })
})

describeEachProvider('RFC-681 task route command goldens', (harness) => {
  for (const name of TASK_ROUTE_GOLDEN_SCENARIOS) {
    test(
      name,
      async () => {
        const engine = harness.applicationBinding.provider
        const recorded = await recordTaskRouteGolden(harness, name)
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
