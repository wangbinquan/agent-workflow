// CI Playwright runner-image lock (2026-11-05).
//
// Why this exists: GitHub moved `ubuntu-latest` to ubuntu-26.04 on 2026-11-03. The Playwright in bun.lock (1.60.0)
// cannot install Chromium, WebKit or their system dependencies there ("Playwright does not support chromium on
// ubuntu26.04-x64"), so e2e-full-nightly, git-protocols-e2e and e2e-webkit-nightly failed every night from then on,
// and the main CI Linux browser leg only passed while its browser cache hit (its `install-deps` printed the same
// refusal). Every workflow job that installs Playwright browsers on Linux therefore runs on an explicitly versioned
// Ubuntu image that the installed Playwright supports; moving the image means moving Playwright with it.
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parse } from 'yaml'

const ROOT = resolve(import.meta.dir, '..', '..', '..')
const WORKFLOWS = join(ROOT, '.github', 'workflows')
const PLAYWRIGHT_INSTALL = /\bplaywright install(?:-deps)?\b/

interface WorkflowJob {
  readonly 'runs-on'?: unknown
  readonly needs?: string | readonly string[]
  readonly if?: unknown
  readonly strategy?: { readonly matrix?: { readonly os?: unknown; readonly include?: unknown } }
  readonly steps?: readonly {
    readonly run?: unknown
    readonly if?: unknown
    readonly 'continue-on-error'?: unknown
    readonly with?: { readonly path?: unknown }
  }[]
}

/** The runner labels a job runs on: a literal `runs-on`, or the `matrix.os` values it expands to. */
function runnerLabels(job: WorkflowJob): string[] {
  const runsOn = job['runs-on']
  if (typeof runsOn !== 'string')
    throw new Error(`unsupported runs-on shape: ${JSON.stringify(runsOn)}`)
  if (!runsOn.includes('${{')) return [runsOn]
  if (runsOn.replace(/\s+/g, '') !== '${{matrix.os}}')
    throw new Error(`unrecognized runs-on ${runsOn}`)
  const matrix = job.strategy?.matrix
  const labels = Array.isArray(matrix?.os) ? matrix.os.map(String) : []
  if (Array.isArray(matrix?.include))
    for (const entry of matrix.include as { os?: unknown }[])
      if (typeof entry.os === 'string') labels.push(entry.os)
  return labels
}

/** `ubuntu-24.04` -> `ubuntu24.04-x64`, `ubuntu-24.04-arm` -> `ubuntu24.04-arm64`; null for a non-versioned label. */
function playwrightHost(label: string): string | null {
  const match = /^ubuntu-(\d{2}\.\d{2})(-arm)?$/.exec(label)
  return match === null ? null : `ubuntu${match[1]}-${match[2] === undefined ? 'x64' : 'arm64'}`
}

/** Every Linux runner of a job that installs Playwright browsers must be a versioned image Playwright supports. */
export function playwrightRunnerIssues(
  workflows: Readonly<Record<string, unknown>>,
  supportsHost: (host: string) => boolean,
): string[] {
  const issues: string[] = []
  for (const [file, workflow] of Object.entries(workflows)) {
    const jobs = (workflow as { jobs?: Record<string, WorkflowJob> }).jobs ?? {}
    for (const [id, job] of Object.entries(jobs)) {
      const installs = (job.steps ?? []).some(
        (step) => typeof step.run === 'string' && PLAYWRIGHT_INSTALL.test(step.run),
      )
      if (!installs) continue
      for (const label of runnerLabels(job)) {
        if (!label.startsWith('ubuntu')) continue
        const host = playwrightHost(label)
        if (host === null) issues.push(`${file}#${id}: ${label} is not a versioned Ubuntu image`)
        else if (!supportsHost(host))
          issues.push(`${file}#${id}: the installed Playwright does not support ${host}`)
      }
    }
  }
  return issues
}

/**
 * The jobs of a nightly that run only when a job on several systems has succeeded on every one of them. macOS machines are
 * short: a night on which one build gets none then tests nothing on the other systems either, and says so nowhere.
 * `!cancelled()` lifts that, unless the condition asks for that very job's success.
 */
export function nightlyJobsHeldByAnotherSystem(
  workflows: Readonly<Record<string, unknown>>,
): string[] {
  const held: string[] = []
  for (const [file, workflow] of Object.entries(workflows)) {
    const { on, jobs = {} } = workflow as { on?: object; jobs?: Record<string, WorkflowJob> }
    if (typeof on !== 'object' || on === null || !('schedule' in on)) continue
    for (const [id, job] of Object.entries(jobs))
      for (const needed of [job.needs ?? []].flat()) {
        const systems = new Set(runnerLabels(jobs[needed]!).map((label) => label.split('-')[0]!))
        if (systems.size < 2) continue
        const condition = typeof job.if === 'string' ? job.if.replaceAll(/\s+/g, '') : ''
        const goesOn = /!cancelled\(\)|always\(\)/.test(condition)
        const asks = [`needs.${needed}.result=='success'`, `needs['${needed}'].result=='success'`]
        if (!goesOn || asks.some((text) => condition.includes(text)))
          held.push(`${file}#${id} waits for ${needed} on ${[...systems].sort().join(', ')}`)
      }
  }
  return held.sort()
}

/** Runs the browser cases with the second attempt that `playwright.config.ts` gives a failed one on a runner. */
function hasSecondAttempt(run: unknown): boolean {
  return String(run ?? '')
    .replaceAll('\\\n', ' ')
    .split('\n')
    .some((line) => /\bbun run e2e(?![\w:-])/.test(line) && !/--list\b|--retries=0\b/.test(line))
}

/**
 * The nightly jobs that try a failed case a second time and throw away what the first attempt left as soon as the
 * second one passes. On 2026-12-25 eight cases passed that way, and nothing told why any of them had failed. The step
 * that keeps it runs after a success too, so it must not turn a green job red.
 */
export function nightlyJobsThatForgetFirstAttempts(
  workflows: Readonly<Record<string, unknown>>,
): string[] {
  const forgetful: string[] = []
  for (const [file, workflow] of Object.entries(workflows)) {
    const { on, jobs = {} } = workflow as { on?: object; jobs?: Record<string, WorkflowJob> }
    if (typeof on !== 'object' || on === null || !('schedule' in on)) continue
    for (const [id, { steps = [] }] of Object.entries(jobs)) {
      if (!steps.some((step) => hasSecondAttempt(step.run))) continue
      const keeps = steps.some(
        (step) =>
          String(step.with?.path ?? '').includes('test-results/') &&
          /^(?:!cancelled|always)\(\)$/.test(
            String(step.if ?? '').replace(/^\$\{\{\s*(.*?)\s*\}\}$/, '$1'),
          ) &&
          step['continue-on-error'] === true,
      )
      if (!keeps) forgetful.push(`${file}#${id}`)
    }
  }
  return forgetful.sort()
}

function realWorkflows(): Record<string, unknown> {
  return Object.fromEntries(
    readdirSync(WORKFLOWS)
      .filter((name) => /\.ya?ml$/.test(name))
      .map((name) => [name, parse(readFileSync(join(WORKFLOWS, name), 'utf8'))]),
  )
}

/** The hosts the installed playwright-core lists (resolved the way `@playwright/test` resolves it). */
function installedPlaywrightHosts(): string {
  const test = Bun.resolveSync('@playwright/test/package.json', ROOT)
  const playwright = Bun.resolveSync('playwright/package.json', dirname(test))
  const core = dirname(Bun.resolveSync('playwright-core/package.json', dirname(playwright)))
  const sources: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (name.endsWith('.js')) sources.push(readFileSync(path, 'utf8'))
    }
  }
  walk(join(core, 'lib'))
  return sources.join('\n')
}

describe('CI Playwright runner images', () => {
  test('every Linux job that installs Playwright browsers runs on a versioned image the installed Playwright supports', () => {
    const hosts = installedPlaywrightHosts()
    const workflows = realWorkflows()
    expect(
      playwrightRunnerIssues(
        workflows,
        (host) => hosts.includes(`'${host}'`) || hosts.includes(`"${host}"`),
      ),
    ).toEqual([])
    // The scan sees the jobs it guards (main CI Linux leg, full tier, git protocols, webkit, visual regression).
    const guarded = Object.entries(workflows).flatMap(([file, workflow]) =>
      Object.entries((workflow as { jobs?: Record<string, WorkflowJob> }).jobs ?? {})
        .filter(([, job]) =>
          (job.steps ?? []).some(
            (step) => typeof step.run === 'string' && PLAYWRIGHT_INSTALL.test(step.run),
          ),
        )
        .map(([id]) => `${file}#${id}`),
    )
    for (const job of [
      'ci-work.yml#e2e',
      'e2e-full-nightly.yml#e2e-full',
      'git-protocols-e2e.yml#git-protocols',
      'e2e-webkit-nightly.yml#e2e-webkit',
      'visual-regression-nightly.yml#visual-regression',
    ])
      expect(guarded).toContain(job)
  })

  test('negative control: ubuntu-latest, an unversioned label and an unsupported image are all reported', () => {
    const install = { steps: [{ run: 'bunx playwright install --with-deps chromium' }] }
    const issues = playwrightRunnerIssues(
      {
        'a.yml': { jobs: { latest: { ...install, 'runs-on': 'ubuntu-latest' } } },
        'b.yml': {
          jobs: {
            matrix: {
              steps: [{ run: 'bunx playwright install-deps chromium' }],
              'runs-on': '${{ matrix.os }}',
              strategy: { matrix: { os: ['ubuntu-26.04', 'macos-latest'] } },
            },
          },
        },
        'c.yml': { jobs: { ok: { ...install, 'runs-on': 'ubuntu-24.04' } } },
        'd.yml': {
          jobs: { noBrowsers: { steps: [{ run: 'bun test' }], 'runs-on': 'ubuntu-latest' } },
        },
      },
      (host) => host === 'ubuntu24.04-x64',
    )
    expect(issues).toEqual([
      'a.yml#latest: ubuntu-latest is not a versioned Ubuntu image',
      'b.yml#matrix: the installed Playwright does not support ubuntu26.04-x64',
    ])
  })
})

describe('A night without a machine of one system', () => {
  test('the other systems are still tested: no job of a nightly waits for a job on several systems', () => {
    const workflows = realWorkflows()
    const nightlies = Object.entries(workflows).filter(([, workflow]) => {
      const on = (workflow as { on?: object }).on
      return typeof on === 'object' && on !== null && 'schedule' in on
    })
    expect(nightlies.length).toBeGreaterThanOrEqual(8)
    expect(nightlyJobsHeldByAnotherSystem(workflows)).toEqual([])
  })

  test('negative control: waiting for every system is reported, going on without one is not', () => {
    const build = {
      'runs-on': '${{ matrix.os }}',
      strategy: { matrix: { os: ['ubuntu-24.04', 'macos-latest'] } },
    }
    const jobs = {
      build,
      plain: { 'runs-on': 'ubuntu-24.04', needs: 'build' },
      asks: {
        'runs-on': 'ubuntu-24.04',
        needs: ['build'],
        if: "${{ !cancelled() && needs['build'].result == 'success' }}",
      },
      goesOn: { 'runs-on': 'ubuntu-24.04', needs: ['build'], if: '${{ !cancelled() }}' },
      oneSystem: { 'runs-on': 'ubuntu-24.04', needs: 'plain' },
    }
    expect(
      nightlyJobsHeldByAnotherSystem({
        'n.yml': { on: { schedule: [{ cron: '0 1 * * *' }] }, jobs },
      }),
    ).toEqual([
      'n.yml#asks waits for build on macos, ubuntu',
      'n.yml#plain waits for build on macos, ubuntu',
    ])
    // A release waits for every system on purpose.
    expect(
      nightlyJobsHeldByAnotherSystem({ 'release.yml': { on: { push: { tags: ['v*'] } }, jobs } }),
    ).toEqual([])
  })
})

describe('A case that passes on its second attempt', () => {
  test('every nightly with a second attempt keeps what the first one left', () => {
    const workflows = realWorkflows()
    expect(nightlyJobsThatForgetFirstAttempts(workflows)).toEqual([])
    // The scan sees the jobs it guards.
    const second = Object.entries(workflows).filter(([, workflow]) =>
      Object.values((workflow as { jobs?: Record<string, WorkflowJob> }).jobs ?? {}).some((job) =>
        (job.steps ?? []).some((step) => hasSecondAttempt(step.run)),
      ),
    )
    expect(second.map(([name]) => name).sort()).toEqual([
      'ci-work.yml', // no nightly
      'e2e-cross-os-nightly.yml',
      'e2e-full-nightly.yml',
      'e2e-webkit-nightly.yml',
      'git-protocols-e2e.yml',
    ])
  })

  test('negative control: keeping it only when the job fails is reported', () => {
    const run = { run: 'bun run e2e -- --config=playwright.ci.config.ts' }
    const keep = (condition: string, more: object = { 'continue-on-error': true }) => ({
      if: condition,
      with: { path: 'test-results/\n' },
      ...more,
    })
    const jobs = {
      never: { steps: [run] },
      onFailure: { steps: [run, keep('failure()')] },
      onFailureToo: { steps: [run, keep('${{ !cancelled() && failure() }}')] },
      turnsRed: { steps: [run, keep('${{ !cancelled() }}', {})] },
      plainConfig: { steps: [{ run: 'bun run e2e e2e/one.spec.ts' }, keep('failure()')] },
      listsFirst: {
        steps: [
          { run: 'bun run e2e -- --list \\\n  > cases.json\nbun run e2e -- \\\n  --config=a.ts' },
          keep('failure()'),
        ],
      },
      keeps: { steps: [run, keep('${{ !cancelled() }}')] },
      keepsAlways: { steps: [run, keep('always()')] },
      onlyLists: { steps: [{ run: 'bun run e2e -- --list' }, keep('failure()')] },
      oneAttempt: { steps: [{ run: 'bun run e2e -- --retries=0' }, keep('failure()')] },
      visual: { steps: [{ run: 'bun run test:visual -- --retries=0' }, keep('failure()')] },
    }
    expect(
      nightlyJobsThatForgetFirstAttempts({
        'n.yml': { on: { schedule: [{ cron: '0 1 * * *' }] }, jobs },
      }),
    ).toEqual(
      ['listsFirst', 'never', 'onFailure', 'onFailureToo', 'plainConfig', 'turnsRed'].map(
        (job) => `n.yml#${job}`,
      ),
    )
  })
})
