// RFC-745 group 5, on every push: the release gate opens the upgraded SQLite home with the real older program, with no copy
// restored. The gate's own cases (`.github/scripts/release-upgrade.test.ts`) run only at night and on a release, so what
// would make that step pass without proving anything is held here:
//   - the case list gives the step to the plain SQLite case of every release from v0.20.0 on, and to no other;
//   - `verifyCase` takes it after `doctor` and before the restore, which replaces the database;
//   - its older program is the release that wrote the home, never the candidate, and it is identified before it is believed;
//   - a passed case must have recorded each of its checks, and a name is recorded only once its check has held.
// The same for the PostgreSQL steps is in `rfc744-history-with-major.test.ts`; both use `reopenWithOlderBinary`.
// Not held, here or by a real run with good programs: a check whose body was emptied and that still records its name.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { DaemonOptions } from '../../../scripts/release-upgrade/lib/daemon'
import { readRegistry } from '../../../scripts/release-upgrade/lib/io'
import { VARIANTS } from '../../../scripts/release-upgrade/scenario'
import type { PreparedScenario } from '../../../scripts/release-upgrade/scenario'
import {
  assertRecorded,
  buildVerificationCases,
  directOpenCase,
  recordCheck,
  requiredDirectOpenAssertions,
  selectReleases,
} from '../../../scripts/release-upgrade/verify'
import { removeTempDirSync } from './fixtures/tempDir'

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) removeTempDirSync(home)
})

/** The case list reads a commit and the newest schema version from its checkout; neither matters here. */
function fixtureCheckout(): string {
  const checkout = mkdtempSync(join(tmpdir(), 'rfc745-checkout-'))
  homes.push(checkout)
  const history = join(checkout, 'packages/backend/db/schema-history/epoch2')
  mkdirSync(history, { recursive: true })
  writeFileSync(join(history, '0030_fixture.contract.json'), '{}')
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid']
  for (const args of [
    ['init', '--quiet'],
    ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'one'],
  ]) {
    const run = Bun.spawnSync(['git', ...identity, ...args], { cwd: checkout })
    if (run.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr.toString()}`)
  }
  return checkout
}

const registry = readRegistry()
const release = (tag: string) => registry.releases.find((entry) => entry.tag === tag)!
const binary = (tag: string): DaemonOptions['binary'] => ({
  path: `/fixture/${tag}`,
  tag,
  commit: tag,
  platform: 'linux-x86_64',
  kind: 'release-asset',
  evidenceLevel: 1,
  sha256: tag,
  verification: 'registry-sha256',
})

const source = readFileSync(
  resolve(import.meta.dir, '../../../scripts/release-upgrade/verify.ts'),
  'utf8',
)
/** One top-level function without its comment lines: a call that was commented out is a call that was removed. */
function bodyOf(name: string): string {
  const start = source.indexOf(`async function ${name}(`)
  expect({ name, found: start > -1 }).toEqual({ name, found: true })
  return source
    .slice(start, source.indexOf('\n}\n', start))
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n')
}
function only(text: string, body: string): number {
  expect({ text, count: body.split(text).length - 1 }).toEqual({ text, count: 1 })
  return body.indexOf(text)
}

describe('RFC-745 — the release gate opens the upgraded SQLite home with the older program', () => {
  test('the case list gives the step to the plain SQLite case of releases from v0.20.0 on, and to no other', async () => {
    const { cases } = await buildVerificationCases({
      registry,
      releases: registry.releases,
      variants: () => VARIANTS,
      candidate: binary('candidate'),
      protocol: release('v0.20.1'),
      candidateSource: { checkout: fixtureCheckout() },
      binaryOptions: {},
      negativeControl: false,
    })
    expect(cases).toHaveLength(registry.releases.length * VARIANTS.length)
    const taking = cases.filter((entry) => entry.directOpen)
    expect(taking.map((entry) => [entry.release.tag, entry.variant])).toEqual(
      registry.releases
        // v0.19.3 is epoch 2 as well, and was withdrawn.
        .filter((entry) => Bun.semver.order(entry.tag.slice(1), '0.20.0') >= 0)
        .map((entry) => [entry.tag, 'sqlite']),
    )
    // What a case must have recorded follows the same rule, but does not take the case list's word for it.
    for (const entry of cases) {
      const required = () => requiredDirectOpenAssertions(entry.variant, entry.release, 30)
      expect([entry.release.tag, entry.variant, required().length > 0]).toEqual([
        entry.release.tag,
        entry.variant,
        entry.directOpen,
      ])
    }
    // The gate holds two such sources on every system: the floor (RFC-749) and the newest registered release.
    const gate = selectReleases(registry, 'gate').map((entry) => entry.tag)
    expect(taking.map((entry) => entry.release.tag).filter((tag) => gate.includes(tag))).toEqual([
      'v0.20.0',
      registry.releases.at(-1)!.tag,
    ])
  })

  test('a passed case must have recorded every check of the step', () => {
    const required = (reached: number | null) =>
      requiredDirectOpenAssertions('sqlite', release('v0.20.1'), reached)
    const checks = [
      'direct-open-older-program:v0.20.1',
      'direct-open-candidate-task-found',
      'direct-open-new-data-visible',
      'direct-open-projections-equal',
      'direct-open-task-done',
      'direct-open-returned',
      'direct-open-task-retained',
    ]
    const full = required(30)
    expect(full).toEqual(['direct-open:20->30', ...checks])
    expect(required(20)).toEqual(['direct-open:same-schema', ...checks])
    expect(() => required(null)).toThrow('schema versions of the database are unknown')
    expect(() => assertRecorded(['doctor-passed', ...full], full)).not.toThrow()
    for (const name of full)
      expect(() =>
        assertRecorded(
          full.filter((recorded) => recorded !== name),
          full,
        ),
      ).toThrow(`without these checks: ${name}`)
  })

  test('its older program is the release that wrote the home, not the candidate', () => {
    const written = release('v0.20.1')
    const candidate: DaemonOptions = {
      home: '/fixture/home',
      // The candidate speaks the protocol of the newest registered release; it is not that release.
      release: { ...written, tag: 'candidate' },
      binary: binary('candidate'),
      logName: 'candidate.log',
    }
    const scenario = (releases: string[]) =>
      ({ manifest: { releases, binaries: releases.map(binary) } }) as unknown as PreparedScenario
    const input = {
      applies: true,
      release: written,
      scenario: scenario(['v0.20.1']),
      candidate,
      assertions: [] as string[],
    }
    const directOpen = directOpenCase(input)!
    expect(directOpen.older).toEqual({ ...candidate, release: written, binary: binary('v0.20.1') })
    expect(directOpen.candidate).toBe(candidate)
    // The names go to the very list the case is judged by.
    expect(directOpen.assertions).toBe(input.assertions)

    expect(directOpenCase({ ...input, applies: false })).toBeNull()
    expect(() => directOpenCase({ ...input, scenario: scenario(['v0.20.0']) })).toThrow(
      'direct open: the scenario does not name the release that wrote its home',
    )
  })

  test('verifyCase takes the step after doctor and before the restore, and judges the case by it', () => {
    const flow = bodyOf('verifyCase')
    const decided = only('const directOpen = directOpenCase({', flow)
    expect(flow.slice(decided, flow.indexOf('})', decided))).toContain(
      'applies: options.directOpen,',
    )
    const doctor = only("result.assertions.push('doctor-passed')", flow)
    // The condition is the case object alone.
    const step = only('if (directOpen) await verifyDirectOpen(directOpen, restarted, ', flow)
    // The restore takes the database back to the source's version, so it is read before.
    const reached = only('directOpen && readSqliteSchemaVersion(result.home)', flow)
    const restore = only('candidatePreMigrationCopy(', flow)
    const compared = only('assertRecorded(', flow)
    const passed = only("result.status = 'passed'", flow)
    const order = [decided, doctor, step, reached, restore, compared, passed]
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(flow.slice(compared, passed)).toContain(
      '...requiredDirectOpenAssertions(options.variant, options.release, directOpenReached)',
    )
  })

  test('each check of the step records its own name, and that name is required', () => {
    const shared = bodyOf('reopenWithOlderBinary')
    const own = bodyOf('verifyDirectOpen')
    const recorded = [
      ...[...shared.matchAll(/\bchecked\(\s*([^,(]+)[,(]/g)].map((match) => match[1]!.trim()),
      ...[...own.matchAll(/\brecordCheck\(\s*assertions,\s*([^,]+),/g)].map((match) => match[1]!),
    ].map((name) =>
      name
        .replace('${step.assertion}', 'direct-open')
        .replace(/^['`]([\w-]+)(?::[^'`]*)?['`]$/, '$1'),
    )
    const required = requiredDirectOpenAssertions('sqlite', release('v0.20.1'), 30)
    expect(recorded.sort()).toEqual(
      // The name of the first one says what the database went from and to.
      required
        .map((name) => name.split(':')[0]!)
        .map((name) => (name === 'direct-open' ? 'label' : name))
        .sort(),
    )
    expect(own).toContain('label: () => directOpenLabel(')
    // No name goes to the list by another way than its check.
    for (const body of [shared, own]) expect(body).not.toContain('.push(')
  })

  test('a name is recorded after its check has held, and not at all when it failed', async () => {
    const assertions: string[] = []
    await recordCheck(assertions, 'held', async () => {
      expect(assertions).toEqual([])
    })
    await expect(
      recordCheck(assertions, 'failed', () => Promise.reject(new Error('differs'))),
    ).rejects.toThrow('differs')
    expect(assertions).toEqual(['held'])
  })

  test('both databases share the part with the older program, which is identified before anything is concluded', () => {
    // RFC-744 design §3.2: one body for both, so a check added to it covers both databases.
    for (const [name, step, named] of [
      ['verifyPostgresqlReopen', 'POSTGRESQL_REOPEN', 'reopen'],
      ['verifyDirectOpen', 'SQLITE_DIRECT_OPEN', 'direct open'],
    ] as const) {
      const body = bodyOf(name)
      only(`reopenWithOlderBinary(${step}, `, body)
      // Everything the step does runs inside this: a red gate says which of the two databases it was about.
      only(`await inStep('${named}', `, body)
      expect({
        name,
        own: body.match(/withProgram\(|captureProjections\(|runNewTask\(/g),
      }).toEqual({ name, own: null })
    }
    const shared = bodyOf('reopenWithOlderBinary')
    // First the older program, then the candidate again.
    expect(
      [...shared.matchAll(/withProgram\(\s*\{\s*\.\.\.(\w+),/g)].map((match) => match[1]),
    ).toEqual(['older', 'candidate'])
    const identified = only('assertOlderProgram(release, await openedProgram(client))', shared)
    for (const later of [
      'client.waitForTask(candidateTaskId, ',
      'own.alsoVisible?.(client)',
      'await captureProjections(client, ',
      'runNewTask(client, ',
    ])
      expect({ later, after: only(later, shared) > identified }).toEqual({ later, after: true })
  })
})
