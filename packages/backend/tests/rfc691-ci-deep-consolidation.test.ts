// RFC-691: comprehensive positive + negative regression guards for all 4 tracks of
// deep CI consolidation, backend pool isolation recovery, E2E daemon sharing, migration
// consolidation, and frontend dom-shared migration (zero protection loss).
import { describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { parse as parseYaml } from 'yaml'
import { BACKEND_TEST_META_GUARD_FILES } from '../../../scripts/ci/classify-ci-changes'
import {
  BACKEND_E2E_CONTRACT_TESTS,
  BACKEND_FRONTEND_CONTRACT_TESTS,
} from '../../../scripts/ci/run-backend-frontend-contract-tests'
import { isMigrationTierTest } from '../../../scripts/ci/backend-shards'
import {
  PURE_SQLITE_MIGRATION_TEST_FILES,
  PURE_SQLITE_UNIT_BATCH_FILES,
  SHARED_BATCH_POOL_FILES,
  SQLITE_APP_BATCH_POOL_FILES,
  SQLITE_INMEMORY_BATCH_POOL_FILES,
} from '../../../scripts/ci/backend-shared-pool'
import {
  buildShardExecutionUnits,
  isPureSqliteReleaseMatrixFile,
  SHARED_SQLITE_RELEASE_MATRIX_BATCH_TARGET_FILES,
} from '../../../scripts/ci/run-backend-shard'
import {
  readSqliteSentinelSidecar,
  writeSqliteSentinelSidecarAtomic,
} from './helpers/releaseUpgrade/build'
import {
  RELEASE_MOCK_OPENCODE_BINARY_ENV,
  resolveReleaseMockOpencodeBinary,
} from './helpers/releaseUpgrade/cliCommand'
import {
  getActiveWithScopedEnvDepth,
  isReservedScopedEnvKey,
  useScopedEnv,
  withScopedEnv,
} from './helpers/scopedEnv'

const REPO_ROOT = resolve(import.meta.dir, '../../..')

const MIGRATED_FRONTEND_DOM_SHARED_FILES = [
  'tests/clipboard-copy-text.test.ts',
  'tests/token-create-dialog.test.tsx',
  'tests/workgroup-room-lib.test.ts',
  'tests/use-popover-position.test.ts',
  'tests/use-resolved-theme.test.tsx',
  'tests/dialog-nested.test.tsx',
  'tests/plantuml-block.test.ts',
  'tests/employee-capability-panorama-active.test.tsx',
  'tests/responsibility-swimlane-auxiliary-cards.test.tsx',
  'tests/rfc616-employee-panorama-heat.test.tsx',
  'tests/workgroup-room.test.tsx',
] as const

const TARGET_ONLY_V3_FILES = [
  'packages/backend/tests/rfc349-postgresql-logical-target-finalization.test.ts',
  'packages/backend/tests/rfc395-epoch2-copy-batched-chunks.test.ts',
  'packages/backend/tests/rfc395-provider-move-recovery.test.ts',
  'packages/backend/tests/rfc395-v3-native-connection.test.ts',
  'packages/backend/tests/rfc395-v3-postgresql-target-preflight.test.ts',
  'packages/backend/tests/rfc626-finalize-dangling.test.ts',
  'packages/backend/tests/rfc626-sink-load-rejection.test.ts',
  'packages/backend/tests/rfc626-target-retire.test.ts',
  'packages/backend/tests/rfc626-trace-resolutions.test.ts',
  'packages/backend/tests/rfc626-validation-reconciliation.test.ts',
  'packages/backend/tests/rfc637-meta-store-scan.test.ts',
] as const

const SQLITE_RESUME_FAMILY_FILES = [
  'packages/backend/tests/rfc398-auto-upgrade-resume-discovery.test.ts',
  'packages/backend/tests/rfc398-auto-upgrade-resume-freeze.test.ts',
  'packages/backend/tests/rfc398-auto-upgrade-resume-activation.test.ts',
  'packages/backend/tests/rfc398-auto-upgrade-resume-verify-failure.test.ts',
  'packages/backend/tests/rfc398-auto-upgrade-resume-acceptance.test.ts',
  'packages/backend/tests/rfc398-auto-upgrade-resume-rollback.test.ts',
] as const

const Q3_COMPOSITE_FILES = [
  'packages/backend/tests/rfc395-q3-phase-early.test.ts',
  'packages/backend/tests/rfc395-q3-phase-conversion.test.ts',
  'packages/backend/tests/rfc395-q3-phase-activation.test.ts',
] as const

function extractStringArrayConst(sourcePath: string, constName: string): string[] {
  const sf = ts.createSourceFile(
    sourcePath,
    readFileSync(sourcePath, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  )
  const values: string[] = []
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === constName &&
      node.initializer &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      for (const el of node.initializer.elements) {
        if (ts.isStringLiteral(el) || ts.isNoSubstitutionTemplateLiteral(el)) {
          values.push(el.text)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return values
}

describe('RFC-691 Track 1 — P0 caches, pool isolation recovery & top-3 hotspots', () => {
  test('T1a: workflow cache keys scope SQLite templates per-shard with epoch1 inputs and exact-key mock opencode cache', () => {
    for (const rel of [
      '.github/workflows/ci-work.yml',
      '.github/workflows/backend-full-nightly.yml',
    ]) {
      const raw = readFileSync(resolve(REPO_ROOT, rel), 'utf8')
      const doc = parseYaml(raw) as {
        jobs: Record<
          string,
          {
            steps?: Array<{
              name?: string
              uses?: string
              with?: Record<string, string>
              run?: string
            }>
          }
        >
      }
      const migrationJob = doc.jobs['test-backend-migration'] ?? doc.jobs['test-backend-full']
      expect(migrationJob, `${rel} missing migration/full job`).toBeDefined()
      const steps = migrationJob!.steps ?? []

      const templateCache = steps.find(
        (s) =>
          s.uses?.startsWith('actions/cache@') &&
          s.with?.path?.includes('release-sqlite-templates'),
      )
      expect(templateCache, `${rel} missing release-sqlite-templates cache step`).toBeDefined()
      const tplKey = templateCache!.with!.key ?? ''
      expect(tplKey).toContain('release-sqlite-templates-v2-')
      expect(tplKey).toContain('matrix.shard')
      expect(tplKey).toContain('packages/backend/src/platform/persistence/migration/epoch1/**')
      expect(tplKey).toContain('packages/backend/tests/fixtures/release-upgrade/**')
      expect(tplKey).toContain('packages/backend/tests/helpers/releaseUpgrade/effects.ts')
      expect(tplKey).toContain('scripts/release-upgrade/**')

      const mockCache = steps.find(
        (s) =>
          s.uses?.startsWith('actions/cache@') &&
          s.with?.path?.includes('aw-release-mock-opencode'),
      )
      expect(mockCache, `${rel} missing aw-release-mock-opencode cache step`).toBeDefined()
      expect(
        mockCache!.with!['restore-keys'],
        `${rel} mock opencode cache must be exact-key only`,
      ).toBeUndefined()
      expect(mockCache!.with!.key).toContain('packages/backend/tests/fixtures/mock-opencode.ts')
      expect(mockCache!.with!.key).toContain(
        'packages/backend/tests/fixtures/matrix-mock-opencode-entry.ts',
      )

      const mockEntry = readFileSync(
        resolve(REPO_ROOT, 'packages/backend/tests/fixtures/matrix-mock-opencode-entry.ts'),
        'utf8',
      )
      expect(mockEntry).toContain('--version')
      expect(mockEntry).toContain('1.17.5')
    }
  })

  test('T1a: resolveReleaseMockOpencodeBinary fails closed on missing, empty, directory, or non-executable files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc691-mock-bin-'))
    try {
      expect(resolveReleaseMockOpencodeBinary({})).toBeNull()
      expect(
        resolveReleaseMockOpencodeBinary({
          [RELEASE_MOCK_OPENCODE_BINARY_ENV]: join(dir, 'missing'),
        }),
      ).toBeNull()
      expect(
        resolveReleaseMockOpencodeBinary({
          [RELEASE_MOCK_OPENCODE_BINARY_ENV]: dir,
        }),
      ).toBeNull()

      const emptyFile = join(dir, 'empty-bin')
      writeFileSync(emptyFile, '')
      chmodSync(emptyFile, 0o755)
      expect(
        resolveReleaseMockOpencodeBinary({
          [RELEASE_MOCK_OPENCODE_BINARY_ENV]: emptyFile,
        }),
      ).toBeNull()

      const nonExec = join(dir, 'non-exec')
      writeFileSync(nonExec, '#!/bin/sh\necho 1.17.5\n')
      chmodSync(nonExec, 0o644)
      if (process.platform !== 'win32') {
        expect(
          resolveReleaseMockOpencodeBinary({
            [RELEASE_MOCK_OPENCODE_BINARY_ENV]: nonExec,
          }),
        ).toBeNull()
      }

      const validExec = join(dir, 'valid-bin')
      writeFileSync(validExec, '#!/bin/sh\necho 1.17.5\n')
      chmodSync(validExec, 0o755)
      expect(
        resolveReleaseMockOpencodeBinary({
          [RELEASE_MOCK_OPENCODE_BINARY_ENV]: validExec,
        }),
      ).toBe(validExec)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('T1a: SQLite sentinel sidecar validates sha256 + sentinel + schema and rejects tampering', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc691-sidecar-'))
    try {
      const sidecarPath = join(dir, 'template.sentinel-targets.v1.json')
      const digest = 'a'.repeat(64)
      const sentinel = '/__AW_RELEASE_TEMPLATE_HOME__'
      const targets = [
        { table: 'repositories', column: 'local_path', isWithoutRowid: false, pkCols: ['id'] },
      ]
      writeSqliteSentinelSidecarAtomic(sidecarPath, {
        version: 1,
        artifactSha256: digest,
        sentinel,
        targets,
      })

      expect(readSqliteSentinelSidecar(sidecarPath, digest, sentinel)).toEqual(targets)
      expect(readSqliteSentinelSidecar(sidecarPath, 'b'.repeat(64), sentinel)).toBeNull()
      expect(readSqliteSentinelSidecar(sidecarPath, digest, '/other')).toBeNull()

      // Malformed target item -> fail closed (null)
      writeFileSync(
        sidecarPath,
        JSON.stringify({
          version: 1,
          artifactSha256: digest,
          sentinel,
          targets: [{ table: '', column: 'x', isWithoutRowid: false, pkCols: [] }],
        }),
      )
      expect(readSqliteSentinelSidecar(sidecarPath, digest, sentinel)).toBeNull()

      // Corrupt JSON -> fail closed (null)
      writeFileSync(sidecarPath, '{not-json')
      expect(readSqliteSentinelSidecar(sidecarPath, digest, sentinel)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('T1a: pure SQLite release-upgrade matrix batches pack up to 2 files per worker unit', () => {
    expect(SHARED_SQLITE_RELEASE_MATRIX_BATCH_TARGET_FILES).toBe(2)
    // An odd number, so that one unit is not full.
    const realMatrixFiles = PURE_SQLITE_MIGRATION_TEST_FILES.filter(
      isPureSqliteReleaseMatrixFile,
    ).slice(0, 3)
    expect(realMatrixFiles).toHaveLength(3)
    const weights: Record<string, number> = Object.fromEntries(
      realMatrixFiles.map((f) => [f, 5_000]),
    )
    const units = buildShardExecutionUnits({
      selectedFiles: realMatrixFiles,
      tier: 'migration',
      coverage: false,
      workers: 2,
      weights,
    })
    expect(units.length).toBe(2)
    expect(units.every((u) => !u.isolate && !u.usesPg && u.files.length <= 2)).toBe(true)
    expect(units.flatMap((u) => u.files).sort()).toEqual([...realMatrixFiles].sort())
  })

  test('T1b: scopedEnv enforces reserved-key rejection, nested LIFO restoration, and clean depth tracking', async () => {
    for (const reserved of [
      'AW_TEST_PROVIDERS',
      'AGENT_WORKFLOW_TEST_HOME',
      'AW_RELEASE_MOCK_OPENCODE_BINARY',
      'AW_BACKEND_CLI_BINARY',
      'BUN_OPTIONS',
      'NODE_ENV',
      'HOME',
      'PATH',
      'CI',
      'TZ',
      '',
    ]) {
      expect(isReservedScopedEnvKey(reserved) || reserved === '').toBe(true)
      expect(() => withScopedEnv({ [reserved]: '1' }, () => {})).toThrow(
        /refuses to mutate reserved or empty/,
      )
    }

    const key = 'RFC691_SCOPED_ENV_TEST_KEY'
    expect(process.env[key]).toBeUndefined()
    expect(getActiveWithScopedEnvDepth()).toBe(0)

    const out = await withScopedEnv({ [key]: 'outer' }, async () => {
      expect(process.env[key]).toBe('outer')
      expect(getActiveWithScopedEnvDepth()).toBe(1)
      const inner = withScopedEnv({ [key]: 'inner' }, () => {
        expect(process.env[key]).toBe('inner')
        expect(getActiveWithScopedEnvDepth()).toBe(2)
        return 'ok'
      })
      expect(process.env[key]).toBe('outer')
      expect(getActiveWithScopedEnvDepth()).toBe(1)
      return inner
    })
    expect(out).toBe('ok')
    expect(process.env[key]).toBeUndefined()
    expect(getActiveWithScopedEnvDepth()).toBe(0)

    // Throwing callback still restores cleanly and decrements depth.
    await expect(
      withScopedEnv({ [key]: 'boom' }, async () => {
        expect(process.env[key]).toBe('boom')
        throw new Error('expected failure')
      }),
    ).rejects.toThrow('expected failure')
    expect(process.env[key]).toBeUndefined()
    expect(getActiveWithScopedEnvDepth()).toBe(0)
  })

  const scoped = useScopedEnv()
  test('T1b: useScopedEnv restores mutated keys deterministically on restore()', () => {
    const key = 'RFC691_USE_SCOPED_ENV_TEST_KEY'
    expect(process.env[key]).toBeUndefined()
    scoped.set(key, 'temp-val')
    expect(process.env[key]).toBe('temp-val')
    scoped.restore()
    expect(process.env[key]).toBeUndefined()
  })

  test('T1b & T1c: backend shared pools recovered, architectureReport split, turnEngine finally cleanup, and top-3 hotspot optimizations intact', () => {
    // Pool recovery floors (RFC-691: massive recovery across unit + inmemory + app + pure-sqlite pools)
    // RFC-735: the pool lost the guards of finished moves, which were most of its read-only files.
    // RFC-749: the pure SQLite migration files lost the 55 releases from before the upgrade floor.
    expect(SHARED_BATCH_POOL_FILES.length).toBeGreaterThanOrEqual(700)
    expect(SQLITE_INMEMORY_BATCH_POOL_FILES.length).toBeGreaterThanOrEqual(380)
    expect(SQLITE_APP_BATCH_POOL_FILES.length).toBeGreaterThanOrEqual(1_300)
    expect(PURE_SQLITE_UNIT_BATCH_FILES.length).toBeGreaterThanOrEqual(580)
    expect(PURE_SQLITE_MIGRATION_TEST_FILES.length).toBeGreaterThanOrEqual(120)

    // Specific newly-recovered suites verified in-pool
    expect(SQLITE_APP_BATCH_POOL_FILES).toContain(
      'packages/backend/tests/rfc630-observation-performance.test.ts',
    )
    expect(SQLITE_APP_BATCH_POOL_FILES).toContain(
      'packages/backend/tests/rfc668-realtime-topics-owner-instances-boundary.test.ts',
    )
    expect(SQLITE_APP_BATCH_POOL_FILES).toContain(
      'packages/backend/tests/rfc669-task-topic-owner-instance-boundary.test.ts',
    )
    expect(SQLITE_APP_BATCH_POOL_FILES).toContain(
      'packages/backend/tests/rfc671-tasks-list-topic-websocket-exit-boundary.test.ts',
    )

    // architectureReport.ts has zero child_process imports; Git reader lives in architectureReportGitSource.ts
    const archReport = readFileSync(
      resolve(REPO_ROOT, 'packages/backend/tests/architecture/architectureReport.ts'),
      'utf8',
    )
    expect(archReport).not.toContain('node:child_process')
    expect(
      existsSync(
        resolve(REPO_ROOT, 'packages/backend/tests/architecture/architectureReportGitSource.ts'),
      ),
    ).toBe(true)

    // turnEngine.ts cleans up liveTurnAborts in finally
    const turnEngine = readFileSync(
      resolve(REPO_ROOT, 'packages/backend/src/modules/intent/application/turnEngine.ts'),
      'utf8',
    )
    expect(turnEngine).toContain('finally')
    expect(turnEngine).toContain('liveTurnAborts.delete')

    // T1c hotspot optimizations intact (shared immutable text/exists host, never mutable SourceFile;
    // statisticsOracle batched insert = 1_000; transactionEffects callable prefilter)
    const sharedProgram = readFileSync(
      resolve(
        REPO_ROOT,
        'packages/backend/tests/architecture/rfc629-shared-program-guards.test.ts',
      ),
      'utf8',
    )
    expect(sharedProgram).toContain('SHARED_TEXT_CACHE')
    expect(sharedProgram).toContain('SHARED_EXISTS_CACHE')
    expect(sharedProgram).not.toContain('sourceFileCache')

    const statsOracle = readFileSync(
      resolve(REPO_ROOT, 'packages/backend/tests/helpers/statisticsOracle.ts'),
      'utf8',
    )
    expect(statsOracle).toContain('live: 1_000')
    expect(statsOracle).toContain('background: 1_000')
  })
})

describe('RFC-691 Track 2 — E2E daemon sharing, sweeps & macOS OS_CORE', () => {
  test('T2a/T2b/T2c: sharedBasicTest adoption >= 83, sharedCommitTest adoption, WeakMap caches, and sweep daemon sharing', () => {
    const e2eDir = resolve(REPO_ROOT, 'e2e')
    const specFiles = readdirSync(e2eDir).filter((f) => f.endsWith('.spec.ts'))
    let sharedBasicCount = 0
    const sharedCommitSpecs: string[] = []
    for (const file of specFiles) {
      const text = readFileSync(join(e2eDir, file), 'utf8')
      if (text.includes('sharedBasicTest')) sharedBasicCount += 1
      if (text.includes('sharedCommitTest')) sharedCommitSpecs.push(file)
    }
    expect(sharedBasicCount).toBeGreaterThanOrEqual(83)
    expect(sharedCommitSpecs.sort()).toEqual([
      'commit-push-rejection.spec.ts',
      'commit-push.spec.ts',
      'rfc319-worktree-and-commit.spec.ts',
    ])

    // T2b sweeps: ux-consistency uses sharedBasicTest and restores light / en-US;
    // focus-ring-clip uses sharedBasicTest and darwin concurrency = 2;
    // a11y isolates /onboarding context and keeps literal page.goto paths.
    const uxSpec = readFileSync(join(e2eDir, 'ux-consistency.spec.ts'), 'utf8')
    expect(uxSpec).toContain('sharedBasicTest')
    expect(uxSpec).not.toContain('startDaemon(')
    expect(uxSpec).toContain("'light'")
    expect(uxSpec).toContain("'en-US'")

    const focusSpec = readFileSync(join(e2eDir, 'focus-ring-clip.spec.ts'), 'utf8')
    expect(focusSpec).toContain('sharedBasicTest')
    expect(focusSpec).not.toContain('startDaemon(')

    const a11ySpec = readFileSync(join(e2eDir, 'a11y.spec.ts'), 'utf8')
    expect(a11ySpec).toContain('/onboarding')
    expect(a11ySpec).toContain('newContext')

    // Helpers key caches by WeakMap<DaemonHandle, ...>
    for (const helper of ['workflowEditor.ts', 'a11yObservability.ts']) {
      const text = readFileSync(join(e2eDir, 'helpers', helper), 'utf8')
      expect(text, `e2e/helpers/${helper} must use WeakMap<DaemonHandle`).toMatch(
        /WeakMap<\s*DaemonHandle\b/,
      )
    }

    // rfc319-worktree-and-commit uses unified runtime-scenario stub
    const rfc319Spec = readFileSync(join(e2eDir, 'rfc319-worktree-and-commit.spec.ts'), 'utf8')
    expect(rfc319Spec).toContain("stubMode: 'runtime-scenario'")
  })
})

describe('RFC-691 Track 3 — Migration consolidation & V2/V3 PG harness acceleration', () => {
  test('T3a: frozenValues & SQLite resume helper stay free of PG imports; 6 SQLite resume families live in PURE_SQLITE_MIGRATION_TEST_FILES', () => {
    const frozenValues = readFileSync(
      resolve(REPO_ROOT, 'packages/backend/tests/helpers/rfc395V2/frozenValues.ts'),
      'utf8',
    )
    expect(frozenValues).not.toContain('rfc398Postgresql')
    expect(frozenValues).not.toContain('rfc395FixturePostgresql')
    expect(frozenValues).not.toContain("from 'bun'")

    const sqliteResumeHelper = readFileSync(
      resolve(REPO_ROOT, 'packages/backend/tests/helpers/rfc398AutoUpgradeResume.ts'),
      'utf8',
    )
    expect(sqliteResumeHelper).not.toContain('rfc398Postgresql')
    expect(sqliteResumeHelper).toContain('export function registerResumePoints')

    const pgResumeHelper = readFileSync(
      resolve(REPO_ROOT, 'packages/backend/tests/helpers/rfc398AutoUpgradeResumePostgresql.ts'),
      'utf8',
    )
    expect(pgResumeHelper).not.toContain('bun:sqlite')
    expect(pgResumeHelper).toContain('export function registerPostgresqlResumePoint')

    const pureSqliteSet = new Set<string>(PURE_SQLITE_MIGRATION_TEST_FILES)
    for (const file of SQLITE_RESUME_FAMILY_FILES) {
      expect(existsSync(resolve(REPO_ROOT, file)), `missing ${file}`).toBe(true)
      expect(isMigrationTierTest(file), `${file} must belong to migration tier`).toBe(true)
      expect(pureSqliteSet.has(file), `${file} must be in PURE_SQLITE_MIGRATION_TEST_FILES`).toBe(
        true,
      )
    }
  })

  test('T3b: 3 Q3 composite suites replace 11 per-phase files and stay classified as PostgreSQL migration suites', () => {
    const pureSqliteSet = new Set<string>(PURE_SQLITE_MIGRATION_TEST_FILES)
    const q3CompositeHelper = 'describeQ3Phase' + 'Boundaries'
    for (const file of Q3_COMPOSITE_FILES) {
      expect(existsSync(resolve(REPO_ROOT, file)), `missing ${file}`).toBe(true)
      expect(isMigrationTierTest(file), `${file} must belong to migration tier`).toBe(true)
      expect(
        pureSqliteSet.has(file),
        `${file} must NOT be in PURE_SQLITE_MIGRATION_TEST_FILES`,
      ).toBe(false)
      const text = readFileSync(resolve(REPO_ROOT, file), 'utf8')
      expect(text).toContain(q3CompositeHelper)
    }
    const q3Helper = readFileSync(
      resolve(REPO_ROOT, 'packages/backend/tests/helpers/rfc395Q3PhaseBoundary.ts'),
      'utf8',
    )
    expect(q3Helper).toContain(`export function ${q3CompositeHelper}`)
    expect(q3Helper).toContain('420_000')
  })

  test('T3c: V3 FK-diff fast reset, PG truncate baseline cache, session cleanliness check, and sourceMode=none wiring', () => {
    const v3Harness = readFileSync(
      resolve(REPO_ROOT, 'packages/backend/tests/helpers/rfc395V3Harness.ts'),
      'utf8',
    )
    expect(v3Harness).toContain('baselineFkConstraints')
    expect(v3Harness).toContain("contype = 'f'")
    expect(v3Harness).toContain("sourceMode === 'none'")

    const fixtureGen = readFileSync(
      resolve(REPO_ROOT, 'packages/backend/tests/helpers/rfc395FixtureGeneration.ts'),
      'utf8',
    )
    expect(fixtureGen).toContain('pgTruncateBaselineCache')
    expect(fixtureGen).toContain('inspectPgSessionCleanliness')
    expect(fixtureGen).toContain('DISCARD PLANS')
    expect(fixtureGen).toContain('truncateDirtyAgentWorkflowTablesAndSequences')

    for (const file of TARGET_ONLY_V3_FILES) {
      const text = readFileSync(resolve(REPO_ROOT, file), 'utf8')
      expect(text, `${file} must pass sourceMode: 'none'`).toContain("sourceMode: 'none'")
    }

    const bootUrl = readFileSync(
      resolve(REPO_ROOT, 'packages/backend/tests/rfc395-boot-url-conversion.test.ts'),
      'utf8',
    )
    expect(bootUrl).toContain("initialSourceVersion: 'head'")
  })
})

describe('RFC-691 Track 4 — Frontend dom-shared migration, docs & contract registration', () => {
  test('T4a: exact 11 frontend tests moved out of domIsolatedFiles while keeping dom-isolated >= 18', () => {
    const vitestConfigPath = resolve(REPO_ROOT, 'packages/frontend/vitest.config.ts')
    const domIsolated = extractStringArrayConst(vitestConfigPath, 'domIsolatedFiles')
    expect(domIsolated.length).toBeGreaterThanOrEqual(18)
    expect(domIsolated.length).toBeLessThanOrEqual(129)

    const domIsolatedSet = new Set(domIsolated)
    for (const migrated of MIGRATED_FRONTEND_DOM_SHARED_FILES) {
      expect(
        existsSync(resolve(REPO_ROOT, 'packages/frontend', migrated)),
        `missing migrated frontend test ${migrated}`,
      ).toBe(true)
      expect(
        domIsolatedSet.has(migrated),
        `${migrated} should be in dom-shared, not domIsolatedFiles`,
      ).toBe(false)
    }

    // Harness self-tests must stay quarantined in dom-isolated.
    expect(domIsolatedSet.has('tests/test-harness-isolation.test.ts')).toBe(true)
    expect(domIsolatedSet.has('tests/unexpected-network-guard.test.ts')).toBe(true)
  })

  test('T4b: docs/env-flags.md documents AW_RELEASE_MOCK_OPENCODE_BINARY and RFC-691 test is registered in all 3 contract lists', () => {
    const envFlags = readFileSync(resolve(REPO_ROOT, 'docs/env-flags.md'), 'utf8')
    expect(envFlags).toContain('AW_RELEASE_MOCK_OPENCODE_BINARY')

    const selfPath = 'packages/backend/tests/rfc691-ci-deep-consolidation.test.ts'
    expect(BACKEND_TEST_META_GUARD_FILES).toContain(selfPath)
    expect(BACKEND_E2E_CONTRACT_TESTS).toContain(selfPath)
    expect(BACKEND_FRONTEND_CONTRACT_TESTS).toContain(selfPath)
  })
})
