// RFC-615 / RFC-627: bounded workflow-level concurrency, tiered verification routing,
// fail-closed terminal gate across all three CI modes, and source-SHA provenance checks.
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parse, stringify } from 'yaml'
import {
  BACKEND_FULL_NIGHTLY_PATH,
  CI_WORKFLOW_PATH,
  CI_WORK_JOB_IDS,
  CROSS_OS_NIGHTLY_E2E_JOB_IDS,
  E2E_CROSS_OS_NIGHTLY_PATH,
  LEGACY_CI_WORK_JOB_IDS,
  RFC627_CI_WORK_JOB_IDS,
  RFC635_CI_WORK_JOB_IDS,
  RFC690_CI_WORK_JOB_IDS,
  resolveCiWorkSource,
  resolveCrossOsNightlyE2ESource,
  resolveNightlyBackendSource,
} from '../../../scripts/ci/workflow-source'

const root = resolve(import.meta.dir, '../../..')
const entryPath = '.github/workflows/ci.yml'
const entrySource = readFileSync(resolve(root, entryPath), 'utf8')
const workSource = readFileSync(resolve(root, CI_WORKFLOW_PATH), 'utf8')
const nightlySource = readFileSync(resolve(root, BACKEND_FULL_NIGHTLY_PATH), 'utf8')
const crossOsNightlySource = readFileSync(resolve(root, E2E_CROSS_OS_NIGHTLY_PATH), 'utf8')
const entry = parse(entrySource)
const work = parse(workSource)
const nightly = parse(nightlySource)
const required = entry.jobs['ci-required']
const gate = required.steps[0].run as string
const resultEnv = (id: string) => `${id.replaceAll('-', '_').toUpperCase()}_RESULT`

const E2E_AND_BUILD_JOB_IDS = [
  'build-binary',
  'build-binary-windows',
  'e2e',
  'e2e-windows',
] as const

const CROSS_OS_E2E_AND_BUILD_JOB_IDS = ['build-binary-windows', 'e2e-windows'] as const

const allWorkSuccessEnvs = Object.fromEntries(
  CI_WORK_JOB_IDS.map((id) => [resultEnv(id), 'success']),
)
const emptyWorkEnvs = Object.fromEntries(CI_WORK_JOB_IDS.map((id) => [resultEnv(id), '']))
const skippedE2eBuildEnvs = Object.fromEntries(
  E2E_AND_BUILD_JOB_IDS.map((id) => [resultEnv(id), 'skipped']),
)
const skippedCrossOsE2eBuildEnvs = Object.fromEntries(
  CROSS_OS_E2E_AND_BUILD_JOB_IDS.map((id) => [resultEnv(id), 'skipped']),
)

const docsOnlySuccess: Record<string, string> = {
  DETECT_CHANGES_RESULT: 'success',
  CI_MODE: 'docs-only',
  RUN_BACKEND_FULL: 'false',
  RUN_E2E: 'false',
  RUN_CROSS_OS_E2E: 'false',
  BACKEND_TEST_MODE: 'none',
  FRONTEND_TEST_MODE: 'none',
  DOCS_FAST_GATE_RESULT: 'success',
  FULL_CI_RESULT: 'skipped',
  ...emptyWorkEnvs,
}

const standardSuccess: Record<string, string> = {
  DETECT_CHANGES_RESULT: 'success',
  CI_MODE: 'standard',
  RUN_BACKEND_FULL: 'true',
  RUN_E2E: 'true',
  RUN_CROSS_OS_E2E: 'true',
  BACKEND_TEST_MODE: 'full',
  FRONTEND_TEST_MODE: 'full',
  DOCS_FAST_GATE_RESULT: 'skipped',
  FULL_CI_RESULT: 'success',
  ...allWorkSuccessEnvs,
  TEST_BACKEND_MIGRATION_RESULT: 'skipped',
  TEST_BACKEND_TARGETED_RESULT: 'skipped',
  TEST_FRONTEND_TARGETED_RESULT: 'skipped',
}

const standardNoE2eSuccess: Record<string, string> = {
  ...standardSuccess,
  RUN_E2E: 'false',
  RUN_CROSS_OS_E2E: 'false',
  ...skippedE2eBuildEnvs,
}

const standardFrontendOnlySuccess: Record<string, string> = {
  ...standardSuccess,
  RUN_BACKEND_FULL: 'false',
  RUN_CROSS_OS_E2E: 'false',
  BACKEND_TEST_MODE: 'contract',
  TEST_BACKEND_POSTGRESQL_RESULT: 'skipped',
  ...skippedCrossOsE2eBuildEnvs,
}

const standardBackendTargetedSuccess: Record<string, string> = {
  ...standardNoE2eSuccess,
  RUN_BACKEND_FULL: 'false',
  BACKEND_TEST_MODE: 'targeted',
  FRONTEND_TEST_MODE: 'contract',
  TEST_BACKEND_RESULT: 'skipped',
  TEST_BACKEND_POSTGRESQL_RESULT: 'skipped',
  TEST_BACKEND_TARGETED_RESULT: 'success',
}

const standardFrontendTargetedSuccess: Record<string, string> = {
  ...standardNoE2eSuccess,
  RUN_BACKEND_FULL: 'false',
  BACKEND_TEST_MODE: 'contract',
  FRONTEND_TEST_MODE: 'targeted',
  TEST_BACKEND_POSTGRESQL_RESULT: 'skipped',
  TEST_FRONTEND_RESULT: 'skipped',
  TEST_FRONTEND_TARGETED_RESULT: 'success',
}

const fullSuccess: Record<string, string> = {
  DETECT_CHANGES_RESULT: 'success',
  CI_MODE: 'full',
  RUN_BACKEND_FULL: 'true',
  RUN_E2E: 'true',
  RUN_CROSS_OS_E2E: 'true',
  BACKEND_TEST_MODE: 'full',
  FRONTEND_TEST_MODE: 'full',
  DOCS_FAST_GATE_RESULT: 'skipped',
  FULL_CI_RESULT: 'success',
  ...allWorkSuccessEnvs,
  TEST_BACKEND_TARGETED_RESULT: 'skipped',
  TEST_FRONTEND_TARGETED_RESULT: 'skipped',
}

const fullNoE2eSuccess: Record<string, string> = {
  ...fullSuccess,
  RUN_E2E: 'false',
  RUN_CROSS_OS_E2E: 'false',
  ...skippedE2eBuildEnvs,
}

function executeGate(results: Record<string, string>) {
  return spawnSync('bash', ['-e', '-c', gate], {
    env: { ...process.env, ...results },
    encoding: 'utf8',
    timeout: 5_000,
  })
}

describe('RFC-615 / RFC-627 CI admission, tiering, and terminal gate', () => {
  test('workflow-level concurrency bounds queue depth and ci-required stays fail-closed', () => {
    expect(Object.keys(entry.jobs)).toEqual([
      'detect-changes',
      'docs-fast-gate',
      'full-ci',
      'ci-required',
    ])
    expect(entry.concurrency['cancel-in-progress']).toBe(false)
    expect(entry.concurrency.queue).toBeUndefined()
    expect(entry.jobs['detect-changes']['runs-on']).toBe('ubuntu-latest')
    expect(entry.jobs['detect-changes']['timeout-minutes']).toBe(5)
    expect(entry.jobs['docs-fast-gate'].needs).toEqual(['detect-changes'])
    expect(entry.jobs['docs-fast-gate']['timeout-minutes']).toBe(10)
    expect(entry.jobs['full-ci'].needs).toEqual(['detect-changes'])
    expect(entry.jobs['full-ci'].uses).toBe(`./${CI_WORKFLOW_PATH}`)
    expect(entry.jobs['full-ci'].with).toEqual({
      run_backend_full: "${{ needs['detect-changes'].outputs.run_backend_full != 'false' }}",
      run_migration_full: "${{ needs['detect-changes'].outputs.mode == 'full' }}",
      links_base_sha: "${{ needs['detect-changes'].outputs.links_base_sha }}",
      run_frontend_full: "${{ needs['detect-changes'].outputs.run_frontend_full != 'false' }}",
      run_e2e: "${{ needs['detect-changes'].outputs.run_e2e != 'false' }}",
      run_cross_os_e2e: "${{ needs['detect-changes'].outputs.run_cross_os_e2e != 'false' }}",
      run_backend_src_lint:
        "${{ needs['detect-changes'].outputs.run_backend_src_lint != 'false' }}",
      run_depcheck: "${{ needs['detect-changes'].outputs.run_depcheck != 'false' }}",
      backend_test_mode: "${{ needs['detect-changes'].outputs.backend_test_mode || 'full' }}",
      frontend_test_mode: "${{ needs['detect-changes'].outputs.frontend_test_mode || 'full' }}",
      backend_contract_scope:
        "${{ needs['detect-changes'].outputs.backend_contract_scope || 'all' }}",
      targeted_backend_tests:
        "${{ needs['detect-changes'].outputs.targeted_backend_tests || '[]' }}",
      targeted_backend_needs_pg:
        "${{ needs['detect-changes'].outputs.targeted_backend_needs_pg == 'true' }}",
      targeted_frontend_tests:
        "${{ needs['detect-changes'].outputs.targeted_frontend_tests || '[]' }}",
      gitleaks_base_sha: "${{ needs['detect-changes'].outputs.gitleaks_base_sha }}",
    })
    expect(entry.jobs['full-ci'].concurrency).toBeUndefined()
    expect(entry.jobs['full-ci']['runs-on']).toBeUndefined()
    expect(entry.jobs['full-ci'].steps).toBeUndefined()
    expect(entry.jobs['full-ci']['continue-on-error']).toBeUndefined()
    expect(Object.keys(work.on)).toEqual(['workflow_call'])
    expect(work.concurrency).toBeUndefined()
    expect(required.name).toBe('CI required')
    expect(required.if).toBe('${{ always() }}')
    expect(required.needs).toEqual(['detect-changes', 'docs-fast-gate', 'full-ci'])
    expect(required.concurrency).toBeUndefined()
    expect(required['runs-on']).toBe('ubuntu-slim')
    expect(required['timeout-minutes']).toBe(5)
    expect(required.steps).toHaveLength(1)
    expect(required.steps[0].uses).toBeUndefined()
    expect(required.steps[0].shell).toBe('bash')
  })

  test('all 12 calculation job groups, exact runner counts and per-job deadlines remain present', () => {
    expect(Object.keys(work.jobs)).toEqual([...CI_WORK_JOB_IDS])
    expect(Object.keys(work.on.workflow_call.outputs)).toEqual([...CI_WORK_JOB_IDS])
    expect(Object.keys(required.env).sort()).toEqual(Object.keys(fullSuccess).sort())

    let standardCalculationJobs = 0
    let fullCalculationJobs = 0
    for (const id of CI_WORK_JOB_IDS) {
      const job = work.jobs[id]
      expect(work.on.workflow_call.outputs[id].value).toBe(
        `\${{ fromJSON(toJSON(jobs['${id}'])).result }}`,
      )
      expect(required.env[resultEnv(id)]).toBe(`\${{ needs['full-ci'].outputs['${id}'] }}`)
      expect(job.concurrency).toBeUndefined()
      expect(job['continue-on-error']).toBeUndefined()
      expect(job['runs-on']).toBeDefined()
      const expectedTimeout = id === 'test-frontend' || id.startsWith('e2e') ? 20 : 15
      expect(job['timeout-minutes']).toBe(expectedTimeout)
      const matrix = job.strategy?.matrix as Record<string, unknown> | undefined
      let count = 1
      if (matrix) {
        expect(matrix.include).toBeUndefined()
        expect(matrix.exclude).toBeUndefined()
        expect(job.strategy['fail-fast']).toBe(false)
        if (id === 'test-backend') {
          expect(matrix.os).toEqual(['ubuntu-latest'])
          expect(matrix.shard).toBe(
            "${{ fromJSON(inputs.backend_test_mode == 'full' && '[1, 2, 3, 4]' || '[1]') }}",
          )
          expect(matrix.shards).toEqual([4])
          // Full core backend runs 4 Ubuntu shards (contract fast path runs 1).
          count = 4
        } else if (id === 'test-frontend') {
          expect(matrix.os).toEqual(['ubuntu-latest'])
          expect(matrix.shard).toBe(
            "${{ fromJSON(inputs.frontend_test_mode == 'full' && '[1, 2]' || '[1]') }}",
          )
          // Full frontend runs 2 Ubuntu shards (contract fast-path runs 1).
          count = 2
        } else {
          count = Object.values(matrix).reduce<number>((acc, values) => {
            expect(Array.isArray(values), `${id} matrix axis must be an array`).toBe(true)
            return acc * (values as unknown[]).length
          }, 1)
        }
      }
      if (id !== 'test-backend-targeted' && id !== 'test-frontend-targeted') {
        fullCalculationJobs += count
        if (id !== 'test-backend-migration') standardCalculationJobs += count
      }
    }
    // Standard calculation (max): lint(1) + core backend(4) + PG(1) + frontend(2) +
    // static-checks(1) + build(2 Linux/Win) + e2e(4 Linux + 2 Windows = 6) = 17.
    // Full adds 8 migration shards = 25. RFC-742: the macOS E2E job is in e2e-macos.yml.
    expect(standardCalculationJobs).toBe(17)
    expect(fullCalculationJobs).toBe(25)
    expect(required.env.DETECT_CHANGES_RESULT).toBe("${{ needs['detect-changes'].result }}")
    expect(required.env.CI_MODE).toBe("${{ needs['detect-changes'].outputs.mode }}")
    expect(required.env.RUN_BACKEND_FULL).toBe(
      "${{ needs['detect-changes'].outputs.run_backend_full }}",
    )
    expect(required.env.RUN_E2E).toBe("${{ needs['detect-changes'].outputs.run_e2e }}")
    expect(required.env.RUN_CROSS_OS_E2E).toBe(
      "${{ needs['detect-changes'].outputs.run_cross_os_e2e }}",
    )
    expect(required.env.BACKEND_TEST_MODE).toBe(
      "${{ needs['detect-changes'].outputs.backend_test_mode }}",
    )
    expect(required.env.FRONTEND_TEST_MODE).toBe(
      "${{ needs['detect-changes'].outputs.frontend_test_mode }}",
    )
    expect(required.env.DOCS_FAST_GATE_RESULT).toBe("${{ needs['docs-fast-gate'].result }}")
    expect(required.env.FULL_CI_RESULT).toBe("${{ needs['full-ci'].result }}")
  })

  test('the actual required Bash script accepts valid docs-only, standard, targeted, linux-only-E2E, and full outcomes', () => {
    const standardFrontendTestOnlySuccess: Record<string, string> = {
      ...standardFrontendOnlySuccess,
      RUN_E2E: 'false',
      ...skippedE2eBuildEnvs,
    }
    for (const [label, env] of [
      ['docs-only', docsOnlySuccess],
      ['standard', standardSuccess],
      ['standard (run_e2e=false)', standardNoE2eSuccess],
      ['standard (frontend-only: contract backend + linux-only E2E)', standardFrontendOnlySuccess],
      [
        'standard (visual/timings contract-only: run_backend_full=false, run_e2e=false)',
        standardFrontendTestOnlySuccess,
      ],
      ['standard (backend targeted)', standardBackendTargetedSuccess],
      ['standard (frontend targeted)', standardFrontendTargetedSuccess],
      ['full', fullSuccess],
      ['full (run_e2e=false)', fullNoE2eSuccess],
    ] as const) {
      const result = executeGate(env)
      expect(result.error, label).toBeUndefined()
      expect(result.status, `${label}: ${result.stdout}${result.stderr}`).toBe(0)
    }
  })

  // RFC-742 (capability list L1): the main CI is green without a macOS answer, and nothing else got looser.
  test('the terminal gate neither names nor needs a macOS result, and still fails on every bad Windows result', () => {
    expect(Object.keys(required.env)).not.toContain('E2E_MACOS_RESULT')
    expect(gate).not.toContain('e2e-macos')
    for (const base of [standardSuccess, fullSuccess]) {
      expect(Object.keys(base)).not.toContain('E2E_MACOS_RESULT')
      // A leftover value, whatever it says, changes nothing.
      for (const leftover of ['cancelled', 'failure', 'skipped', '']) {
        const result = executeGate({ ...base, E2E_MACOS_RESULT: leftover })
        expect(result.status, `${result.stdout}${result.stderr}`).toBe(0)
      }
      for (const id of CROSS_OS_E2E_AND_BUILD_JOB_IDS) {
        for (const outcome of ['failure', 'cancelled', 'skipped', '', 'unknown']) {
          const result = executeGate({ ...base, [resultEnv(id)]: outcome })
          expect(result.status, `${id}=${outcome}`).toBe(1)
          expect(result.stdout).toContain(
            `${id} concluded '${outcome || 'missing'}', expected 'success'`,
          )
        }
      }
    }
  })

  test('the actual required Bash script enforces BACKEND_TEST_MODE & FRONTEND_TEST_MODE invariants and rejects invalid full-mode downgrades', () => {
    for (const base of [standardSuccess, fullSuccess]) {
      for (const badBackendMode of ['', 'yes', 'TRUE', '1', 'auto', 'none']) {
        const result = executeGate({ ...base, BACKEND_TEST_MODE: badBackendMode })
        expect(result.status).toBe(1)
        expect(result.stdout).toContain(
          `invalid BACKEND_TEST_MODE '${badBackendMode || 'missing'}'`,
        )
      }
      for (const badFrontendMode of ['', 'yes', 'TRUE', '1', 'auto', 'none']) {
        const result = executeGate({ ...base, FRONTEND_TEST_MODE: badFrontendMode })
        expect(result.status).toBe(1)
        expect(result.stdout).toContain(
          `invalid FRONTEND_TEST_MODE '${badFrontendMode || 'missing'}'`,
        )
      }
    }
    const invalidFullContract = executeGate({
      ...fullSuccess,
      RUN_BACKEND_FULL: 'false',
      BACKEND_TEST_MODE: 'contract',
      TEST_BACKEND_POSTGRESQL_RESULT: 'skipped',
    })
    expect(invalidFullContract.status).toBe(1)
    expect(invalidFullContract.stdout).toContain('CI_MODE=full requires BACKEND_TEST_MODE=full')

    const invalidFullTargeted = executeGate({
      ...fullSuccess,
      RUN_BACKEND_FULL: 'false',
      BACKEND_TEST_MODE: 'targeted',
      TEST_BACKEND_RESULT: 'skipped',
      TEST_BACKEND_POSTGRESQL_RESULT: 'skipped',
      TEST_BACKEND_TARGETED_RESULT: 'success',
    })
    expect(invalidFullTargeted.status).toBe(1)
    expect(invalidFullTargeted.stdout).toContain('CI_MODE=full requires BACKEND_TEST_MODE=full')

    const invalidFullLinuxOnlyE2e = executeGate({
      ...fullSuccess,
      RUN_CROSS_OS_E2E: 'false',
      ...skippedCrossOsE2eBuildEnvs,
    })
    expect(invalidFullLinuxOnlyE2e.status).toBe(1)
    expect(invalidFullLinuxOnlyE2e.stdout).toContain(
      'CI_MODE=full requires RUN_CROSS_OS_E2E=true when RUN_E2E=true',
    )

    for (const badPgOutcome of ['success', 'failure', 'cancelled', '', 'unknown']) {
      const result = executeGate({
        ...standardFrontendOnlySuccess,
        TEST_BACKEND_POSTGRESQL_RESULT: badPgOutcome,
      })
      expect(result.status).toBe(1)
      expect(result.stdout).toContain(
        `test-backend-postgresql concluded '${badPgOutcome || 'missing'}', expected 'skipped'`,
      )
    }
    for (const badBackendOutcome of ['skipped', 'failure', 'cancelled', '']) {
      const result = executeGate({
        ...standardFrontendOnlySuccess,
        TEST_BACKEND_RESULT: badBackendOutcome,
      })
      expect(result.status).toBe(1)
      expect(result.stdout).toContain(
        `test-backend concluded '${badBackendOutcome || 'missing'}', expected 'success'`,
      )
    }
  })

  test('the actual required Bash script enforces orthogonal RUN_E2E checks and rejects invalid values', () => {
    for (const base of [standardSuccess, fullSuccess]) {
      for (const badRunE2e of ['', 'yes', 'TRUE', '1', 'auto']) {
        const result = executeGate({ ...base, RUN_E2E: badRunE2e })
        expect(result.status).toBe(1)
        expect(result.stdout).toContain(`invalid RUN_E2E '${badRunE2e || 'missing'}'`)
      }
    }
    for (const base of [standardNoE2eSuccess, fullNoE2eSuccess]) {
      for (const id of E2E_AND_BUILD_JOB_IDS) {
        for (const badOutcome of ['success', 'failure', 'cancelled', '', 'unknown']) {
          const result = executeGate({ ...base, [resultEnv(id)]: badOutcome })
          expect(result.status).toBe(1)
          expect(result.stdout).toContain(
            `${id} concluded '${badOutcome || 'missing'}', expected 'skipped'`,
          )
        }
      }
    }
  })

  test('the actual required Bash script rejects invalid or missing CI_MODE and failed detect-changes', () => {
    for (const mode of ['', 'unknown', 'docs', 'fast', 'FULL']) {
      const result = executeGate({ ...fullSuccess, CI_MODE: mode })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(1)
      expect(result.stdout).toContain(`invalid CI_MODE '${mode || 'missing'}'`)
    }
    for (const base of [docsOnlySuccess, standardSuccess, fullSuccess]) {
      for (const outcome of ['failure', 'cancelled', 'skipped', '', 'unknown']) {
        const result = executeGate({ ...base, DETECT_CHANGES_RESULT: outcome })
        expect(result.error).toBeUndefined()
        expect(result.status).toBe(1)
        expect(result.stdout).toContain(
          `detect-changes concluded '${outcome || 'missing'}', expected 'success'`,
        )
      }
    }
  })

  test('the actual required Bash script fails closed in docs-only when fast gate fails or full-ci was not skipped', () => {
    for (const outcome of ['failure', 'cancelled', 'skipped', '', 'unknown']) {
      const result = executeGate({ ...docsOnlySuccess, DOCS_FAST_GATE_RESULT: outcome })
      expect(result.status).toBe(1)
      expect(result.stdout).toContain(
        `docs-fast-gate concluded '${outcome || 'missing'}', expected 'success'`,
      )
    }
    for (const outcome of ['success', 'failure', 'cancelled', '', 'unknown']) {
      const result = executeGate({ ...docsOnlySuccess, FULL_CI_RESULT: outcome })
      expect(result.status).toBe(1)
      expect(result.stdout).toContain(
        `full-ci concluded '${outcome || 'missing'}', expected 'skipped'`,
      )
    }
  })

  for (const outcome of ['failure', 'cancelled', 'skipped', '', 'unknown']) {
    test(`the actual required Bash script rejects ${outcome || 'missing'} in every full-mode gate`, () => {
      const fullRequiredJobs = CI_WORK_JOB_IDS.filter(
        (id) => id !== 'test-backend-targeted' && id !== 'test-frontend-targeted',
      )
      for (const id of ['full-ci', ...fullRequiredJobs]) {
        const result = executeGate({ ...fullSuccess, [resultEnv(id)]: outcome })
        expect(result.error).toBeUndefined()
        expect(result.status).toBe(1)
        expect(result.stdout).toContain(
          `${id} concluded '${outcome || 'missing'}', expected 'success'`,
        )
      }
    })
  }

  test('the actual required Bash script enforces exact standard-mode expectations (migration skipped, docs-fast-gate skipped)', () => {
    for (const badMigration of ['success', 'failure', 'cancelled', '', 'unknown']) {
      const result = executeGate({
        ...standardSuccess,
        TEST_BACKEND_MIGRATION_RESULT: badMigration,
      })
      expect(result.status).toBe(1)
      expect(result.stdout).toContain(
        `test-backend-migration concluded '${badMigration || 'missing'}', expected 'skipped'`,
      )
    }
    for (const base of [standardSuccess, fullSuccess]) {
      for (const badDocsGate of ['success', 'failure', 'cancelled', '', 'unknown']) {
        const result = executeGate({ ...base, DOCS_FAST_GATE_RESULT: badDocsGate })
        expect(result.status).toBe(1)
        expect(result.stdout).toContain(
          `docs-fast-gate concluded '${badDocsGate || 'missing'}', expected 'skipped'`,
        )
      }
    }
    for (const id of CI_WORK_JOB_IDS.filter(
      (jobId) =>
        jobId !== 'test-backend-migration' &&
        jobId !== 'test-backend-targeted' &&
        jobId !== 'test-frontend-targeted',
    )) {
      const result = executeGate({ ...standardSuccess, [resultEnv(id)]: 'skipped' })
      expect(result.status).toBe(1)
      expect(result.stdout).toContain(`${id} concluded 'skipped', expected 'success'`)
    }
  })

  test('fixture cache is per runner job and is never restored from Actions storage', () => {
    for (const job of [
      work.jobs['test-backend'],
      work.jobs['test-backend-postgresql'],
      work.jobs['test-backend-migration'],
      work.jobs['test-backend-targeted'],
      nightly.jobs['test-backend-full'],
    ]) {
      const cacheStep = job.steps.find(
        (step: { name?: string }) => step.name === 'Prepare job-local immutable test fixture cache',
      )
      expect(cacheStep.run).toBe(
        'echo "AW_TEST_FIXTURE_CACHE_DIR=$RUNNER_TEMP/aw-test-fixtures" >> "$GITHUB_ENV"',
      )
    }
    for (const job of [
      ...(Object.values(work.jobs) as { steps: { uses?: string; with?: { path?: string } }[] }[]),
      nightly.jobs['test-backend-full'] as {
        steps: { uses?: string; with?: { path?: string } }[]
      },
    ]) {
      for (const step of job.steps) {
        if (step.uses?.startsWith('actions/cache@')) {
          expect(step.with?.path).not.toContain('aw-test-fixtures')
          expect(step.with?.path).not.toContain('AW_TEST_FIXTURE_CACHE_DIR')
        }
      }
    }
  })
})

describe('RFC-615 / RFC-627 no-install CI scripts and timing workflow resolution', () => {
  test('all no-install CI scripts import only Bun builtins, node:* builtins, and local sibling modules', () => {
    const noInstallScripts = [
      'scripts/ci/workflow-source.ts',
      'scripts/ci/backend-shared-pool.ts',
      'scripts/ci/backend-shards.ts',
      'scripts/ci/e2e-shards.ts',
      'scripts/ci/classify-ci-changes.ts',
      'scripts/ci/macos-e2e.ts',
      'scripts/ci/refresh-backend-timings.ts',
      'scripts/ci/compose-backend-timings.ts',
      'scripts/ci/refresh-e2e-timings.ts',
      'scripts/ci/rfc359-p0-mutations-core.ts',
      'scripts/ci/run-postgresql-gate.ts',
      'scripts/ci/run-backend-file-list.ts',
      'scripts/ci/run-system-mocks-tests.ts',
      'scripts/ci/run-frontend-contract-tests.ts',
      'scripts/ci/run-backend-frontend-contract-tests.ts',
    ]
    for (const relPath of noInstallScripts) {
      const source = readFileSync(resolve(root, relPath), 'utf8')
      const imports = [...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((m) => m[1]!)
      for (const specifier of imports) {
        const allowed =
          specifier === 'bun' || specifier.startsWith('node:') || specifier.startsWith('./')
        expect(allowed, `${relPath} imports third-party package '${specifier}'`).toBe(true)
      }
      expect(source, relPath).not.toContain("from 'yaml'")
    }
    expect(readFileSync(resolve(root, 'scripts/ci/workflow-source.ts'), 'utf8')).toContain(
      "import { YAML } from 'bun'",
    )
    const collector = parse(readFileSync(resolve(root, '.github/workflows/ci-timings.yml'), 'utf8'))
    const collectorBun = collector.jobs.collect.steps.find(
      (step: { uses?: string }) => step.uses === 'oven-sh/setup-bun@v2',
    )
    expect(collectorBun.with['bun-version']).toBe('1.4.3')
    const detectBun = entry.jobs['detect-changes'].steps.find(
      (step: { uses?: string }) => step.uses === 'oven-sh/setup-bun@v2',
    )
    expect(detectBun.with['bun-version']).toBe('1.4.3')
  })

  function resolveSource(parent: string, child = workSource) {
    const requested: string[] = []
    const result = resolveCiWorkSource((path) => {
      requested.push(path)
      if (path === entryPath) return parent
      if (path === CI_WORKFLOW_PATH) return child
      throw new Error(`Unexpected source path: ${path}`)
    })
    return { result, requested }
  }

  test('reads the exact child path through the same source-SHA callback for current, RFC-690, RFC-635, RFC-627, and 13-job legacy ci-work', () => {
    expect(resolveSource(entrySource)).toEqual({
      result: { path: CI_WORKFLOW_PATH, workflow: workSource },
      requested: [entryPath, CI_WORKFLOW_PATH],
    })
    const rfc690Jobs = Object.fromEntries(RFC690_CI_WORK_JOB_IDS.map((id) => [id, {}]))
    const rfc690Work = stringify({ on: { workflow_call: {} }, jobs: rfc690Jobs })
    expect(resolveSource(entrySource, rfc690Work)).toEqual({
      result: { path: CI_WORKFLOW_PATH, workflow: rfc690Work },
      requested: [entryPath, CI_WORKFLOW_PATH],
    })
    const rfc635Jobs = Object.fromEntries(RFC635_CI_WORK_JOB_IDS.map((id) => [id, {}]))
    const rfc635Work = stringify({ on: { workflow_call: {} }, jobs: rfc635Jobs })
    expect(resolveSource(entrySource, rfc635Work)).toEqual({
      result: { path: CI_WORKFLOW_PATH, workflow: rfc635Work },
      requested: [entryPath, CI_WORKFLOW_PATH],
    })
    const rfc627Jobs = Object.fromEntries(RFC627_CI_WORK_JOB_IDS.map((id) => [id, {}]))
    const rfc627Work = stringify({ on: { workflow_call: {} }, jobs: rfc627Jobs })
    expect(resolveSource(entrySource, rfc627Work)).toEqual({
      result: { path: CI_WORKFLOW_PATH, workflow: rfc627Work },
      requested: [entryPath, CI_WORKFLOW_PATH],
    })
    const legacyJobs = Object.fromEntries(LEGACY_CI_WORK_JOB_IDS.map((id) => [id, {}]))
    const legacyWork = stringify({ on: { workflow_call: {} }, jobs: legacyJobs })
    expect(resolveSource(entrySource, legacyWork)).toEqual({
      result: { path: CI_WORKFLOW_PATH, workflow: legacyWork },
      requested: [entryPath, CI_WORKFLOW_PATH],
    })
  })

  test('historical monolithic runs require no child that did not exist at that commit', () => {
    const historical = stringify({
      name: 'CI',
      on: { push: { branches: ['main'] } },
      jobs: work.jobs,
    })
    expect(resolveSource(historical, 'must not read')).toEqual({
      result: { path: entryPath, workflow: historical },
      requested: [entryPath],
    })
  })

  test('rejects mixed, remote, renamed and absent calculation sources', () => {
    expect(() =>
      resolveSource(stringify({ ...entry, jobs: { ...entry.jobs, 'test-backend': {} } })),
    ).toThrow('Mixed')
    for (const uses of [
      'owner/repo/.github/workflows/ci-work.yml@main',
      './.github/workflows/other.yml',
      undefined,
    ]) {
      expect(() => resolveSource(stringify({ ...entry, jobs: { 'full-ci': { uses } } }))).toThrow(
        'Unknown source',
      )
    }
    expect(() => resolveSource('name: CI\njobs: {}')).toThrow('Unknown source')
    expect(() =>
      resolveCiWorkSource((path) => {
        if (path === entryPath) return entrySource
        throw new Error('absent at source commit')
      }),
    ).toThrow('absent at source commit')
  })

  test('rejects extra triggers and missing or unrelated source job groups', () => {
    for (const on of [
      { push: {} },
      { workflow_call: {}, push: {} },
      { workflow_call: {}, repository_dispatch: {} },
    ]) {
      expect(() => resolveSource(entrySource, stringify({ ...work, on }))).toThrow('reusable only')
    }
    const missing = { ...work.jobs }
    delete missing['test-backend']
    for (const jobs of [missing, { ...work.jobs, unexpected: {} }]) {
      expect(() => resolveSource(entrySource, stringify({ ...work, jobs }))).toThrow(
        'unknown job population',
      )
    }
  })

  test('resolves backend-full-nightly.yml and rejects missing triggers or unknown job populations', () => {
    expect(
      resolveNightlyBackendSource((path) => {
        if (path !== BACKEND_FULL_NIGHTLY_PATH) throw new Error(`Unexpected path: ${path}`)
        return nightlySource
      }),
    ).toEqual({ path: BACKEND_FULL_NIGHTLY_PATH, workflow: nightlySource })

    for (const bad of [
      stringify({ on: { schedule: [] }, jobs: { 'test-backend-full': {} } }),
      stringify({ on: { workflow_dispatch: {} }, jobs: { 'test-backend-full': {} } }),
      stringify({
        on: { schedule: [], workflow_dispatch: {} },
        jobs: { 'test-backend': {} },
      }),
      stringify({
        on: { schedule: [], workflow_dispatch: {} },
        jobs: { 'test-backend-full': {}, extra: {} },
      }),
    ]) {
      expect(() => resolveNightlyBackendSource(() => bad)).toThrow()
    }
  })

  test('resolves e2e-cross-os-nightly.yml and rejects missing triggers or unknown job populations', () => {
    expect(
      resolveCrossOsNightlyE2ESource((path) => {
        if (path !== E2E_CROSS_OS_NIGHTLY_PATH) throw new Error(`Unexpected path: ${path}`)
        return crossOsNightlySource
      }),
    ).toEqual({ path: E2E_CROSS_OS_NIGHTLY_PATH, workflow: crossOsNightlySource })

    const validJobs = Object.fromEntries(CROSS_OS_NIGHTLY_E2E_JOB_IDS.map((id) => [id, {}]))
    const missingOne = { ...validJobs }
    delete missingOne['e2e-windows-full']
    for (const bad of [
      stringify({ on: { schedule: [] }, jobs: validJobs }),
      stringify({ on: { workflow_dispatch: {} }, jobs: validJobs }),
      stringify({ on: { schedule: [], workflow_dispatch: {} }, jobs: missingOne }),
      stringify({
        on: { schedule: [], workflow_dispatch: {} },
        jobs: { ...validJobs, unexpected: {} },
      }),
    ]) {
      expect(() => resolveCrossOsNightlyE2ESource(() => bad)).toThrow()
    }
  })
})
