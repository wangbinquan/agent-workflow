// RFC-626 T14 (design §7「端到端（发布版升级矩阵 L1 的新种子）」「升级后可启动」「每一类处置的种子都跑
// 完整的校验」): overlay seeds on the released v0.19.2 build, the automatic upgrade as the CLI runs it,
// and the independent resolution oracle.
//
// Independence (repository rule, CLAUDE.md「发版」; RFC-398 seeds/README.md): the overlay seeds describe
// what an old v0.19.2 database could hold, and `rfc626/oracle.json` is hand-written from
// design §3.2–§3.4 and the old release's semantics. Nothing here imports the converter
// (`platform/persistence/migration/conversion`) or derives an expectation from its output; keys are
// encoded by the matrix's own independent `encodedKey` / `keyCell` (data.ts).
import { test } from 'bun:test'
import { Database, type SQLQueryBindings } from 'bun:sqlite'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { composeEpochSwitchMaterial } from '@/bootstrap/conversionRules'
import { createSourceWatch } from '@/platform/persistence/migration/freeze/sourceWatch'
import { loadConfig } from '@/platform/configuration/fileConfiguration'
import { createEpochSwitchApplication } from '@/modules/system-operations/application/epochSwitch/application'
import { autoUpgrade } from '@/modules/system-operations/application/epochSwitch/autoUpgrade'
import { composeLocalEpochSwitchDependencies } from '@/modules/system-operations/composition/localEpochSwitch'
import { parseEpochSwitchJournal } from '@/modules/system-operations/domain/epochSwitch/model'
import {
  createAutoUpgradeRecords,
  recordProvisionedOnce,
} from '@/modules/system-operations/infrastructure/epochSwitch/autoUpgradeRecords'
import { createLegacyMigrationFinalize } from '@/modules/system-operations/infrastructure/epochSwitch/legacyMigrationFinalize'
import { createAutoUpgradeSessionLock } from '@/modules/system-operations/infrastructure/local/autoUpgradeSessionLock'
import { autoUpgradeTestCheckpoint } from '@/modules/system-operations/infrastructure/local/autoUpgradeTestHooks'
import { createUpgradeProvisioning } from '@/modules/system-operations/infrastructure/local/epochSwitchInstallation'
import { startMaintenanceTicker } from '@/platform/background/maintenanceTicker'
import { runGit } from '@/platform/execution/local/gitProcess'
import { readRegistry, sha256 } from '../../../../../scripts/release-upgrade/lib/io'
import type { Json } from '../../../../../scripts/release-upgrade/lib/model'
import {
  columns,
  quoteIdentifier,
  sqliteValue,
} from '../../../../../scripts/release-upgrade/lib/seed-ledger'
import { resolveTestProviders } from '../eachProvider'
import { prepareRfc395SourceManifest } from '../rfc395SourceManifestFixture'
import { buildReleaseHome, type BuiltRelease } from './build'
import {
  equal,
  invariant,
  pgSnapshot,
  sqliteSnapshot,
  UPGRADE_TIME,
  type Row,
  type Snapshot,
} from './data'
import {
  checkApiExpectations,
  installMockRuntime,
  startSourceDaemon,
  type MatrixDaemon,
} from './daemon'
import {
  canonicalOf,
  concrete,
  mismatch,
  oracleKey,
  readOverlay,
  readResolutionOracle,
  RFC626_FIXTURES,
  type ExpectedArtifact,
  type ExpectedDisposition,
  type ExpectedFinalize,
  type ExpectedRecord,
  type ExpectedRow,
  type ExpectedSettlement,
  type MatchContext,
  type OverlayContent,
  type OverlayRow,
  type OverlaySeed,
  type OverlayWorktree,
  type Provider,
  type ResolutionOracle,
  type ScenarioOracle,
} from './rfc626Fixtures'

export {
  mismatch,
  oracleKey,
  readOverlay,
  readResolutionOracle,
  RFC626_FIXTURES,
  type ExpectedArtifact,
  type ExpectedDisposition,
  type ExpectedFinalize,
  type ExpectedRecord,
  type ExpectedRow,
  type ExpectedSettlement,
  type MatchContext,
  type OverlayContent,
  type OverlayRow,
  type OverlaySeed,
  type OverlayWorktree,
  type Provider,
  type ResolutionOracle,
  type ScenarioOracle,
}

function rowsFor(seed: OverlaySeed, provider: Provider): OverlayRow[] {
  return seed.rows.filter((row) => !row.providers || row.providers.includes(provider))
}

function contentPath(home: string, path: string): string {
  const absolute = resolve(home, path)
  invariant(absolute.startsWith(`${resolve(home)}${sep}`), `content path escapes home: ${path}`)
  return absolute
}

function materializeOverlayContent(built: BuiltRelease, seed: OverlaySeed): void {
  for (const path of seed.removeContent ?? []) {
    const absolute = contentPath(built.home, path)
    invariant(
      existsSync(absolute),
      `${seed.scenario}: removed content is not in the ledger: ${path}`,
    )
    rmSync(absolute, { recursive: true, force: true })
  }
  for (const file of seed.content ?? []) {
    const absolute = contentPath(built.home, file.path)
    const bytes = Buffer.from(file.utf8, 'utf8')
    if (file.sha256 !== undefined)
      equal(sha256(bytes), file.sha256, `${seed.scenario}: overlay content digest ${file.path}`)
    invariant(
      !existsSync(absolute),
      `${seed.scenario}: overlay content already exists: ${file.path}`,
    )
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, bytes, { flag: 'wx' })
  }
}

async function git(cwd: string, args: string[], label: string): Promise<void> {
  const result = await runGit(cwd, args)
  invariant(result.exitCode === 0, `${label}: git ${args.join(' ')}: ${result.stderr}`)
}

async function materializeOverlayWorktrees(built: BuiltRelease, seed: OverlaySeed): Promise<void> {
  for (const entry of seed.worktrees ?? []) {
    const label = `${seed.scenario}: worktree ${entry.path}`
    const repository = contentPath(built.home, entry.repository)
    const worktree = contentPath(built.home, entry.path)
    invariant(!existsSync(worktree), `${label} already exists`)
    if (!existsSync(repository)) {
      mkdirSync(repository, { recursive: true })
      await git(repository, ['init', '-q', '-b', entry.baseBranch], label)
      await git(
        repository,
        [
          '-c',
          'user.name=RFC-626 fixture',
          '-c',
          'user.email=rfc626@example.invalid',
          'commit',
          '-q',
          '--allow-empty',
          '-m',
          'upgrade example',
        ],
        label,
      )
    }
    mkdirSync(dirname(worktree), { recursive: true })
    await git(
      repository,
      ['worktree', 'add', '-q', '-b', entry.branch, worktree, entry.baseBranch],
      label,
    )
  }
}

function replaced(seed: OverlaySeed, row: OverlayRow, base: Row): Row {
  const copy: Row = { ...base }
  for (const [column, pairs] of Object.entries(row.replace ?? {})) {
    const original = copy[column]
    invariant(typeof original === 'string', `${seed.scenario}: ${row.table}.${column} is not text`)
    let value: string = original
    for (const [from, to] of pairs) {
      invariant(value.includes(from), `${seed.scenario}: ${row.table}.${column} lacks ${from}`)
      value = value.replaceAll(from, to)
    }
    copy[column] = value
  }
  return copy
}

function insertSqliteOverlayRows(db: Database, built: BuiltRelease, seed: OverlaySeed): void {
  db.transaction(() => {
    for (const [index, row] of rowsFor(seed, 'sqlite').entries()) {
      const label = `${seed.scenario} row ${index} (${row.op} ${row.table})`
      const allowed = new Set(columns(db, row.table).map(({ name }) => name))
      invariant(allowed.size > 0, `${label}: table absent from v0.19.2`)
      for (const name of [...Object.keys(row.values), ...Object.keys(row.replace ?? {})])
        invariant(allowed.has(name), `${label}: column absent from v0.19.2: ${name}`)
      let values: Record<string, SQLQueryBindings>
      if (row.op === 'clone') {
        invariant(row.from && Object.keys(row.from).length, `${label}: clone needs a selector`)
        const selector = Object.keys(row.from)
        const found = db
          .query<
            Row,
            SQLQueryBindings[]
          >(`SELECT * FROM ${quoteIdentifier(row.table)} WHERE ${selector.map((name) => `${quoteIdentifier(name)} IS ?`).join(' AND ')}`)
          .all(...selector.map((name) => sqliteValue(row.from![name]!, built.home)))
        equal(found.length, 1, `${label}: clone source rows`)
        values = replaced(seed, row, found[0]!) as Record<string, SQLQueryBindings>
      } else {
        invariant(!row.from && !row.replace, `${label}: insert takes values only`)
        values = {}
      }
      for (const [name, value] of Object.entries(row.values))
        values[name] = sqliteValue(value, built.home)
      const names = Object.keys(values)
      db.query(
        `INSERT INTO ${quoteIdentifier(row.table)} (${names.map(quoteIdentifier).join(',')}) VALUES (${names.map(() => '?').join(',')})`,
      ).run(...names.map((name) => values[name]!))
    }
  })()
}

function applySqliteOverlays(built: BuiltRelease, seeds: readonly OverlaySeed[]): void {
  const db = new Database(built.sourcePath)
  try {
    // The ledger itself is inserted without FK enforcement (buildSeedDatabase); the overlays are
    // applied in two stages so zero-violation seeds are verified clean BEFORE any intentional
    // foreignKeyViolations seed (such as `set-aside`) is inserted.
    db.exec('PRAGMA foreign_keys=OFF')
    const cleanSeeds = seeds.filter((seed) => (seed.foreignKeyViolations ?? []).length === 0)
    const violatingSeeds = seeds.filter((seed) => (seed.foreignKeyViolations ?? []).length > 0)
    for (const seed of cleanSeeds) insertSqliteOverlayRows(db, built, seed)
    if (cleanSeeds.length > 0) {
      const cleanViolations = db
        .query<{ table: string }, []>('PRAGMA foreign_key_check')
        .all()
        .map((violation) => violation.table)
      equal(
        [...new Set(cleanViolations)].sort(),
        [],
        `${cleanSeeds.map((s) => s.scenario).join('+')}: unexpected foreign-key violations`,
      )
    }
    const expectedViolations = new Set<string>()
    for (const seed of violatingSeeds) {
      insertSqliteOverlayRows(db, built, seed)
      for (const table of seed.foreignKeyViolations ?? []) expectedViolations.add(table)
    }
    if (violatingSeeds.length > 0) {
      const violations = db
        .query<{ table: string }, []>('PRAGMA foreign_key_check')
        .all()
        .map((violation) => violation.table)
      equal(
        [...new Set(violations)].sort(),
        [...expectedViolations].sort(),
        `${violatingSeeds.map((s) => s.scenario).join('+')}: the old database's own foreign-key violations`,
      )
    }
    equal(db.query('PRAGMA quick_check').all(), [{ quick_check: 'ok' }], 'overlay quick_check')
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    built.before = sqliteSnapshot(db)
  } finally {
    db.close()
  }
}

async function applyPostgresqlOverlays(
  built: BuiltRelease,
  seeds: readonly OverlaySeed[],
): Promise<void> {
  const labelPrefix = seeds.map((s) => s.scenario).join('+')
  invariant(built.database && built.contract, `${labelPrefix}: PostgreSQL source absent`)
  // PostgreSQL enforces the old foreign keys: rows that break them are SQLite-only overlay rows,
  // and an insert that broke one here fails the transaction.
  const sql = built.database.sql
  const physical = (table: string): string =>
    built.contract!.tables.find((entry) => entry.id === table)?.providerTables.postgresql ?? table
  const types = new Map(
    (
      await sql.unsafe<{ table_name: string; column_name: string; data_type: string }[]>(
        "SELECT table_name,column_name,data_type FROM information_schema.columns WHERE table_schema='agent_workflow'",
      )
    ).map((column) => [`${column.table_name}.${column.column_name}`, column.data_type]),
  )
  // The ledger value representation is SQLite-shaped (booleans as 0/1); bind what the old
  // PostgreSQL column type takes, never a re-encoded text form.
  const bind = (table: string, column: string, value: Json): unknown => {
    const bound = sqliteValue(value, built.home)
    return types.get(`${table}.${column}`) === 'boolean' && typeof bound === 'number'
      ? bound !== 0
      : bound
  }
  await sql.begin(async (tx) => {
    await tx.unsafe('SET LOCAL search_path TO agent_workflow, public')
    for (const seed of seeds) {
      for (const [index, row] of rowsFor(seed, 'postgresql').entries()) {
        const label = `${seed.scenario} row ${index} (${row.op} ${row.table})`
        const table = physical(row.table)
        for (const name of [...Object.keys(row.values), ...Object.keys(row.replace ?? {})])
          invariant(types.has(`${table}.${name}`), `${label}: column absent from v0.19.2: ${name}`)
        let values: Record<string, unknown>
        if (row.op === 'clone') {
          invariant(row.from && Object.keys(row.from).length, `${label}: clone needs a selector`)
          const selector = Object.keys(row.from)
          const found = await tx.unsafe<Row[]>(
            `SELECT * FROM agent_workflow.${quoteIdentifier(table)} WHERE ${selector.map((name, i) => `${quoteIdentifier(name)} = $${i + 1}`).join(' AND ')}`,
            selector.map((name) => bind(table, name, row.from![name]!)),
          )
          equal(found.length, 1, `${label}: clone source rows`)
          values = replaced(seed, row, { ...found[0]! })
        } else {
          invariant(!row.from && !row.replace, `${label}: insert takes values only`)
          values = {}
        }
        for (const [name, value] of Object.entries(row.values))
          values[name] = bind(table, name, value)
        const names = Object.keys(values)
        await tx.unsafe(
          `INSERT INTO agent_workflow.${quoteIdentifier(table)} (${names.map(quoteIdentifier).join(',')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(',')})`,
          names.map((name) => values[name]),
        )
      }
    }
  })
  built.before = await pgSnapshot(sql)
}

/** Writes one or more disjoint overlays into the stopped v0.19.2 installation, then refreshes `built.before`. */
export async function applyOverlays(
  built: BuiltRelease,
  seeds: readonly OverlaySeed[],
): Promise<void> {
  invariant(seeds.length > 0, 'at least one overlay seed is required')
  for (const seed of seeds) {
    invariant(
      seed.providers.includes(built.provider),
      `${seed.scenario}: no ${built.provider} variant`,
    )
    materializeOverlayContent(built, seed)
    await materializeOverlayWorktrees(built, seed)
  }
  if (built.provider === 'sqlite') applySqliteOverlays(built, seeds)
  else await applyPostgresqlOverlays(built, seeds)
}

/** Writes the overlay into the stopped v0.19.2 installation, then refreshes `built.before`. */
export async function applyOverlay(built: BuiltRelease, seed: OverlaySeed): Promise<void> {
  await applyOverlays(built, [seed])
}

// ---------------------------------------------------------------------------------------------
// The automatic upgrade (same composition as the CLI and the matrix's in-process mode)
// ---------------------------------------------------------------------------------------------

/**
 * `upgrade.ts#automaticUpgrade` observes the conversion input through the dry run; the automatic
 * mode of RFC-626 no longer rehearses (design §4.2), so this runs the same composition without that
 * observer. The fixed clock is the matrix's plan time (`fixtureInputs.ts`).
 */
export async function automaticUpgradeDirect(
  built: BuiltRelease,
): Promise<{ operationId: string }> {
  const appHome = built.home,
    env = built.env,
    config = loadConfig(join(appHome, 'config.json'))
  const lock = createAutoUpgradeSessionLock({
    appHome,
    startMonitor: (onTick) =>
      startMaintenanceTicker({
        job: 'auto-upgrade-lock',
        intervalMs: 1000,
        phaseOffsetMs: 1000,
        keepAlive: true,
        onTick,
      }),
  })
  const records = createAutoUpgradeRecords(appHome)
  const provisioning = createUpgradeProvisioning({
    appHome,
    env,
    database: config.database,
    recordProvisioned: recordProvisionedOnce(records),
  })
  const sourceWatch = createSourceWatch()
  try {
    const epoch = composeLocalEpochSwitchDependencies(composeEpochSwitchMaterial(), {
      appHome,
      env,
      config,
      ...(config.database.provider === 'sqlite'
        ? {
            testSeams: {
              sourceManifest: () => prepareRfc395SourceManifest({ provider: 'sqlite' }),
            },
          }
        : {}),
      autoUpgradeRecords: records,
      retainedDatabases: provisioning?.retained,
      progress: undefined,
      automatic: {
        sourceWatch,
        sessionLock: lock,
        checkpoint: autoUpgradeTestCheckpoint,
        nextTargetLocation: provisioning?.nextTargetLocation,
      },
    })
    epoch.now = () => UPGRADE_TIME
    const result = await autoUpgrade({
      epoch,
      application: createEpochSwitchApplication(epoch),
      records,
      lock,
      legacy: createLegacyMigrationFinalize({ appHome, env }),
      provisioning,
      // RFC-749: no installation reaches the converter any more. What it does is still looked at here.
      installationRefusal: async () => null,
      converts: true,
      enabled: config.autoEpochMigration !== false,
      standalone: true,
    })
    // G1: the automatic upgrade does not refuse because of data.
    equal(result.outcome, 'done', `RFC-626 automatic upgrade ${JSON.stringify(result)}`)
    invariant(result.operationId, 'automatic operation ID missing')
    const journal = parseEpochSwitchJournal(
      readFileSync(
        join(appHome, 'database-migrations', result.operationId, 'epoch-switch.json'),
        'utf8',
      ),
    )
    equal(journal.payload.phase, 'verified', 'upgrade verified before any daemon write')
    return { operationId: result.operationId }
  } finally {
    sourceWatch.close()
  }
}

function applies(entry: { readonly providers?: readonly Provider[] }, provider: Provider): boolean {
  return !entry.providers || entry.providers.includes(provider)
}

function selectRows(snapshot: Snapshot, table: string, key: Readonly<Record<string, Json>>): Row[] {
  return (snapshot.get(table) ?? []).filter((row) =>
    Object.entries(key).every(([column, value]) => canonicalOf(row[column]) === canonicalOf(value)),
  )
}

function parse(value: unknown): unknown {
  return JSON.parse(String(value))
}

/** The twelve checks and eleven probes of the conversion's own validation, each passed. */
export function checkCompleteValidation(oracle: ResolutionOracle, target: Snapshot): void {
  const runs = target.get('aw_meta_migration_runs') ?? []
  equal(runs.length, 1, 'one conversion run')
  const report = parse(runs[0]!.validation_json) as {
    passed: boolean
    checks: { check: string; passed: boolean }[]
    probes: { id: string; passed: boolean }[]
    blocks: unknown[]
    contentDrift: unknown[]
  }
  equal(report.passed, true, 'validation passed')
  equal(
    report.checks.map((check) => check.check).sort(),
    [...oracle.validation.checks].sort(),
    'all twelve validation checks ran',
  )
  equal(
    report.checks.filter((check) => !check.passed),
    [],
    'every validation check passed',
  )
  equal(
    report.probes.map((probe) => probe.id).sort(),
    [...oracle.validation.probes].sort(),
    'all eleven read-only probes ran',
  )
  equal(
    report.probes.filter((probe) => !probe.passed),
    [],
    'every read-only probe passed',
  )
  equal(report.blocks, [], 'validation produced no blocks')
  equal(report.contentDrift, [], 'validation found no content drift')
  equal(target.get('aw_meta_migration_blocks') ?? [], [], 'no conversion, load or plan blocks')
}

/**
 * RFC-690 P0-2: Compares one composite upgraded target against all constituent scenarios'
 * hand-written oracle expectations, unioning global settlements while evaluating every
 * scenario's rows, dispositions, records, artifacts, finalize receipts and history packages
 * under its own `MatchContext`.
 */
export function checkCompositeResolutionOracle(
  built: BuiltRelease,
  seeds: readonly OverlaySeed[],
  oracle: ResolutionOracle,
  target: Snapshot,
): void {
  invariant(seeds.length > 0, 'at least one overlay seed is required')
  const provider = built.provider
  const failures: unknown[] = []
  const attempt = (prefix: string, label: string, body: () => void) => {
    try {
      body()
    } catch (error) {
      failures.push(new Error(`${prefix} ${label}: ${String(error)}`))
    }
  }
  const fail = (prefix: string, label: string, detail: string | null) => {
    if (detail) failures.push(new Error(`${prefix} ${label}: ${detail}`))
  }

  const scenarioEntries = seeds.map((seed) => {
    const scenario = oracle.scenarios[seed.scenario]
    invariant(scenario, `oracle has no scenario ${seed.scenario}`)
    return { seed, scenario }
  })
  const compositeLabel = seeds.map((s) => s.scenario).join('+')
  const allSettlements = scenarioEntries.flatMap(({ scenario }) => scenario.settlements)

  attempt(compositeLabel, 'validation', () => checkCompleteValidation(oracle, target))
  const run = (target.get('aw_meta_migration_runs') ?? [])[0]
  const plan = run
    ? (parse(run.conversion_plan_json) as {
        resolution?: string
        settlements?: {
          taskId: string
          cause: string
          originalStatus: string
          blockCodes: string[]
          parentTaskId: string | null
        }[]
      })
    : undefined
  attempt(compositeLabel, 'plan', () => {
    invariant(plan, 'no conversion plan')
    equal(plan.resolution, 'automatic', 'the conversion plan records automatic resolution')
    const settled = plan.settlements ?? []
    equal(
      settled.map((entry) => entry.taskId).sort(),
      allSettlements.map((entry) => entry.taskId).sort(),
      'exactly the expected tasks are ended (design §3.2.1)',
    )
    for (const wanted of allSettlements) {
      const actual = settled.find((entry) => entry.taskId === wanted.taskId)
      if (!actual) continue
      equal(
        [actual.cause, actual.originalStatus, actual.parentTaskId],
        [wanted.cause, wanted.originalStatus, wanted.parentTaskId],
        `settlement ${wanted.taskId}`,
      )
      for (const code of wanted.blockCodesInclude)
        invariant(
          actual.blockCodes.includes(code),
          `settlement ${wanted.taskId} lacks ${code}: ${JSON.stringify(actual.blockCodes)}`,
        )
      if (wanted.cause === 'parent-cascade')
        equal(actual.blockCodes, [], `cascade ${wanted.taskId} carries no block code`)
    }
  })
  // proposal §6 item 1: every task the oracle does not end keeps its status.
  attempt(compositeLabel, 'unchanged tasks', () => {
    const ended = new Set(allSettlements.map((entry) => entry.taskId))
    for (const source of built.before.get('tasks') ?? []) {
      if (ended.has(String(source.id))) continue
      const migrated = selectRows(target, 'tasks', { id: String(source.id) })
      equal(migrated.length, 1, `task ${String(source.id)} converted`)
      equal(migrated[0]!.status, source.status, `task ${String(source.id)} keeps its status`)
    }
  })

  const dispositions = target.get('aw_meta_migration_row_dispositions') ?? []
  const archives = target.get('aw_meta_migration_archives') ?? []
  const records = (target.get('aw_meta_migration_records') ?? []).map((row) => ({
    unitId: String(row.unit_id),
    record: parse(row.record_json) as { kind: string; code?: string; payload?: unknown },
  }))
  const receipts = target.get('aw_meta_migration_artifact_receipts') ?? []

  for (const { seed, scenario } of scenarioEntries) {
    const ctx: MatchContext = { scenario: seed.scenario, seed }
    for (const expected of scenario.rows.filter((entry) => applies(entry, provider)))
      attempt(seed.scenario, `row ${expected.table} ${JSON.stringify(expected.key)}`, () => {
        const found = selectRows(target, expected.table, expected.key)
        if (expected.expect === 'absent') {
          equal(found.length, 0, `absent (${expected.why})`)
          return
        }
        equal(found.length, 1, `present (${expected.why})`)
        const sourceRow = selectRows(built.before, expected.table, expected.key)[0]
        fail(
          seed.scenario,
          `row ${expected.table} ${JSON.stringify(expected.key)}`,
          mismatch(found[0], expected.columns ?? {}, { ...ctx, sourceRow }),
        )
      })
    for (const expected of (scenario.dispositions ?? []).filter((entry) =>
      applies(entry, provider),
    ))
      attempt(seed.scenario, `disposition ${expected.sourceTable}`, () => {
        const key = String(concrete(expected.sourceKey, ctx))
        const found = dispositions.filter(
          (row) => row.source_table === expected.sourceTable && row.source_key === key,
        )
        const matching = found.filter(
          (row) =>
            row.class === expected.class &&
            (expected.kind === undefined || row.kind === expected.kind) &&
            (expected.decisionCode === undefined ||
              mismatch(
                (parse(row.decision_json ?? 'null') as { code?: string } | null)?.code,
                expected.decisionCode,
                ctx,
              ) === null),
        )
        invariant(
          matching.length > 0,
          `${key}: no ${expected.class}/${expected.kind ?? '*'} disposition (${expected.why}); found ${JSON.stringify(found.map((row) => [row.class, row.kind, row.decision_json]))}`,
        )
        if (expected.class !== 'archived') return
        for (const row of matching) {
          const archive = archives.filter((entry) => entry.archive_ref === row.archive_ref)
          equal(archive.length, 1, `${key}: the set-aside row has its archive`)
          const bytes = archive[0]!.bytes as Uint8Array
          equal(`archive:sha256:${sha256(bytes)}`, row.archive_ref, `${key}: archive digest`)
          const payload = JSON.parse(Buffer.from(bytes).toString('utf8')) as {
            canonical?: { key?: unknown }
            raw?: unknown
          }
          // The archive carries the source row as it was read (design §3.3): its key cells are
          // the source key's cells.
          equal(
            payload.canonical?.key,
            (JSON.parse(key.slice(4)) as [string, unknown[]])[1],
            `${key}: archive holds the source row`,
          )
          if (expected.raw === 'present')
            invariant(payload.raw !== null && payload.raw !== undefined, `${key}: raw evidence`)
          if (expected.raw === 'absent') equal(payload.raw ?? null, null, `${key}: no raw evidence`)
        }
      })
    for (const expected of (scenario.records ?? []).filter((entry) => applies(entry, provider)))
      attempt(seed.scenario, `record ${expected.code ?? `${expected.codePrefix}*`}`, () => {
        const candidates = records.filter(
          ({ record }) =>
            record.kind === 'decision' &&
            typeof record.code === 'string' &&
            (expected.code === undefined || record.code === expected.code) &&
            (expected.codePrefix === undefined || record.code.startsWith(expected.codePrefix)),
        )
        const matching = candidates.filter(
          ({ record }) => mismatch(record.payload, expected.payload, ctx) === null,
        )
        invariant(
          matching.length > 0,
          `no matching decision record (${expected.why}); closest: ${JSON.stringify(
            candidates
              .slice(0, 5)
              .map(({ record }) => [record.code, mismatch(record.payload, expected.payload, ctx)]),
          )}`,
        )
      })
    for (const expected of (scenario.artifacts ?? []).filter((entry) => applies(entry, provider)))
      attempt(seed.scenario, `artifact ${expected.sourceTable}.${expected.sourceColumn}`, () => {
        const key = String(concrete(expected.sourceKey, ctx))
        const found = receipts.filter(
          (row) =>
            row.source_table === expected.sourceTable &&
            row.source_key === key &&
            row.source_column === expected.sourceColumn,
        )
        invariant(found.length > 0, `${key}: no artifact receipt (${expected.why})`)
        for (const row of found)
          fail(
            seed.scenario,
            `artifact ${expected.sourceTable}.${expected.sourceColumn}`,
            mismatch(row, expected.columns, ctx),
          )
      })
    for (const expected of (scenario.finalize ?? []).filter((entry) => applies(entry, provider)))
      attempt(seed.scenario, `finalize ${expected.targetTable}`, () => {
        const key = String(concrete(expected.targetKey, ctx))
        const matching = records.filter(
          ({ unitId, record }) =>
            unitId.startsWith('v3:finalize:reference:') &&
            record.code === 'v3-finalize-reference' &&
            mismatch(
              record.payload,
              {
                targetTable: expected.targetTable,
                targetKey: key,
                foreignKey: expected.foreignKey,
                references: expected.references,
                action: expected.action,
              },
              ctx,
            ) === null,
        )
        equal(matching.length, 1, `one finalize disposition for ${key} (${expected.why})`)
        if (expected.action === 'set-aside') {
          const ref = (matching[0]!.record.payload as { archive?: string }).archive
          const archive = archives.filter((entry) => entry.archive_ref === ref)
          equal(archive.length, 1, `${key}: finalize archive`)
          equal(archive[0]!.kind, 'deleted-row', `${key}: finalize archive kind`)
        }
      })
    if (scenario.historyPackages)
      attempt(seed.scenario, 'history packages', () => {
        const packages = target.get('code_history_archives') ?? []
        const index = target.get('code_history_id_index') ?? []
        const setAside = scenario.historyPackages!.setAside ?? []
        for (const table of scenario.historyPackages!.tables) {
          const source = built.before.get(table)
          invariant(source, `history table absent from the source: ${table}`)
          const packaged = source.length - setAside.filter((entry) => entry.table === table).length
          const found = packages.filter((row) => row.source_table === table)
          // T0-7: one package per table, its index complete, or the daemon cannot start.
          equal(found.length, 1, `exactly one package for ${table}`)
          equal(
            Number(found[0]!.row_count),
            packaged,
            `${table} package holds every source row that was not set aside`,
          )
          equal(
            index.filter((row) => row.archive_id === found[0]!.id).length,
            packaged,
            `${table} index covers the package`,
          )
        }
        for (const { table, originalId } of setAside)
          equal(
            index.filter((row) => row.original_id === originalId).length,
            0,
            `${table}/${originalId} was set aside, not packaged`,
          )
        for (const { table, originalId } of scenario.historyPackages!.indexed) {
          const archive = packages.find((row) => row.source_table === table)
          invariant(archive, `no package for ${table}`)
          equal(
            index.filter((row) => row.archive_id === archive.id && row.original_id === originalId)
              .length,
            1,
            `${table}/${originalId} is indexed`,
          )
        }
      })
  }
  if (failures.length) throw new AggregateError(failures, 'RFC-626 resolution oracle failed')
}

/**
 * Compares the upgraded target with the scenario's hand-written expectations. All failures are
 * collected so one run reports every difference.
 */
export function checkResolutionOracle(
  built: BuiltRelease,
  seed: OverlaySeed,
  oracle: ResolutionOracle,
  target: Snapshot,
): void {
  checkCompositeResolutionOracle(built, [seed], oracle, target)
}

// ---------------------------------------------------------------------------------------------
// Daemon helpers
// ---------------------------------------------------------------------------------------------

export function items(value: unknown): Row[] {
  if (Array.isArray(value)) return value as Row[]
  invariant(value && typeof value === 'object', 'API collection absent')
  for (const key of ['items', 'rows', 'runs', 'tasks', 'skills', 'reviews'])
    if (Array.isArray((value as Row)[key])) return (value as Row)[key] as Row[]
  throw new Error(`Unexpected API collection ${JSON.stringify(value).slice(0, 2000)}`)
}

class RefusalMissing extends Error {}

/** The request must fail; returns the failure text (status, body and daemon output). */
export async function requestRefused(
  daemon: MatrixDaemon,
  path: string,
  method = 'GET',
  body?: unknown,
): Promise<string> {
  try {
    const value = await daemon.request(path, method, body)
    throw new RefusalMissing(`${method} ${path} succeeded: ${JSON.stringify(value).slice(0, 2000)}`)
  } catch (error) {
    if (error instanceof RefusalMissing) throw error
    return String(error)
  }
}

/** Approves every pending review round of the task until it is done (as `newTaskToDone`). */
export async function approveUntilDone(daemon: MatrixDaemon, taskId: string): Promise<void> {
  const deadline = Date.now() + 90_000,
    approved = new Set<string>()
  while (Date.now() < deadline) {
    const current = (await daemon.request(`/api/tasks/${taskId}`)) as Row
    if (current.status === 'done') return
    invariant(
      !['failed', 'canceled'].includes(String(current.status)),
      `upgraded review task did not continue: ${JSON.stringify(current)}\n${daemon.child.output}`,
    )
    if (current.status === 'awaiting_review')
      for (const review of items(await daemon.request('/api/reviews')).filter(
        (entry) => entry.taskId === taskId && entry.awaitingReview,
      )) {
        const key = `${String(review.nodeRunId)}/${String(review.reviewIteration)}`
        if (approved.has(key)) continue
        await daemon.request(`/api/reviews/${String(review.nodeRunId)}/decision`, 'POST', {
          decision: 'approved',
          reviewIteration: review.reviewIteration,
        })
        approved.add(key)
      }
    await new Promise((settle) => setTimeout(settle, 50))
  }
  throw new Error(
    `upgraded review task did not finish: ${JSON.stringify(await daemon.request(`/api/tasks/${taskId}/node-runs`))}`,
  )
}

// ---------------------------------------------------------------------------------------------
// One case = one seed on one provider
// ---------------------------------------------------------------------------------------------

export interface ResolutionCase {
  readonly built: BuiltRelease
  readonly seed: OverlaySeed
  readonly oracle: ResolutionOracle
  readonly target: Snapshot
  readonly daemon: MatrixDaemon
}

/**
 * Builds the released v0.19.2 installation, writes the overlay, upgrades automatically, checks the
 * complete validation and the oracle, then starts the current source's daemon (it must pass its
 * readiness: the fail-closed boot steps, the skill-operation recovery and the code-history query
 * index included) and runs the scenario's representative operation on it.
 */
export interface CompositeResolutionEntry {
  readonly scenario: string
  readonly operate: (input: ResolutionCase) => Promise<void>
}

/**
 * RFC-690 P0-2: Builds v0.19.2 once per provider, applies all disjoint RFC-626 overlay seeds
 * (verifying zero-violation seeds cleanly before inserting `set-aside`), runs `automaticUpgradeDirect`
 * once, checks the composite resolution oracle across every scenario, starts the source daemon once,
 * checks every base API expectation, and executes all representative operations in deterministic order.
 */
export function registerCompositeResolutionCase(
  provider: Provider,
  entries: readonly CompositeResolutionEntry[],
): void {
  const enabled = resolveTestProviders(process.env).includes(provider)
  const scenarioNames = entries.map((entry) => entry.scenario)
  ;(enabled ? test : test.skip)(
    `RFC-626 composite (${scenarioNames.join(', ')}) -> v0.19.2 / ${provider} / automatic upgrade, validation, oracle, daemon`,
    async () => {
      const started = performance.now()
      invariant(entries.length > 0, 'composite resolution case requires at least one scenario')
      const seeds = entries.map((entry) => readOverlay(entry.scenario))
      const baseTag = seeds[0]!.base
      for (const seed of seeds) {
        equal(seed.base, baseTag, `${seed.scenario}: shared base release`)
      }
      const oracle = readResolutionOracle()
      const release = readRegistry().releases.find((entry) => entry.tag === baseTag)
      invariant(release, `release ${baseTag} absent from the registry`)
      const built = await buildReleaseHome(release, provider, { skipBeforeSnapshot: true })
      let daemon: MatrixDaemon | undefined
      try {
        await applyOverlays(built, seeds)
        await automaticUpgradeDirect(built)
        const target = await built.snapshotTarget()
        checkCompositeResolutionOracle(built, seeds, oracle, target)
        await installMockRuntime(built)
        daemon = await startSourceDaemon(built)
        await checkApiExpectations(built, daemon)
        for (const [index, entry] of entries.entries()) {
          await entry.operate({
            built,
            seed: seeds[index]!,
            oracle,
            target,
            daemon,
          })
        }
        await daemon.stop()
        daemon = undefined
      } catch (error) {
        await daemon?.stop()
        daemon = undefined
        const evidence = mkdtempSync(join(tmpdir(), `rfc626-failed-composite-${provider}-`))
        cpSync(built.home, join(evidence, 'home'), { recursive: true })
        console.error(`RFC-626 failure evidence: ${evidence}`)
        throw error
      } finally {
        await daemon?.stop()
        await built.close()
      }
      invariant(
        performance.now() - started <= 240_000,
        `RFC-626 composite/${provider} exceeded the four-minute shard budget`,
      )
    },
    240_000,
  )
}

export function registerResolutionCase(
  scenario: string,
  provider: Provider,
  operate: (input: ResolutionCase) => Promise<void>,
): void {
  const enabled = resolveTestProviders(process.env).includes(provider)
  ;(enabled ? test : test.skip)(
    `RFC-626 ${scenario} -> v0.19.2 / ${provider} / automatic upgrade, validation, oracle, daemon`,
    async () => {
      const started = performance.now()
      const seed = readOverlay(scenario)
      const oracle = readResolutionOracle()
      const release = readRegistry().releases.find((entry) => entry.tag === seed.base)
      invariant(release, `release ${seed.base} absent from the registry`)
      const built = await buildReleaseHome(release, provider, { skipBeforeSnapshot: true })
      let daemon: MatrixDaemon | undefined
      try {
        await applyOverlay(built, seed)
        await automaticUpgradeDirect(built)
        const target = await built.snapshotTarget()
        checkResolutionOracle(built, seed, oracle, target)
        await installMockRuntime(built)
        daemon = await startSourceDaemon(built)
        await checkApiExpectations(built, daemon)
        await operate({ built, seed, oracle, target, daemon })
        await daemon.stop()
        daemon = undefined
      } catch (error) {
        await daemon?.stop()
        daemon = undefined
        const evidence = mkdtempSync(join(tmpdir(), `rfc626-failed-${scenario}-${provider}-`))
        cpSync(built.home, join(evidence, 'home'), { recursive: true })
        console.error(`RFC-626 failure evidence: ${evidence}`)
        throw error
      } finally {
        await daemon?.stop()
        await built.close()
      }
      invariant(
        performance.now() - started <= 240_000,
        `RFC-626 ${scenario}/${provider} exceeded the four-minute shard budget`,
      )
    },
    240_000,
  )
}
