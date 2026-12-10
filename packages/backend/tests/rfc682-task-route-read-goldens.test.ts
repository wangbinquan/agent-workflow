// RFC-682 (RFC-294 S15 batch 4b) — the task route read surface keeps HEAD 48971783's behaviour on both engines.
//
// Why this file exists: RFC-682 moved the read projections, the access gates, the multipart launch, the diff and the
// factory out of `infrastructure/taskRouteOperations.ts` (application use cases over a read port, the statements in the
// read adapter, the assembly in composition) and the node-run projection's `doc_versions` read to collaboration's port.
// The behaviour suites assert responses, not statement streams or the order the reads of a `Promise.all` start in, so this
// file replays the goldens recorded at HEAD (`tests/helpers/taskRouteReadGoldens.ts` describes what each call keeps) and
// fails on any difference: a statement added, dropped, reordered or re-bound, a port call moved across a statement, a
// different response or error. `AW_RFC682_RECORD_GOLDENS=1` re-records (only ever on HEAD).
import { describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeEachProvider } from './helpers/eachProvider'
import {
  TASK_ROUTE_READ_GOLDEN_SCENARIOS,
  recordTaskRouteReadGolden,
  type TaskRouteReadGoldenCall,
} from './helpers/taskRouteReadGoldens'

const FIXTURE = join(import.meta.dir, 'fixtures', 'rfc682-task-route-read-goldens.json')
const RECORD = process.env['AW_RFC682_RECORD_GOLDENS'] === '1'
type Goldens = Record<string, Record<string, readonly TaskRouteReadGoldenCall[]>>
const goldens: Goldens = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Goldens

describe('RFC-682 goldens: the fixture covers every scenario on both engines', () => {
  test('every scenario has a recording per engine, and nothing is recorded that no scenario makes', () => {
    if (RECORD) return
    for (const engine of ['sqlite', 'postgresql'])
      expect(Object.keys(goldens[engine] ?? {}).sort()).toEqual(
        [...TASK_ROUTE_READ_GOLDEN_SCENARIOS].sort(),
      )
  })
})

describeEachProvider('RFC-682 task route read goldens', (harness) => {
  for (const name of TASK_ROUTE_READ_GOLDEN_SCENARIOS) {
    test(
      name,
      async () => {
        const engine = harness.applicationBinding.provider
        const recorded = await recordTaskRouteReadGolden(harness, name)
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
