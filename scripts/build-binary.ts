// P-5-05 build pipeline — produces a single executable that contains the
// daemon, the compiled frontend, the frozen epoch-1 migrations, and the epoch-2 schema history.
//
// Steps:
//   1. `bun --filter @agent-workflow/frontend build` → packages/frontend/dist/
//   2. Walk that dist + the independent SQLite/PostgreSQL migration histories
//      and render an in-memory
//      embed.generated.ts with `import … with { type: 'file' }` declarations
//      for every file. The runtime helpers in packages/backend/src/embed.ts
//      read from those imports.
//   3. Compile through Bun.build({ files }) so the generated module overrides
//      the on-disk stub only inside the build. The watched source tree is never
//      rewritten, so a binary build cannot restart a concurrently running dev
//      daemon.
//
// Run from the repo root: `bun run scripts/build-binary.ts`.
//
// Notes:
//   - This intentionally does no cross-compilation. Run it on each target OS.
//     CI invokes it per matrix entry.
//   - The binary name follows the design.md convention: macos / linux + arm64
//     / x86_64. (`process.arch` returns 'x64' for x86_64; we rename it.)

import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'

const repoRoot = resolve(import.meta.dirname, '..')
const frontendDist = join(repoRoot, 'packages', 'frontend', 'dist')
// Stored outside `packages/frontend/dist` so walkFiles(frontendDist) never embeds it.
const frontendDistStampPath = join(repoRoot, 'packages', 'frontend', '.dist-input-digest')
const migrationsDir = join(repoRoot, 'packages', 'backend', 'db', 'migrations')
const postgresqlMigrationsDir = join(repoRoot, 'packages', 'backend', 'db', 'postgresql-migrations')
const schemaHistoryDir = join(repoRoot, 'packages', 'backend', 'db', 'schema-history', 'epoch2')
const backendSrc = join(repoRoot, 'packages', 'backend', 'src')
// RFC-029: opencode plugin .mjs files that need to ride along inside the
// binary so the runner can copy them into per-run dirs at task time.
// RFC-492: the driver family lives in runtime-management's infrastructure.
const pluginsDir = join(
  backendSrc,
  'modules',
  'runtime-management',
  'infrastructure',
  'drivers',
  'opencode',
  'plugin',
)
const generatedPath = join(backendSrc, 'embed.generated.ts')
const mainEntry = join(backendSrc, 'main.ts')
const managedProcessLauncherEntry = join(
  backendSrc,
  'platform',
  'execution',
  'local',
  'managedProcessLauncherEntry.ts',
)
const gitCredentialHelperEntry = join(
  backendSrc,
  'platform',
  'execution',
  'local',
  'gitCredentialHelper.ts',
)
// RFC-311 实现门 P0-1:`new Worker(new URL('./x.ts', import.meta.url))` 不被
// bundler 追踪——worker 必须显式作为**额外入口**参与 --compile,否则发布版单
// 二进制里它 ModuleNotFound,备份的 off-thread VACUUM 每次都落到回退路径。
// 新增 worker 时把文件加进这个清单。是否允许同线程回退由能力本身决定：数据库
// 迁移读取器明确 fail-closed，绝不能因 Worker 丢失而把 184 表扫描退回 daemon 主线程。
const WORKER_ENTRIES = [
  join(backendSrc, 'platform', 'persistence', 'sqlite', 'backupVacuumWorker.ts'),
  join(backendSrc, 'bootstrap', 'maintenanceWorker.ts'),
  // RFC-370 §9.2 V9: the hosted deployment's Worker entry (registers its effects).
  join(backendSrc, 'bootstrap', 'maintenanceWorkerEntry.ts'),
  join(backendSrc, 'platform', 'persistence', 'sqliteLogicalSourceWorker.ts'),
  // RFC-633 D6: the SQLite statistics read Worker (page reads and statistic-job reads).
  join(
    backendSrc,
    'modules',
    'run-observability',
    'infrastructure',
    'statistics',
    'readWorker',
    'statisticsReadWorker.ts',
  ),
]
// Test-only external executables are owned by the unified system mock package.
const stubEntry = join(repoRoot, 'packages', 'system-mocks', 'src', 'runtime', 'dispatch.ts')
const systemMockToolEntry = join(repoRoot, 'packages', 'system-mocks', 'src', 'tool.ts')
const outDir = join(repoRoot, 'dist')
const mockInputDigestStampPath = join(outDir, '.mock-input-digest')

/**
 * RFC-254 T26 — `win32` is spelled `windows` in the artifact name, matching how
 * every other project (including OpenCode itself) names its release assets.
 */
function platformSuffix(): string {
  const raw = process.platform
  const platform = raw === 'darwin' ? 'macos' : raw === 'win32' ? 'windows' : raw
  const arch = process.arch === 'x64' ? 'x86_64' : process.arch
  return `${platform}-${arch}`
}

/**
 * The extension an executable must carry to BE executable on this platform.
 * Without `.exe`, Windows will not run the file at all — and the failure looks
 * like "file not found", not "not executable".
 */
function executableExtension(): string {
  return process.platform === 'win32' ? '.exe' : ''
}

function walkFiles(root: string): string[] {
  const out: string[] = []
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()!
    if (!existsSync(dir)) continue
    for (const entry of readdirSync(dir)) {
      if (entry === '.gitkeep') continue
      const abs = join(dir, entry)
      const st = statSync(abs)
      if (st.isDirectory()) stack.push(abs)
      else if (st.isFile()) out.push(abs)
    }
  }
  return out.sort()
}

function safeIdent(prefix: string, rel: string): string {
  return (
    prefix +
    '_' +
    rel.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '') +
    '_' +
    Math.abs(hashCode(rel)).toString(36)
  )
}

function hashCode(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) {
    h = (h << 5) - h + s.charCodeAt(i)
    h |= 0
  }
  return h
}

function fileBundleDigest(root: string, files: readonly string[]): string {
  const hash = createHash('sha256')
  for (const abs of files) {
    const rel = relative(root, abs).split(/[\\/]/).join(posix.sep)
    hash.update(rel)
    hash.update('\0')
    hash.update(readFileSync(abs))
    hash.update('\0')
  }
  return `sha256:${hash.digest('hex')}`
}

async function run(cmd: string[], cwd: string, env?: Record<string, string>): Promise<void> {
  process.stdout.write(`\n$ ${cmd.join(' ')}\n`)
  const proc = Bun.spawn(cmd, {
    cwd,
    stdout: 'inherit',
    stderr: 'inherit',
    ...(env === undefined ? {} : { env: { ...process.env, ...env } }),
  })
  const code = await proc.exited
  if (code !== 0) {
    throw new Error(`command failed (${code}): ${cmd.join(' ')}`)
  }
}

function relImport(absPath: string): string {
  // Imports in embed.generated.ts are resolved relative to backendSrc; if a staging dir sits on
  // another drive on Windows, `relative()` returns an absolute path, which Bun accepts directly.
  const rel = relative(backendSrc, absPath)
  const posixRel = rel.split(/[\\/]/).join(posix.sep)
  if (isAbsolute(rel)) return posixRel
  return posixRel.startsWith('.') ? posixRel : './' + posixRel
}

export interface BuildBinaryOptions {
  readonly buildProduction: boolean
  readonly buildE2e: boolean
  readonly reuseFrontendDist: boolean
  readonly reuseCachedMocks: boolean
  readonly mocksOnly: boolean
  readonly cliOnly: boolean
  readonly daemonWorkerManifestPath?: string
}

export function parseBuildBinaryArgs(argv: readonly string[]): BuildBinaryOptions {
  // `--daemon-worker <manifestPath>` compiles a single daemon binary inside an isolated cwd
  // so the parent process can overlap `agent-workflow` and `agent-workflow-e2e` compilation
  // without `.bun-build` collisions.
  const workerIdx = argv.indexOf('--daemon-worker')
  const daemonWorkerManifestPath =
    workerIdx >= 0 && typeof argv[workerIdx + 1] === 'string' && argv[workerIdx + 1]!.length > 0
      ? argv[workerIdx + 1]!
      : undefined
  // `--mocks-only` builds only `stub-opencode` + `system-mock-tool` (cache-eviction self-heal).
  // `--cli-only` builds only `agent-workflow-cli-<platform>-<arch>` (backend CLI + workers, no frontend).
  // `--e2e-only` explicitly takes precedence over `--include-e2e` (e.g. `bun run build:binary:e2e -- --e2e-only`).
  const mocksOnly = daemonWorkerManifestPath === undefined && argv.includes('--mocks-only')
  const cliOnly =
    daemonWorkerManifestPath === undefined && !mocksOnly && argv.includes('--cli-only')
  const e2eOnly = argv.includes('--e2e-only')
  const includeE2e = argv.includes('--include-e2e')
  return {
    buildProduction: daemonWorkerManifestPath === undefined && !mocksOnly && !cliOnly && !e2eOnly,
    buildE2e:
      daemonWorkerManifestPath === undefined && !mocksOnly && !cliOnly && (e2eOnly || includeE2e),
    reuseFrontendDist:
      daemonWorkerManifestPath === undefined &&
      !mocksOnly &&
      !cliOnly &&
      argv.includes('--reuse-frontend-dist'),
    reuseCachedMocks:
      daemonWorkerManifestPath === undefined &&
      !mocksOnly &&
      !cliOnly &&
      argv.includes('--reuse-cached-mocks'),
    mocksOnly,
    cliOnly,
    ...(daemonWorkerManifestPath !== undefined ? { daemonWorkerManifestPath } : {}),
  }
}

/**
 * RFC-635 D1: Compute the exact deterministic input digest matching the workflow
 * `system-mocks-bin-v1-...` cache key across all source, config, and lockfile inputs.
 */
export function computeMockBinaryInputDigest(root: string = repoRoot): string {
  const exactFiles = [
    'packages/system-mocks/package.json',
    'packages/system-mocks/tsconfig.json',
    'packages/shared/package.json',
    'packages/shared/tsconfig.json',
    'scripts/build-binary.ts',
    'tsconfig.base.json',
    'package.json',
    'bun.lock',
  ]
    .map((rel) => join(root, rel))
    .filter((abs) => existsSync(abs))
  const walkedFiles = [
    ...walkFiles(join(root, 'packages', 'system-mocks', 'src')),
    ...walkFiles(join(root, 'packages', 'shared', 'src')),
    ...exactFiles,
  ].sort()
  const hash = createHash('sha256')
  hash.update(`bun:${Bun.version}\0platform:${platformSuffix()}\0`)
  hash.update(fileBundleDigest(root, walkedFiles))
  return `sha256:${hash.digest('hex')}`
}

export function canReuseCachedMocks(options: {
  readonly reuseCachedMocks: boolean
  readonly mockDigest: string
  readonly stubOutfile: string
  readonly systemMockToolOutfile: string
  readonly stampPath?: string
}): boolean {
  const stampPath = options.stampPath ?? mockInputDigestStampPath
  if (!options.reuseCachedMocks || options.mockDigest.trim() === '') return false
  if (
    !existsSync(options.stubOutfile) ||
    !existsSync(options.systemMockToolOutfile) ||
    !existsSync(stampPath)
  ) {
    return false
  }
  try {
    return readFileSync(stampPath, 'utf8').trim() === options.mockDigest.trim()
  } catch {
    return false
  }
}

export function canReuseFrontendDist(options: {
  readonly reuseFrontendDist: boolean
  readonly distKey: string
  readonly distDir?: string
  readonly stampPath?: string
}): boolean {
  const distDir = options.distDir ?? frontendDist
  const stampPath = options.stampPath ?? frontendDistStampPath
  if (!options.reuseFrontendDist || options.distKey.trim() === '') return false
  if (!existsSync(join(distDir, 'index.html')) || !existsSync(stampPath)) return false
  try {
    return readFileSync(stampPath, 'utf8').trim() === options.distKey.trim()
  } catch {
    return false
  }
}

async function buildFrontend(options: {
  readonly reuseFrontendDist: boolean
  readonly distKey: string
}): Promise<void> {
  if (canReuseFrontendDist(options)) {
    process.stdout.write(
      `\n[build-binary] reusing cached packages/frontend/dist (${options.distKey})\n`,
    )
    return
  }
  await run(['bun', 'run', '--filter', '@agent-workflow/frontend', 'build'], repoRoot)
  if (!existsSync(join(frontendDist, 'index.html'))) {
    throw new Error(`frontend build did not produce ${frontendDist}/index.html`)
  }
  if (options.distKey.trim() !== '') {
    writeFileSync(frontendDistStampPath, `${options.distKey.trim()}\n`, 'utf8')
  }
}

/**
 * RFC-705 T1a: Gzip-compress epoch-2 schema-history JSON files into a same-drive temporary
 * build directory so standalone/CLI/E2E executables drop ~177 MiB of raw JSON payload while
 * `artifacts.ts` transparently gunzips and verifies identical SHA-256 digests at runtime.
 */
export function prepareCompressedSchemaHistory(
  targetDir: string,
  sourceDir: string = schemaHistoryDir,
): {
  readonly dir: string
  readonly rawBytes: number
  readonly compressedBytes: number
  readonly fileCount: number
} {
  mkdirSync(targetDir, { recursive: true })
  const files = walkFiles(sourceDir)
  let rawBytes = 0
  let compressedBytes = 0
  for (const abs of files) {
    const rel = relative(sourceDir, abs)
    const raw = readFileSync(abs)
    const gz = gzipSync(raw, { level: 9 })
    // Normalize gzip OS header byte (offset 9) to Unix (0x03) for cross-OS determinism.
    if (gz.length >= 10) gz[9] = 0x03
    const dest = join(targetDir, `${rel}.gz`)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, gz)
    rawBytes += raw.byteLength
    compressedBytes += gz.byteLength
  }
  return { dir: targetDir, rawBytes, compressedBytes, fileCount: files.length }
}

export function renderGenerated(
  managedProcessLauncherSource: string,
  gitCredentialHelperSource: string,
  options?: { readonly includeFrontend?: boolean; readonly compressedSchemaHistoryDir?: string },
): {
  readonly contents: string
  readonly counts: {
    readonly frontendCount: number
    readonly migrationCount: number
    readonly postgresqlMigrationCount: number
    readonly schemaHistoryCount: number
    readonly pluginCount: number
    readonly grammarCount: number
  }
} {
  const includeFrontend = options?.includeFrontend ?? true
  const frontFiles = includeFrontend ? walkFiles(frontendDist) : []
  const migFiles = walkFiles(migrationsDir)
  const postgresqlMigFiles = walkFiles(postgresqlMigrationsDir)
  const historyFiles = walkFiles(schemaHistoryDir)
  // RFC-029: only `.mjs` plugin assets get embedded (the .ts source is
  // dev-time only; the runner copies the .mjs into the per-run dir).
  const pluginFiles = walkFiles(pluginsDir).filter((p) => p.endsWith('.mjs'))

  const lines: string[] = [
    '// AUTO-GENERATED by scripts/build-binary.ts — do not edit.',
    '// This module exists only in Bun.build({ files }); the on-disk dev stub',
    '// remains untouched while the compiled binary embeds these assets.',
    '',
  ]

  const frontEntries: Array<[string, string]> = []
  for (const abs of frontFiles) {
    const rel = relative(frontendDist, abs).split(/[\\/]/).join(posix.sep)
    const id = safeIdent('fe', rel)
    lines.push(`import ${id} from '${relImport(abs)}' with { type: 'file' }`)
    frontEntries.push([rel, id])
  }
  lines.push('')

  const postgresqlMigEntries: Array<[string, string]> = []
  for (const abs of postgresqlMigFiles) {
    const rel = relative(postgresqlMigrationsDir, abs).split(/[\\/]/).join(posix.sep)
    const id = safeIdent('pgmig', rel)
    lines.push(`import ${id} from '${relImport(abs)}' with { type: 'file' }`)
    postgresqlMigEntries.push([rel, id])
  }
  lines.push('')

  const migEntries: Array<[string, string]> = []
  for (const abs of migFiles) {
    const rel = relative(migrationsDir, abs).split(/[\\/]/).join(posix.sep)
    const id = safeIdent('mig', rel)
    lines.push(`import ${id} from '${relImport(abs)}' with { type: 'file' }`)
    migEntries.push([rel, id])
  }
  lines.push('')

  const historyEntries: Array<[string, string]> = []
  const compressedHistoryDir = options?.compressedSchemaHistoryDir
  for (const abs of historyFiles) {
    const rel = relative(schemaHistoryDir, abs).split(/[\\/]/).join(posix.sep)
    const id = safeIdent('history', rel)
    const embedAbs = compressedHistoryDir ? join(compressedHistoryDir, `${rel}.gz`) : abs
    lines.push(`import ${id} from '${relImport(embedAbs)}' with { type: 'file' }`)
    historyEntries.push([rel, id])
  }
  lines.push('')

  const pluginEntries: Array<[string, string]> = []
  for (const abs of pluginFiles) {
    // Plugin entries are keyed by basename (no nested subdirs allowed here).
    const rel = relative(pluginsDir, abs).split(/[\\/]/).join(posix.sep)
    const id = safeIdent('plug', rel)
    lines.push(`import ${id} from '${relImport(abs)}' with { type: 'file' }`)
    pluginEntries.push([rel, id])
  }
  lines.push('')
  lines.push('export const IS_EMBEDDED = true')
  lines.push('')
  lines.push(
    `export const MANAGED_PROCESS_LAUNCHER_SOURCE = ${JSON.stringify(managedProcessLauncherSource)}`,
  )
  lines.push('')
  lines.push(
    `export const GIT_CREDENTIAL_HELPER_SOURCE = ${JSON.stringify(gitCredentialHelperSource)}`,
  )
  lines.push('')

  lines.push('export const FRONTEND_FILES: Record<string, string> = {')
  for (const [rel, id] of frontEntries) lines.push(`  ${JSON.stringify(rel)}: ${id},`)
  lines.push('}')
  lines.push('')

  lines.push('export const MIGRATION_FILES: Record<string, string> = {')
  for (const [rel, id] of migEntries) lines.push(`  ${JSON.stringify(rel)}: ${id},`)
  lines.push('}')
  lines.push('')
  lines.push(
    `export const SQLITE_MIGRATION_BUNDLE_DIGEST = ${JSON.stringify(fileBundleDigest(migrationsDir, migFiles))}`,
  )
  lines.push('')

  lines.push('export const POSTGRESQL_MIGRATION_FILES: Record<string, string> = {')
  for (const [rel, id] of postgresqlMigEntries) lines.push(`  ${JSON.stringify(rel)}: ${id},`)
  lines.push('}')
  lines.push('')
  lines.push(
    `export const POSTGRESQL_MIGRATION_BUNDLE_DIGEST = ${JSON.stringify(fileBundleDigest(postgresqlMigrationsDir, postgresqlMigFiles))}`,
  )
  lines.push('')

  lines.push('export const SCHEMA_HISTORY_FILES: Record<string, string> = {')
  for (const [rel, id] of historyEntries) lines.push(`  ${JSON.stringify(rel)}: ${id},`)
  lines.push('}')
  lines.push('')

  lines.push('export const PLUGIN_FILES: Record<string, string> = {')
  for (const [rel, id] of pluginEntries) lines.push(`  ${JSON.stringify(rel)}: ${id},`)
  lines.push('}')
  lines.push('')

  // RFC-083: embed the tree-sitter runtime + per-language grammar wasms so the
  // structural-diff engine works inside the compiled binary (no node_modules at
  // runtime). Keyed by basename — grammars.ts looks them up via GRAMMAR_FILES.
  const grammarEntries: Array<[string, string]> = []
  for (const abs of grammarWasmPaths()) {
    const base = basename(abs)
    const id = safeIdent('gram', base)
    lines.push(`import ${id} from '${relImport(abs)}' with { type: 'file' }`)
    grammarEntries.push([base, id])
  }
  lines.push('')
  lines.push('export const GRAMMAR_FILES: Record<string, string> = {')
  for (const [rel, id] of grammarEntries) lines.push(`  ${JSON.stringify(rel)}: ${id},`)
  lines.push('}')
  lines.push('')

  return {
    contents: lines.join('\n'),
    counts: {
      frontendCount: frontEntries.length,
      migrationCount: migEntries.length,
      postgresqlMigrationCount: postgresqlMigEntries.length,
      schemaHistoryCount: historyEntries.length,
      pluginCount: pluginEntries.length,
      grammarCount: grammarEntries.length,
    },
  }
}

async function buildManagedProcessLauncherSource(): Promise<string> {
  process.stdout.write(`\n$ bun build ${managedProcessLauncherEntry} --target=bun --minify\n`)
  const result = await Bun.build({
    entrypoints: [managedProcessLauncherEntry],
    target: 'bun',
    minify: true,
    define: {
      // The extracted helper is ordinary bundled JavaScript executed by the
      // containing standalone binary in Bun-CLI mode. It must never try to
      // extract or recursively invoke another launcher.
      AW_COMPILED_BUILD: 'false',
    },
  })
  if (!result.success) {
    for (const log of result.logs) process.stderr.write(`${String(log)}\n`)
    throw new Error('bun build failed for managed-process launcher source')
  }
  const output = result.outputs[0]
  if (output === undefined) throw new Error('managed-process launcher build produced no output')
  return output.text()
}

async function buildGitCredentialHelperSource(): Promise<string> {
  process.stdout.write(`\n$ bun build ${gitCredentialHelperEntry} --target=bun --minify\n`)
  const result = await Bun.build({
    entrypoints: [gitCredentialHelperEntry],
    target: 'bun',
    minify: true,
  })
  if (!result.success) {
    for (const log of result.logs) process.stderr.write(`${String(log)}\n`)
    throw new Error('bun build failed for Git credential helper source')
  }
  const output = result.outputs[0]
  if (output === undefined) throw new Error('Git credential helper build produced no output')
  return output.text()
}

async function buildDaemonBinary(input: {
  readonly outfile: string
  readonly buildVersion: string
  readonly generatedContents: string
  readonly e2e: boolean
}): Promise<void> {
  process.stdout.write(
    `\n$ bun build ${mainEntry} ${WORKER_ENTRIES.join(' ')} --compile --target=bun --minify --virtual-embed=${generatedPath}\n`,
  )
  const result = await Bun.build({
    entrypoints: [mainEntry, ...WORKER_ENTRIES],
    target: 'bun',
    minify: true,
    define: {
      AW_BUILD_VERSION: JSON.stringify(input.buildVersion),
      AW_E2E_BUILD: JSON.stringify(input.e2e),
      // Worker modules are separate executable entries. Once their caller is
      // bundled into main.ts, import.meta.url points at that main entry rather
      // than at the caller's original source file, so runtime resolution must
      // use a path relative to main.ts (see the Worker entry constants).
      AW_COMPILED_BUILD: 'true',
    },
    compile: { outfile: input.outfile },
    files: { [generatedPath]: input.generatedContents },
    // RFC-707. Only the E2E executable substitutes the two composition imports.
    // The fixture delegates to the original factories with instrumented input ports.
    plugins: input.e2e
      ? [
          {
            name: 'room-commit-before-wake',
            setup(build) {
              build.onResolve(
                {
                  filter:
                    /^\.\.\/application\/(drive\/roomContinuation|humanGateContinuationWorker)$/,
                },
                () => ({ path: join(repoRoot, 'e2e', 'fixtures', 'recoveryBarrier.ts') }),
              )
            },
          },
        ]
      : [],
  })
  if (!result.success) {
    for (const log of result.logs) process.stderr.write(`${String(log)}\n`)
    throw new Error(`bun build failed for ${input.outfile}`)
  }
}

/** Absolute paths of the wasm assets the structural-diff engine needs: the
 *  web-tree-sitter runtime + the 8 RFC-083 grammars (+ tsx dialect). */
function grammarWasmPaths(): string[] {
  // Resolve from the backend package — tree-sitter-wasms / web-tree-sitter live
  // in packages/backend/node_modules, not the repo root.
  const backendRequire = createRequire(join(backendSrc, 'main.ts'))
  const wasmsOut = join(dirname(backendRequire.resolve('tree-sitter-wasms/package.json')), 'out')
  const runtime = join(
    dirname(backendRequire.resolve('web-tree-sitter/package.json')),
    'tree-sitter.wasm',
  )
  const grammars = [
    'python',
    'go',
    'typescript',
    'tsx',
    'javascript',
    'java',
    'rust',
    'cpp',
    'scala',
  ].map((n) => join(wasmsOut, `tree-sitter-${n}.wasm`))
  return [runtime, ...grammars].filter((p) => existsSync(p))
}

interface DaemonWorkerManifest {
  readonly outfile: string
  readonly buildVersion: string
  readonly generatedContentsPath: string
  readonly e2e: boolean
}

async function runDaemonWorker(manifestPath: string): Promise<void> {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as DaemonWorkerManifest
  const generatedContents = readFileSync(manifest.generatedContentsPath, 'utf8')
  await buildDaemonBinary({
    outfile: manifest.outfile,
    buildVersion: manifest.buildVersion,
    generatedContents,
    e2e: manifest.e2e,
  })
}

async function main(): Promise<void> {
  const parsedArgs = parseBuildBinaryArgs(Bun.argv.slice(2))
  if (parsedArgs.daemonWorkerManifestPath !== undefined) {
    // Stay in the caller-assigned isolated temp cwd so Bun's `.bun-build` scratch file
    // never collides with the parent process compiling the sibling daemon binary.
    await runDaemonWorker(parsedArgs.daemonWorkerManifestPath)
    return
  }
  process.chdir(repoRoot)
  await mkdir(outDir, { recursive: true })
  const { buildProduction, buildE2e, reuseFrontendDist, reuseCachedMocks, mocksOnly, cliOnly } =
    parsedArgs
  const distKey = process.env.AW_FRONTEND_DIST_KEY?.trim() ?? ''
  const stubOutfile = join(outDir, `stub-opencode-${platformSuffix()}${executableExtension()}`)
  const systemMockToolOutfile = join(
    outDir,
    `system-mock-tool-${platformSuffix()}${executableExtension()}`,
  )
  const mockDigest =
    mocksOnly || buildE2e
      ? process.env.AW_MOCK_BIN_KEY?.trim() || computeMockBinaryInputDigest(repoRoot)
      : ''

  if (mocksOnly) {
    const compileWorkRoot = mkdtempSync(join(tmpdir(), 'aw-build-mocks-'))
    const stubCwd = join(compileWorkRoot, 'stub')
    const toolCwd = join(compileWorkRoot, 'tool')
    try {
      await Promise.all([mkdir(stubCwd, { recursive: true }), mkdir(toolCwd, { recursive: true })])
      await Promise.all([
        run(
          [
            'bun',
            'build',
            stubEntry,
            '--compile',
            '--target=bun',
            '--minify',
            `--outfile=${stubOutfile}`,
          ],
          stubCwd,
        ),
        run(
          [
            'bun',
            'build',
            systemMockToolEntry,
            '--compile',
            '--target=bun',
            '--minify',
            `--outfile=${systemMockToolOutfile}`,
          ],
          toolCwd,
        ),
      ])
      writeFileSync(mockInputDigestStampPath, `${mockDigest}\n`, 'utf8')
      const stubSize = statSync(stubOutfile).size
      const toolSize = statSync(systemMockToolOutfile).size
      process.stdout.write(
        `\nbuilt e2e stub: ${stubOutfile} (${(stubSize / 1024 / 1024).toFixed(1)} MiB)\n`,
      )
      process.stdout.write(
        `\nbuilt system mock tool: ${systemMockToolOutfile} (${(toolSize / 1024 / 1024).toFixed(1)} MiB)\n`,
      )
      await Promise.all([
        run([stubOutfile, '--version'], repoRoot, { AW_STUB_MODE: 'basic' }).then(() => {
          process.stdout.write(`\nsmoke ok: ${stubOutfile} --version\n`)
        }),
        run([systemMockToolOutfile, '--version'], repoRoot).then(() => {
          process.stdout.write(`\nsmoke ok: ${systemMockToolOutfile} --version\n`)
        }),
      ])
    } finally {
      await rm(compileWorkRoot, { recursive: true, force: true })
    }
    return
  }

  // RFC-705 T1a: Stage gzip-compressed epoch-2 schema history inside `dist/` (same drive as
  // `packages/backend/src/embed.generated.ts` on Windows) and clean it up in one outer `finally`
  // covering both `--cli-only` and production/e2e (including `--daemon-worker`) builds.
  const compressedSchemaHistoryDir = join(outDir, `.schema-history-gz-${process.pid}-${Date.now()}`)
  try {
    const preparedHistory = prepareCompressedSchemaHistory(compressedSchemaHistoryDir)
    process.stdout.write(
      `\ncompressed ${preparedHistory.fileCount} epoch-2 history files: ${(preparedHistory.rawBytes / 1024 / 1024).toFixed(1)} MiB -> ${(preparedHistory.compressedBytes / 1024 / 1024).toFixed(1)} MiB\n`,
    )

    if (cliOnly) {
      const [managedProcessLauncherSource, gitCredentialHelperSource] = await Promise.all([
        buildManagedProcessLauncherSource(),
        buildGitCredentialHelperSource(),
      ])
      const generated = renderGenerated(managedProcessLauncherSource, gitCredentialHelperSource, {
        includeFrontend: false,
        compressedSchemaHistoryDir,
      })
      const counts = generated.counts
      process.stdout.write(
        `\nprepared virtual ${generatedPath} (cli-only): ${counts.frontendCount} frontend files + ${counts.migrationCount} SQLite migration files + ${counts.postgresqlMigrationCount} PostgreSQL migration files + ${counts.schemaHistoryCount} epoch-2 history files + ${counts.pluginCount} opencode-plugin files + ${counts.grammarCount} grammar wasms\n`,
      )
      const cliOutfile = join(
        outDir,
        `agent-workflow-cli-${platformSuffix()}${executableExtension()}`,
      )
      let buildVersion = '0.0.0-unknown'
      try {
        const proc = Bun.spawnSync(['git', 'describe', '--tags', '--always'], { cwd: repoRoot })
        const out = proc.stdout.toString().trim()
        if (proc.exitCode === 0 && out.length > 0) buildVersion = out
      } catch {
        /* no git — keep the fallback */
      }
      await buildDaemonBinary({
        outfile: cliOutfile,
        buildVersion,
        generatedContents: generated.contents,
        e2e: false,
      })
      const size = statSync(cliOutfile).size
      process.stdout.write(
        `\nbuilt cli-only: ${cliOutfile} (${(size / 1024 / 1024).toFixed(1)} MiB)\n`,
      )
      await run([cliOutfile, 'version'], repoRoot)
      process.stdout.write(`\nsmoke ok: ${cliOutfile} version\n`)
      return
    }

    // 1-2. Overlap frontend build with both independent helper source bundles, then render the
    //      production embed table in memory. The source-tree stub remains byte-for-byte untouched.
    const [, managedProcessLauncherSource, gitCredentialHelperSource] = await Promise.all([
      buildFrontend({ reuseFrontendDist, distKey }),
      buildManagedProcessLauncherSource(),
      buildGitCredentialHelperSource(),
    ])
    const generated = renderGenerated(managedProcessLauncherSource, gitCredentialHelperSource, {
      compressedSchemaHistoryDir,
    })
    const counts = generated.counts
    process.stdout.write(
      `\nprepared virtual ${generatedPath}: ${counts.frontendCount} frontend files + ${counts.migrationCount} SQLite migration files + ${counts.postgresqlMigrationCount} PostgreSQL migration files + ${counts.schemaHistoryCount} epoch-2 history files + ${counts.pluginCount} opencode-plugin files + ${counts.grammarCount} grammar wasms\n`,
    )

    // 3. bun build --compile.
    const outfile = join(outDir, `agent-workflow-${platformSuffix()}${executableExtension()}`)
    const e2eOutfile = join(
      outDir,
      `agent-workflow-e2e-${platformSuffix()}${executableExtension()}`,
    )
    // RFC-213 impl-gate P1-3: stamp a real binary identity into the executable so
    // the pre-migration restore gate can tell two releases apart (platform/execution/version.ts).
    // git describe gives the tag on releases and tag-N-gSHA on intermediate builds;
    // outside a git checkout fall back to a non-release marker.
    let buildVersion = '0.0.0-unknown'
    try {
      const proc = Bun.spawnSync(['git', 'describe', '--tags', '--always'], { cwd: repoRoot })
      const out = proc.stdout.toString().trim()
      if (proc.exitCode === 0 && out.length > 0) buildVersion = out
    } catch {
      /* no git — keep the fallback */
    }
    if (buildE2e) {
      const reusingMocks = canReuseCachedMocks({
        reuseCachedMocks,
        mockDigest,
        stubOutfile,
        systemMockToolOutfile,
      })
      if (reusingMocks) {
        process.stdout.write(`\n[build-binary] reusing cached mock binaries (${mockDigest})\n`)
      }
      // RFC-629: never overlap two in-process `Bun.build({ compile })` calls (shared cwd
      // `.bun-build` collisions & double peak memory). Pair each in-process daemon compile
      // with one out-of-process helper compile in its own isolated temp cwd.
      const compileWorkRoot = mkdtempSync(join(tmpdir(), 'aw-build-compile-'))
      const stubCwd = join(compileWorkRoot, 'stub')
      const toolCwd = join(compileWorkRoot, 'tool')
      try {
        if (!reusingMocks) {
          await Promise.all([
            mkdir(stubCwd, { recursive: true }),
            mkdir(toolCwd, { recursive: true }),
          ])
        }
        if (buildProduction) {
          // RFC-704 T1e: Compile `agent-workflow` in-process (cwd=repoRoot) concurrently with
          // `agent-workflow-e2e` in a dedicated `--daemon-worker` child process whose cwd is an
          // isolated temp directory so Bun's `.bun-build` scratch artifacts never collide.
          const e2eDaemonCwd = join(compileWorkRoot, 'e2e-daemon')
          const generatedContentsPath = join(compileWorkRoot, 'embed.generated.ts')
          const manifestPath = join(compileWorkRoot, 'e2e-daemon-manifest.json')
          await mkdir(e2eDaemonCwd, { recursive: true })
          writeFileSync(generatedContentsPath, generated.contents, 'utf8')
          writeFileSync(
            manifestPath,
            JSON.stringify({
              outfile: e2eOutfile,
              buildVersion,
              generatedContentsPath,
              e2e: true,
            } satisfies DaemonWorkerManifest),
            'utf8',
          )
          const scriptPath = join(repoRoot, 'scripts', 'build-binary.ts')
          await Promise.all([
            buildDaemonBinary({
              outfile,
              buildVersion,
              generatedContents: generated.contents,
              e2e: false,
            }),
            run(
              [process.execPath, 'run', scriptPath, '--daemon-worker', manifestPath],
              e2eDaemonCwd,
            ),
            ...(reusingMocks
              ? []
              : [
                  run(
                    [
                      'bun',
                      'build',
                      stubEntry,
                      '--compile',
                      '--target=bun',
                      '--minify',
                      `--outfile=${stubOutfile}`,
                    ],
                    stubCwd,
                  ),
                  run(
                    [
                      'bun',
                      'build',
                      systemMockToolEntry,
                      '--compile',
                      '--target=bun',
                      '--minify',
                      `--outfile=${systemMockToolOutfile}`,
                    ],
                    toolCwd,
                  ),
                ]),
          ])
          const size = statSync(outfile).size
          process.stdout.write(`\nbuilt: ${outfile} (${(size / 1024 / 1024).toFixed(1)} MiB)\n`)
          if (!reusingMocks) {
            const stubSize = statSync(stubOutfile).size
            process.stdout.write(
              `\nbuilt e2e stub: ${stubOutfile} (${(stubSize / 1024 / 1024).toFixed(1)} MiB)\n`,
            )
          }
        } else {
          await Promise.all([
            buildDaemonBinary({
              outfile: e2eOutfile,
              buildVersion,
              generatedContents: generated.contents,
              e2e: true,
            }),
            ...(reusingMocks
              ? []
              : [
                  run(
                    [
                      'bun',
                      'build',
                      stubEntry,
                      '--compile',
                      '--target=bun',
                      '--minify',
                      `--outfile=${stubOutfile}`,
                    ],
                    stubCwd,
                  ),
                  run(
                    [
                      'bun',
                      'build',
                      systemMockToolEntry,
                      '--compile',
                      '--target=bun',
                      '--minify',
                      `--outfile=${systemMockToolOutfile}`,
                    ],
                    toolCwd,
                  ),
                ]),
          ])
          if (!reusingMocks) {
            const stubSize = statSync(stubOutfile).size
            process.stdout.write(
              `\nbuilt e2e stub: ${stubOutfile} (${(stubSize / 1024 / 1024).toFixed(1)} MiB)\n`,
            )
          }
        }
        if (!reusingMocks && mockDigest) {
          writeFileSync(mockInputDigestStampPath, `${mockDigest}\n`, 'utf8')
        }
        const e2eSize = statSync(e2eOutfile).size
        process.stdout.write(
          `\nbuilt test-only: ${e2eOutfile} (${(e2eSize / 1024 / 1024).toFixed(1)} MiB)\n`,
        )
        if (!reusingMocks) {
          const toolSize = statSync(systemMockToolOutfile).size
          process.stdout.write(
            `\nbuilt system mock tool: ${systemMockToolOutfile} (${(toolSize / 1024 / 1024).toFixed(1)} MiB)\n`,
          )
        }
      } finally {
        await rm(compileWorkRoot, { recursive: true, force: true })
      }
    } else {
      await buildDaemonBinary({
        outfile,
        buildVersion,
        generatedContents: generated.contents,
        e2e: false,
      })
      const size = statSync(outfile).size
      process.stdout.write(`\nbuilt: ${outfile} (${(size / 1024 / 1024).toFixed(1)} MiB)\n`)
    }

    // Spot-check the binaries concurrently: `--version` / `version` should print and exit 0.
    const smokeChecks: Promise<void>[] = []
    if (buildProduction) {
      smokeChecks.push(
        run([outfile, 'version'], repoRoot).then(() => {
          process.stdout.write(`\nsmoke ok: ${outfile} version\n`)
        }),
      )
    }
    if (buildE2e) {
      smokeChecks.push(
        run([e2eOutfile, 'version'], repoRoot).then(() => {
          process.stdout.write(`\nsmoke ok: ${e2eOutfile} version\n`)
        }),
        // The stub answers `--version` in every mode, so this also proves the
        // dispatcher survived compilation with its mode table intact.
        run([stubOutfile, '--version'], repoRoot, { AW_STUB_MODE: 'basic' }).then(() => {
          process.stdout.write(`\nsmoke ok: ${stubOutfile} --version\n`)
        }),
        run([systemMockToolOutfile, '--version'], repoRoot).then(() => {
          process.stdout.write(`\nsmoke ok: ${systemMockToolOutfile} --version\n`)
        }),
      )
    }
    await Promise.all(smokeChecks)
  } finally {
    await rm(compressedSchemaHistoryDir, { recursive: true, force: true })
  }
}

if (import.meta.main)
  main().catch(async (err: unknown) => {
    process.stderr.write(
      '\nbuild failed: ' + (err instanceof Error ? err.message : String(err)) + '\n',
    )
    // Clean up partial outDir if it's empty.
    const entries = existsSync(outDir) ? readdirSync(outDir) : []
    if (entries.length === 0) {
      try {
        await rm(outDir, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
    process.exit(1)
  })
