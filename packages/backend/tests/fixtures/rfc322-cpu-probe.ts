import { Database } from 'bun:sqlite'

import { instrumentSlowStatements } from '../../src/platform/persistence/sqlite/databaseClient'

const sleepWithoutCpu = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

const idleSeen: Array<{ ms: number; cpuMs: number }> = []
let sleepMs = 40
const fake = {
  prepare: () => ({
    all: () => {
      sleepWithoutCpu(sleepMs)
      return []
    },
  }),
  query: () => ({ all: () => [] }),
  exec: () => undefined,
}
instrumentSlowStatements(fake as never, 100, (ms, _sql, cpuMs) => idleSeen.push({ ms, cpuMs }))
const runIdle = (): void => {
  ;(fake.prepare as unknown as (sql: string) => { all: () => unknown[] })('SELECT 1').all()
}

// Pay Bun/JIT/getrusage startup costs before the measured windows. The warm-up may itself cross the
// slow threshold on a loaded host, so it is deliberately discarded rather than asserted on.
runIdle()
idleSeen.length = 0
sleepMs = 300
// The CPU time is the whole process's: on a loaded host its own threads (compiler, collector) get their turn late, inside a
// window, up to 70 ms of 300. That only ever adds, so the quietest of a few windows is what the statement itself has cost.
// Being pushed aside only ever takes away from the share of the one that works: there it is the busiest.
const WINDOWS = 5
const share = (seen: { ms: number; cpuMs: number }) => seen.cpuMs / seen.ms
const repeat = (run: () => unknown) => Array.from({ length: WINDOWS }).forEach(run)
repeat(runIdle)
if (idleSeen.length !== WINDOWS) throw new Error(`idle probe emitted ${idleSeen.length} records`)

const sqlite = new Database(':memory:')
const busySeen: Array<{ ms: number; cpuMs: number }> = []
instrumentSlowStatements(sqlite, 5, (ms, _sql, cpuMs) => busySeen.push({ ms, cpuMs }))
repeat(() =>
  sqlite
    .prepare(
      'WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM c WHERE n < 300000) SELECT count(*) AS n FROM c',
    )
    .all(),
)
sqlite.close()
if (busySeen.length < WINDOWS) throw new Error(`busy probe emitted ${busySeen.length} records`)

const idle = idleSeen.reduce((a, b) => (share(b) < share(a) ? b : a))
const busy = busySeen.reduce((a, b) => (share(b) > share(a) ? b : a))
process.stdout.write(JSON.stringify({ idle, busy }))
