#!/usr/bin/env bun
// Copies the daemon logs of the failed cases of one verify.ts run into a folder for upload. A case that
// fails while its old home is made has no home in the summary, so a home counts as failed unless a case
// that ended well claims it; a run that was cut off leaves its open homes unclaimed too. A case that
// unpacks a backup has two homes.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { DAEMON_LOG_NAME, SCENARIO_HOME_PREFIX } from '../../scripts/release-upgrade/lib/daemon'

export const MAX_LOG_BYTES = 1024 * 1024
export const MAX_LOGS = 40

interface Summary {
  results: { status: string; home?: string; madeIn?: string }[]
}

/** The end of every daemon log of a failed case, at most `MAX_LOGS` of them; returns what it wrote. */
export function collectFailedLogs(homesRoot: string, summary: Summary, out: string): string[] {
  const endedWell = new Set(
    summary.results
      .filter((r) => r.status !== 'failed')
      .flatMap((r) => [r.home, r.madeIn])
      .flatMap((home) => (home ? [basename(home)] : [])),
  )
  const logs = readdirSync(homesRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith(SCENARIO_HOME_PREFIX))
    .filter((e) => !endedWell.has(e.name))
    .flatMap((e) =>
      readdirSync(join(homesRoot, e.name))
        .filter((name) => DAEMON_LOG_NAME.test(name))
        .map((name) => join(e.name, name)),
    )
    .sort()
    .slice(0, MAX_LOGS)
  for (const log of logs) {
    mkdirSync(join(out, log, '..'), { recursive: true })
    writeFileSync(join(out, log), readFileSync(join(homesRoot, log)).subarray(-MAX_LOG_BYTES))
  }
  return logs
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { summary: { type: 'string' }, out: { type: 'string' } },
  })
  if (!values.summary || !values.out) throw new Error('Give --summary and --out')
  const summary: Summary = existsSync(values.summary)
    ? (JSON.parse(readFileSync(values.summary, 'utf8')) as Summary)
    : { results: [] }
  const logs = collectFailedLogs(tmpdir(), summary, resolve(values.out))
  console.log(logs.length ? logs.join('\n') : 'No daemon log of a failed case')
}
