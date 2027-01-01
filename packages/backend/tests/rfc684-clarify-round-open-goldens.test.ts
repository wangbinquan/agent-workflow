// RFC-684 (RFC-294 S15 batch 5b) — the clarify round open, the designer readiness, the cross-clarify short circuit and
// the workgroup clarify mechanics keep HEAD 752ef5deb's behaviour on both engines.
//
// Why this file exists: RFC-684 moved those use cases out of collaboration's infrastructure (`clarify/service.ts`,
// `collaborationWorkgroupClarify.ts`) into application over a read port, two transaction-scoped sessions and a park port
// (the statements in `infrastructure/clarify/roundStore.ts`). The behaviour suites assert responses and rows, not
// statement streams, the connection a statement runs on, or the position of a port call, so this file replays the
// goldens recorded at HEAD (`tests/helpers/clarifyRoundOpenGoldens.ts` describes what each call keeps) and fails on any
// difference: a statement added, dropped, reordered, re-bound or moved to another connection, a port call or frame moved
// across a statement, a clock or id draw moved, a different response, error or row. `AW_RFC684_RECORD_GOLDENS=1`
// re-records (only ever on HEAD).
//
// RFC-734 step 7 re-recorded: a park is no longer handed the workspace presence, which it never asked (only a resume brings a
// task back). Checked on the unhashed recordings of both engines: that member of the park's arguments is all that moved.
//
// RFC-736 re-recorded: the fence and the park are members of Task Execution's bindings, so a park is no longer handed the
// prune policy its binding holds, and the write transaction is the platform's own call, which this file does not watch (its
// statements it does). Checked the same way: those two entries of a write and that member of a park are all that moved.
//
// RFC-751 re-recorded (2026-12-30): a dispatch reads where the runs of the task are and what each of them has read, to say who follows the
// nodes that start again. Checked on the unhashed recordings of both engines: that read is all that was added; every outcome, row and
// committed event is as before.
//
// Re-recorded on 2026-12-31: the run that has asked is at work until its question is there, and ends in the transaction that stores the
// round (`docs/audit-backlog.md`, item 42). With that piece taken out the recordings of both engines are as they were.
import { describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeEachProvider } from './helpers/eachProvider'
import {
  CLARIFY_ROUND_OPEN_GOLDEN_SCENARIOS,
  recordClarifyRoundOpenGolden,
  type ClarifyRoundOpenGoldenCall,
} from './helpers/clarifyRoundOpenGoldens'

const FIXTURE = join(import.meta.dir, 'fixtures', 'rfc684-clarify-round-open-goldens.json')
const RECORD = process.env['AW_RFC684_RECORD_GOLDENS'] === '1'
type Goldens = Record<string, Record<string, readonly ClarifyRoundOpenGoldenCall[]>>
const goldens: Goldens = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Goldens

describe('RFC-684 goldens: the fixture covers every scenario on both engines', () => {
  test('every scenario has a recording per engine, and nothing is recorded that no scenario makes', () => {
    if (RECORD) return
    for (const engine of ['sqlite', 'postgresql'])
      expect(Object.keys(goldens[engine] ?? {}).sort()).toEqual(
        [...CLARIFY_ROUND_OPEN_GOLDEN_SCENARIOS].sort(),
      )
  })
})

describeEachProvider('RFC-684 clarify round open goldens', (harness) => {
  for (const name of CLARIFY_ROUND_OPEN_GOLDEN_SCENARIOS) {
    test(
      name,
      async () => {
        const engine = harness.applicationBinding.provider
        const recorded = await recordClarifyRoundOpenGolden(harness, name)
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
