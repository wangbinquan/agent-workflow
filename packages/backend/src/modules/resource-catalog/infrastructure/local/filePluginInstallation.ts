// RFC-031 — installer for opencode plugin records.
//
// Every npm/git installer call materialises into a fresh immutable generation
// under `~/.agent-workflow/plugins/{id}/generations/{opId}/`. The DB continues
// pointing at the prior complete generation until the caller atomically
// publishes the new cachedPath. file: specs remain external paths and are not
// advertised as atomically checkable/upgradable.
// The acceptance contract (proposal §5 / design §3.2):
//   1. Eager install on save — POST/PUT triggers this; failure → 422, no DB row.
//   2. Spawn time is zero-network — opencode receives a `file://` path, never
//      the raw npm/git spec.
//   3. The stable-id ResourceOperationCoordinator serialises publication; the
//      installer itself never shares mutable directories or in-flight results.
//   4. stderr / error messages are routed through `redactSensitiveString`
//      before they reach API responses, log output, or DB rows.
//   5. `npm` binary discovery is probed once per process; absence downgrades
//      the service to file: spec only.
//
// SourceKind inference mirrors opencode `plugin/shared.ts:isPathPluginSpec`:
//   `file:` / leading `/` / `./` / `../` / windows-drive → file
//   `git+` / `github:` / `gitlab:` / `bitbucket:`         → git
//   everything else                                       → npm

import { existsSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import path, { dirname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PluginSourceKind } from '@agent-workflow/shared'
import { ulid } from 'ulid'
import { ValidationError } from '@/platform/errors/domainErrors'
import { redactSensitiveString } from '@/platform/contracts/redact'
import { createLogger } from '@/platform/logging/logger'
import { Paths } from '@/platform/configuration/installationPaths'
import { isLexicallyInsideForHost } from '@/platform/execution/local/platformExec'
import { runManagedProcess } from '@/platform/execution/local/managedProcess'

const log = createLogger('plugin-installer')

const DEFAULT_INSTALL_TIMEOUT_MS = 60_000
/** Hard cap on stderr captured into errors / log output. */
const STDERR_CAPTURE_BYTES = 2_048

export interface InstallResult {
  /** Absolute filesystem path of the resolved plugin entry directory. */
  cachedPath: string
  /** npm: package.json.version; git: short sha (if discoverable); file: mtime hash. Null if unreadable. */
  resolvedVersion: string | null
  sourceKind: PluginSourceKind
  /** null for external file: sources. */
  generationDir: string | null
  /** Stable immutable source identity; null only for external file: sources. */
  sourceIdentity: string | null
  manifest: PluginGenerationManifest | null
}

export const PLUGIN_GENERATION_MANIFEST = '.agent-workflow-plugin-generation.json'

export interface PluginGenerationManifest {
  version: 1
  pluginId: string
  opId: string
  sourceKind: 'npm' | 'git'
  requestedSpec: string
  entryRelativePath: string
  resolvedVersion: string | null
  sourceIdentity: string
  resolved: string
  integrity: string | null
  commit: string | null
  completed: true
  createdAt: number
}

// 2026-08-10 本机验收：这四个类原本是**裸 `Error`**，只有 `routes/plugins.ts`
// 有一层私有翻译把它们变成 422。于是同一个「插件装不上」在不同入口的表现天差地别：
// `/api/plugins` 给 422 `plugin-file-not-found`（照着改就行），而**意图会话提交**
// 与**配置包导入**这两条同样会装插件的路径直接 500 `internal-error`，调用方拿不到
// 任何可操作信息。翻译层放在路由里，就注定漏掉后来的入口。
//
// 改成 `ValidationError` 子类 ⇒ 抛出点即带 code/status/details，**所有**入口
// 自动一致；`resource-catalog/inbound/http/pluginRoutes.ts` 的响应逐字节不变（同 code、同 details、同 422）。
export class PluginInstallFailedError extends ValidationError {
  readonly exitCode: number
  readonly stderr: string
  constructor(stderr: string, exitCode: number) {
    super('plugin-install-failed', `plugin install failed (exit ${exitCode})`, {
      stderr,
      exitCode,
    })
    this.stderr = stderr
    this.exitCode = exitCode
  }
}

export class PluginInstallTimeoutError extends ValidationError {
  readonly timeoutMs: number
  constructor(timeoutMs: number) {
    super('plugin-install-timeout', `plugin install exceeded ${timeoutMs}ms`, { timeoutMs })
    this.timeoutMs = timeoutMs
  }
}

export class NpmUnavailableError extends ValidationError {
  constructor() {
    super(
      'npm-unavailable',
      'npm binary not found in PATH; non-file: plugin specs cannot be installed',
      {},
    )
  }
}

export class PluginFileNotFoundError extends ValidationError {
  readonly spec: string
  constructor(spec: string) {
    super('plugin-file-not-found', `plugin file path not found: ${spec}`, { spec })
    this.spec = spec
  }
}

/** Classify a user-supplied spec without touching the filesystem. */
export function inferSourceKind(spec: string): PluginSourceKind {
  if (
    spec.startsWith('file:') ||
    spec.startsWith('/') ||
    spec.startsWith('./') ||
    spec.startsWith('../') ||
    /^[A-Za-z]:[\\/]/.test(spec)
  ) {
    return 'file'
  }
  if (
    spec.startsWith('git+') ||
    spec.startsWith('github:') ||
    spec.startsWith('gitlab:') ||
    spec.startsWith('bitbucket:')
  ) {
    return 'git'
  }
  return 'npm'
}

// ─────────────────────────────────────────────────────────────────────────────
// npm binary probe
// ─────────────────────────────────────────────────────────────────────────────

let npmProbeCache: { available: boolean; checkedAt: number } | null = null
const NPM_PROBE_TTL_MS = 5 * 60_000

/** Returns true iff `npm --version` exits cleanly. Cached for 5 min. */
export async function probeNpmBinary(): Promise<boolean> {
  const now = Date.now()
  if (npmProbeCache && now - npmProbeCache.checkedAt < NPM_PROBE_TTL_MS) {
    return npmProbeCache.available
  }
  let available = false
  try {
    // RFC-254 T32: unwrap the Windows shim BEFORE probing, otherwise the probe
    // reports npm as unavailable on every Windows host — it is present, it just
    // cannot be spawned as a batch file.
    const cmd = resolveNpmCommandForHost('npm')
    if (cmd === null) {
      available = false
    } else {
      const { exitCode } = await runCommand(cmd[0]!, [...cmd.slice(1), '--version'], {
        timeoutMs: 5_000,
      })
      available = exitCode === 0
    }
  } catch {
    available = false
  }
  npmProbeCache = { available, checkedAt: now }
  return available
}

/** Test helper: clear the npm probe cache so the next call re-checks. */
export function resetNpmProbeCacheForTests(): void {
  npmProbeCache = null
}

/**
 * Prepare an immutable install generation. Publication is a separate DB step.
 *
 * @param pluginId  ULID of the plugin row (caller mints before calling).
 * @param spec      Raw user-supplied spec.
 * @param opts      Optional overrides; tests pass `npmBin`/`pluginsDir`.
 */
/**
 * RFC-271 T11 —— 一次安装会创建的 generation 目录，**调用前**就能算出来。
 *
 * 补偿 oracle 要 record-before-act：把精确路径先写进 journal，再动手安装。只把
 * 目录挂在抛出的错误上不够——进程可能在 mkdir 之后、抛错之前被 SIGKILL，那时
 * 启动收敛不知道该删哪个目录，而粗粒度 GC 又会被任一非终态 node run 完全挡住
 * ⇒ 目录永久残留，且 journal 无法证明补偿完成。
 *
 * `file:` 源不产生 generation 目录（它直接指向外部路径），返回 null。
 */
export function plannedGenerationDir(
  pluginId: string,
  spec: string,
  generationId: string,
  pluginsDir?: string,
): string | null {
  if (inferSourceKind(spec) === 'file') return null
  return join(pluginsDir ?? Paths.pluginsDir, pluginId, 'generations', generationId)
}

/** A selected task-image receiver may retain writer receipts around the exact
 * same native npm invocation. Catalog policy and package interpretation stay here. */
export type PluginInstallCommand = (input: {
  readonly argv: readonly string[]
  readonly timeoutMs: number
}) => Promise<{ stdout: string; stderr: string; exitCode: number }>

export async function installPlugin(
  pluginId: string,
  spec: string,
  opts: {
    pluginsDir?: string
    npmBin?: string
    timeoutMs?: number
    command?: PluginInstallCommand
    /** RFC-271 T11：由调用方**预铸**，好让精确路径先落 journal 再安装。
     *  缺席时内部铸一个——单条路径（路由 / intent）的既有行为逐字不变。 */
    generationId?: string
  } = {},
): Promise<InstallResult> {
  const sourceKind = inferSourceKind(spec)
  if (sourceKind === 'file') return installFilePlugin(spec)
  return installPluginGeneration(pluginId, opts.generationId ?? ulid(), spec, sourceKind, opts)
}

async function installPluginGeneration(
  pluginId: string,
  opId: string,
  spec: string,
  sourceKind: 'npm' | 'git',
  opts: {
    pluginsDir?: string
    npmBin?: string
    timeoutMs?: number
    command?: PluginInstallCommand
  },
): Promise<InstallResult> {
  // npm + git both go through `npm install` — npm-package-arg handles git URLs
  // and github shorthand natively (see opencode plugin/shared.ts:resolvePluginTarget).
  const npmBin = opts.npmBin ?? 'npm'
  if (npmBin === 'npm') {
    const ok = await probeNpmBinary()
    if (!ok) throw new NpmUnavailableError()
  }
  const root = opts.pluginsDir ?? Paths.pluginsDir
  const generationsDir = join(root, pluginId, 'generations')
  await mkdir(generationsDir, { recursive: true, mode: 0o700 })
  const pluginDir = join(generationsDir, opId)
  await mkdir(pluginDir, { recursive: false, mode: 0o700 })
  // Seed a minimal host package so `npm install` writes node_modules/ here
  // rather than walking up to the user's repo.
  const hostPkg = join(pluginDir, 'package.json')
  await Bun.write(
    hostPkg,
    JSON.stringify(
      {
        name: `aw-plugin-host-${pluginId}`,
        version: '0.0.0',
        private: true,
        dependencies: {},
      },
      null,
      2,
    ),
  )

  const timeoutMs = opts.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS
  // NOTE: do NOT pass `--no-save`. We rely on npm's default save behaviour
  // (npm 5+) to record the requested package under the host package.json's
  // `dependencies`, which `readInstalledPackage` then uses to identify
  // *which* node_modules entry the user actually asked for. Without that
  // signal we'd have to guess by walking `node_modules/`, which silently
  // picks the wrong package whenever npm flattens transitive deps alongside
  // the requested one (e.g. for `github:…/opencode-toolkit#v0.2.6` we
  // previously surfaced `zod`'s version because readdir returned it first).
  // RFC-254 T32: same unwrapping as the probe. `spec` is user-supplied, so the
  // call must stay shell-free — see `resolveNpmCommand`.
  const npmCmd = resolveNpmCommandForHost(npmBin)
  if (npmCmd === null) throw new NpmUnavailableError()
  const { stdout, stderr, exitCode } = await runCommand(
    npmCmd[0]!,
    [
      ...npmCmd.slice(1),
      'install',
      '--prefix',
      pluginDir,
      '--no-audit',
      '--no-fund',
      '--silent',
      spec,
    ],
    { timeoutMs, command: opts.command },
  )
  if (exitCode !== 0) {
    const tail = redactSensitiveString(stderr || stdout).slice(0, STDERR_CAPTURE_BYTES)
    log.warn('plugin install failed', { pluginId, exitCode, sourceKind })
    throw new PluginInstallFailedError(tail, exitCode)
  }

  // Read node_modules/ to identify the installed package name + version.
  const installed = await readInstalledPackage(pluginDir)
  if (sourceKind === 'npm' && installed.version === null) {
    throw new PluginInstallFailedError('installed npm package has no readable version', 0)
  }
  const identity = await readInstalledIdentity(pluginDir, installed.packageName, sourceKind)
  await stat(installed.entryDir)
  const resolvedVersion = sourceKind === 'git' ? identity.commit!.slice(0, 12) : installed.version
  const manifest: PluginGenerationManifest = {
    version: 1,
    pluginId,
    opId,
    sourceKind,
    requestedSpec: spec,
    entryRelativePath: relative(pluginDir, installed.entryDir),
    resolvedVersion,
    sourceIdentity: identity.sourceIdentity,
    resolved: identity.resolved,
    integrity: identity.integrity,
    commit: identity.commit,
    completed: true,
    createdAt: Date.now(),
  }
  const manifestPath = join(pluginDir, PLUGIN_GENERATION_MANIFEST)
  const tmpManifest = `${manifestPath}.${ulid()}.tmp`
  await Bun.write(tmpManifest, JSON.stringify(manifest, null, 2))
  await rename(tmpManifest, manifestPath)
  return {
    cachedPath: installed.entryDir,
    resolvedVersion,
    sourceKind,
    generationDir: pluginDir,
    sourceIdentity: identity.sourceIdentity,
    manifest,
  }
}

/**
 * 把一个 file 源 spec 归一成宿主路径。三种形态都要收，因为
 * `inferSourceKind` 三种都判成 `'file'`：
 *   - `file://<url>`  —— 走 `fileURLToPath`（win32 上 `new URL().pathname` 会
 *     给出 `/C:/…` 这种 URL 分量，`realpath` 打不开；RFC-254 T31 的教训）；
 *   - `file:<path>`   —— npm 的单冒号写法，剥掉前缀即是宿主路径；
 *   - 裸路径          —— 原样。
 */
export function fileSpecToHostPath(spec: string): string {
  if (spec.startsWith('file://')) return fileURLToPath(spec)
  if (spec.startsWith('file:')) return spec.slice('file:'.length)
  return spec
}

async function installFilePlugin(spec: string): Promise<InstallResult> {
  // Convert a file:// URL to a host path; everything else is already a host
  // path. RFC-254 T31: `new URL(spec).pathname` is WRONG on win32 — it yields
  // `/C:/plugins/foo` (a URL component, leading slash), which `realpath` cannot
  // open, so every `file://` plugin install fails on Windows. `fileURLToPath`
  // is the correct, platform-correct conversion (`C:\plugins\foo` on win32,
  // `/plugins/foo` on POSIX). The repo guard rfc254-file-url-pathname-guard only
  // bans the `import.meta.url` spelling, so this file-spec form slipped through.
  //
  // 2026-08-10 本机验收：`inferSourceKind` 收 `file:` 前缀（npm 自己的合法写法，
  // 如 `file:/abs/path` / `file:./rel`），但这里只对 **`file://`** 做转换，于是
  // 单斜杠形态被原样丢给 `realpath("file:/Users/…")` ⇒ **必然** `plugin-file-not-found`。
  // 分类器与安装器对同一个前缀的理解必须一致，否则那条分支等于「能存不能装」。
  const raw = fileSpecToHostPath(spec)
  let resolved: string
  try {
    resolved = await realpath(raw)
  } catch {
    throw new PluginFileNotFoundError(spec)
  }
  // mtime-based "version" so the UI / DB always has a value; not a semver and
  // intentionally not part of the public API.
  let mtime = 0
  try {
    const st = await stat(resolved)
    mtime = Math.floor(st.mtimeMs)
  } catch {
    // realpath worked but stat failed (race) — fall back to 0
  }
  return {
    cachedPath: resolved,
    resolvedVersion: mtime > 0 ? mtime.toString(16) : null,
    sourceKind: 'file',
    generationDir: null,
    sourceIdentity: null,
    manifest: null,
  }
}

/**
 * Resolve the package npm just installed at the user's request — by *name*,
 * not by `readdir(node_modules)` order. The authoritative signal is the host
 * `pluginDir/package.json`'s `dependencies`, which `npm install` populates by
 * default (we deliberately omit `--no-save` from the install args). Walking
 * node_modules blindly is unsafe: npm flattens transitive deps next to the
 * requested package, and readdir order is filesystem-dependent — that's how
 * the production bug surfaced `zod` (a transitive dep of `opencode-toolkit`)
 * as the plugin's `resolvedVersion`.
 */
async function readInstalledPackage(
  pluginDir: string,
): Promise<{ entryDir: string; packageName: string; version: string | null }> {
  const nm = join(pluginDir, 'node_modules')
  let requestedName: string | null = null
  try {
    const host = JSON.parse(await readFile(join(pluginDir, 'package.json'), 'utf-8'))
    const deps = host?.dependencies
    if (deps !== null && typeof deps === 'object') {
      const keys = Object.keys(deps as Record<string, unknown>)
      // npm install of a single spec writes exactly one direct dep. If we
      // somehow find more than one (host pkg.json hand-edited?), pick the
      // newest by mtime via Object.keys insertion order (npm appends).
      if (keys.length > 0) requestedName = keys[keys.length - 1]!
    }
  } catch {
    // unreadable host package.json — fall through to the partial-install path.
  }

  if (requestedName === null) {
    // No host deps recorded: most likely npm reported success but wrote
    // nothing (broken install), or a future npm version dropped default
    // --save. Either way, picking an arbitrary node_modules entry would
    // mislead the UI/runner, so surface the install as version-less and let
    // opencode fail loudly on import.
    log.warn('plugin install left host package.json without dependencies', { pluginDir })
    throw new PluginInstallFailedError('installed package identity is missing', 0)
  }

  // Scoped name (`@scope/pkg`) joins correctly under node_modules/.
  const pkgRoot = join(nm, requestedName)
  let version: string | null = null
  try {
    const json = JSON.parse(await readFile(join(pkgRoot, 'package.json'), 'utf-8'))
    if (typeof json.version === 'string') version = json.version
  } catch {
    // unreadable package.json — keep null, the row is still valid.
  }
  return { entryDir: pkgRoot, packageName: requestedName, version }
}

async function readInstalledIdentity(
  pluginDir: string,
  packageName: string,
  sourceKind: 'npm' | 'git',
): Promise<{
  sourceIdentity: string
  resolved: string
  integrity: string | null
  commit: string | null
}> {
  let lock: unknown
  try {
    lock = JSON.parse(await readFile(join(pluginDir, 'package-lock.json'), 'utf-8'))
  } catch {
    throw new PluginInstallFailedError('npm install did not produce package-lock identity', 0)
  }
  const packages = (lock as { packages?: unknown }).packages
  const entry =
    packages !== null && typeof packages === 'object'
      ? (packages as Record<string, unknown>)[`node_modules/${packageName}`]
      : undefined
  if (entry === null || typeof entry !== 'object') {
    throw new PluginInstallFailedError('installed package is missing from package-lock', 0)
  }
  const record = entry as Record<string, unknown>
  const resolved = typeof record.resolved === 'string' ? record.resolved : ''
  const integrity = typeof record.integrity === 'string' ? record.integrity : null
  if (sourceKind === 'npm') {
    if (resolved === '' || integrity === null) {
      throw new PluginInstallFailedError('npm package-lock identity is incomplete', 0)
    }
    return {
      sourceIdentity: `npm:${resolved}\n${integrity}`,
      resolved,
      integrity,
      commit: null,
    }
  }
  const gitHead = typeof record.gitHead === 'string' ? record.gitHead : ''
  const commit =
    (/^[a-f0-9]{40}$/i.exec(gitHead)?.[0] ?? /[#/]([a-f0-9]{40})(?:$|\?)/i.exec(resolved)?.[1]) ||
    null
  if (commit === null) {
    throw new PluginInstallFailedError('git package-lock identity has no final commit SHA', 0)
  }
  return {
    sourceIdentity: `git:${commit.toLowerCase()}`,
    resolved,
    integrity,
    commit: commit.toLowerCase(),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// update flow
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Probe whether a newer version of `spec` is available without overwriting
 * the cached install. Implementation: install into a sibling dir, read the
 * version, compare, then remove. Quick and side-effect-free for the live
 * cache.
 */
export async function checkForUpdate(
  pluginId: string,
  spec: string,
  currentCachedPath: string,
  opts: { pluginsDir?: string; npmBin?: string; timeoutMs?: number } = {},
): Promise<{ available: boolean; latest: string | null; identityStatus: 'known' | 'unknown' }> {
  const sourceKind = inferSourceKind(spec)
  if (sourceKind === 'file') {
    throw new PluginInstallFailedError('file source is externally managed and cannot be checked', 0)
  }
  const root = opts.pluginsDir ?? Paths.pluginsDir
  await mkdir(root, { recursive: true, mode: 0o700 })
  const probeDir = await mkdtemp(join(root, '.check-'))
  try {
    const result = await installPluginGeneration(pluginId, ulid(), spec, sourceKind, {
      ...opts,
      pluginsDir: probeDir,
    })
    const current = await readGenerationManifestForCachedPath(currentCachedPath)
    if (
      current === null ||
      current.pluginId !== pluginId ||
      current.sourceKind !== sourceKind ||
      current.requestedSpec !== spec
    ) {
      return { available: false, latest: result.resolvedVersion, identityStatus: 'unknown' }
    }
    return {
      available: current.sourceIdentity !== result.sourceIdentity,
      latest: result.resolvedVersion,
      identityStatus: 'known',
    }
  } finally {
    await rm(probeDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

export async function readGenerationManifestForCachedPath(
  cachedPath: string,
): Promise<PluginGenerationManifest | null> {
  let cursor = cachedPath
  for (let depth = 0; depth < 8; depth += 1) {
    try {
      const parsed = JSON.parse(
        await readFile(join(cursor, PLUGIN_GENERATION_MANIFEST), 'utf-8'),
      ) as Partial<PluginGenerationManifest>
      if (!isCompleteGenerationManifest(parsed, cursor, cachedPath)) return null
      return parsed
    } catch {
      const parent = dirname(cursor)
      if (parent === cursor) break
      cursor = parent
    }
  }
  return null
}

function isCompleteGenerationManifest(
  parsed: Partial<PluginGenerationManifest>,
  generationDir: string,
  cachedPath: string,
): parsed is PluginGenerationManifest {
  if (
    parsed.version !== 1 ||
    parsed.completed !== true ||
    typeof parsed.pluginId !== 'string' ||
    parsed.pluginId.length === 0 ||
    typeof parsed.opId !== 'string' ||
    parsed.opId.length === 0 ||
    (parsed.sourceKind !== 'npm' && parsed.sourceKind !== 'git') ||
    typeof parsed.requestedSpec !== 'string' ||
    parsed.requestedSpec.length === 0 ||
    typeof parsed.entryRelativePath !== 'string' ||
    parsed.entryRelativePath.length === 0 ||
    isAbsolute(parsed.entryRelativePath) ||
    parsed.entryRelativePath === '..' ||
    parsed.entryRelativePath.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) ||
    (parsed.resolvedVersion !== null && typeof parsed.resolvedVersion !== 'string') ||
    typeof parsed.sourceIdentity !== 'string' ||
    parsed.sourceIdentity.length === 0 ||
    typeof parsed.resolved !== 'string' ||
    parsed.resolved.length === 0 ||
    (parsed.integrity !== null && typeof parsed.integrity !== 'string') ||
    (parsed.commit !== null && typeof parsed.commit !== 'string') ||
    !Number.isInteger(parsed.createdAt)
  ) {
    return false
  }
  if (
    resolvePath(generationDir, parsed.entryRelativePath) !== resolvePath(cachedPath) ||
    (parsed.sourceKind === 'npm' &&
      (parsed.integrity === null ||
        parsed.commit !== null ||
        parsed.sourceIdentity !== `npm:${parsed.resolved}\n${parsed.integrity}`)) ||
    (parsed.sourceKind === 'git' &&
      (parsed.commit === null ||
        !/^[a-f0-9]{40}$/i.test(parsed.commit) ||
        parsed.sourceIdentity !== `git:${parsed.commit.toLowerCase()}`))
  ) {
    return false
  }
  return true
}

export async function cleanupInstallGeneration(result: InstallResult): Promise<void> {
  if (result.generationDir === null) return
  await rm(result.generationDir, { recursive: true, force: true }).catch(() => undefined)
}

/** Conservative orphan/old-generation collection. Unknown/active paths stay. */
export async function garbageCollectPluginGenerations(opts: {
  pluginsDir?: string
  referencedCachedPaths: ReadonlySet<string>
  activeCachedPaths?: ReadonlySet<string>
  graceMs?: number
  now?: number
}): Promise<string[]> {
  const root = opts.pluginsDir ?? Paths.pluginsDir
  const active = opts.activeCachedPaths ?? new Set<string>()
  const graceMs = opts.graceMs ?? 24 * 60 * 60_000
  const now = opts.now ?? Date.now()
  const removed: string[] = []
  let pluginDirs: Dirent[]
  try {
    pluginDirs = await readdir(root, { withFileTypes: true })
  } catch {
    return removed
  }
  for (const pluginDirent of pluginDirs) {
    if (!pluginDirent.isDirectory()) continue
    if (pluginDirent.name.startsWith('.check-')) {
      const checkDir = join(root, pluginDirent.name)
      try {
        if (now - (await stat(checkDir)).mtimeMs >= graceMs) {
          await rm(checkDir, { recursive: true, force: true })
          removed.push(checkDir)
        }
      } catch {
        // Conservative best effort: an unreadable or concurrently-removed dir stays.
      }
      continue
    }
    const generationsRoot = join(root, pluginDirent.name, 'generations')
    let generations: Dirent[]
    try {
      generations = await readdir(generationsRoot, { withFileTypes: true })
    } catch {
      continue
    }
    for (const generation of generations) {
      if (!generation.isDirectory()) continue
      const generationDir = join(generationsRoot, generation.name)
      // RFC-254 T1: `generationDir` comes from join(), so on Windows it is
      // `\`-separated and the old `${dir}/` prefix test answered false for
      // EVERY referenced path — this GC would have deleted plugin generations
      // that are still in use.
      const isReferenced = [...opts.referencedCachedPaths, ...active].some((path) =>
        isLexicallyInsideForHost(generationDir, path),
      )
      if (isReferenced) continue
      let age = 0
      try {
        age = now - (await stat(generationDir)).mtimeMs
      } catch {
        continue
      }
      if (age < graceMs) continue
      try {
        await rm(generationDir, { recursive: true, force: true })
        removed.push(generationDir)
      } catch {
        // Conservative best effort: failed deletions are not reported as removed.
      }
    }
  }
  return removed
}

// ─────────────────────────────────────────────────────────────────────────────
// child process plumbing
// ─────────────────────────────────────────────────────────────────────────────

interface CommandResult {
  stdout: string
  stderr: string
  exitCode: number
}

/**
 * RFC-254 T32/D17 — how to invoke `npm` on a platform where `npm` is a batch shim.
 *
 * On Windows `npm` resolves to `npm.cmd`, and `node:child_process.spawn` refuses
 * batch files outright:
 *   EFTYPE: inappropriate file type or format, uv_spawn
 * so plugin installation and its availability probe both failed there — every
 * install, not an edge case.
 *
 * THE TWO OBVIOUS FIXES ARE BOTH WRONG, AND ONE OF THEM IS DANGEROUS.
 * `shell: true` and `Bun.spawn` (which accepts `.cmd` and hands it to cmd.exe)
 * make the call SUCCEED while re-tokenizing the arguments. Measured on Windows:
 *   ['a&whoami'] → the argument becomes `a` and `whoami` EXECUTES
 *   ['%PATH%']   → the variable expands and splits on spaces
 * The argument here is a user-supplied package spec (`github:owner/repo#ref`),
 * so that is a command-injection channel, not a compatibility fix.
 *
 * So the shim is bypassed instead: npm ships its own JS entry next to the shim,
 * and running that with the current runtime keeps the call shell-free, which is
 * what preserves argv exactly. Verified on Windows 11 — `npm-cli.js` resolves
 * beside `npm.cmd` and reports the same version through both bun and node.
 *
 * Fails CLOSED: if the shim cannot be resolved to a JS entry, this returns null
 * and the caller reports npm as unavailable rather than quietly reaching for a
 * shell.
 */
export function resolveNpmCommandForHost(bin: string): string[] | null {
  return resolveNpmCommand(bin, {
    platform: process.platform,
    // RFC-254 T32: pass PATH EXPLICITLY. Measured on Windows 11 — `Bun.which`
    // there does not observe a `process.env.PATH` that was changed after the
    // process started; it answers from the environment block it was born with.
    // An operator who fixes their PATH and expects the daemon to pick npm up,
    // or a test that shadows npm on PATH, gets the stale answer instead. Handing
    // the current value in makes the lookup honour it on both platforms.
    which: (cmd) => Bun.which(cmd, { PATH: process.env.PATH ?? '' }),
    exists: existsSync,
    runtimePath: process.execPath,
  })
}

export function resolveNpmCommand(
  bin: string,
  deps: {
    platform: NodeJS.Platform
    which: (cmd: string) => string | null
    exists: (path: string) => boolean
    runtimePath: string
  },
): string[] | null {
  // A JS/TS entry is run by the current runtime on EVERY platform. This is not
  // a Windows special case: pointing `npmBin` at a script is a legitimate
  // configuration (npm's own entry is one), and running it directly keeps the
  // call shell-free, which is the property that matters. It is also what lets
  // the test fixture be a portable `.ts` file instead of a `#!/usr/bin/env bash`
  // script that Windows cannot execute at all.
  if (/\.(?:ts|mts|cts|js|mjs|cjs)$/i.test(bin)) return [deps.runtimePath, bin]
  if (deps.platform !== 'win32') return [bin]
  // Path SEMANTICS travel with the injected platform, not with the host. Using
  // the host's `node:path` here made every Windows case unreachable from a
  // POSIX test run: `isAbsolute('C:\\tools\\npm.exe')` is false there and
  // `dirname` does not recognise `\` as a separator, so the branch under test
  // silently took a different path than it does in production.
  const winPath = path.win32
  const resolved = winPath.isAbsolute(bin) ? bin : deps.which(bin)
  if (resolved === null) return null
  // A path that is already a real executable needs no unwrapping.
  if (!/\.(?:cmd|bat)$/i.test(resolved)) return [resolved]
  const dir = winPath.dirname(resolved)
  const candidates = [
    winPath.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    winPath.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  const entry = candidates.find((candidate) => deps.exists(candidate))
  if (entry === undefined) return null
  return [deps.runtimePath, entry]
}

/**
 * RFC-284 T16 —— 手写 node:child_process spawn 收编 runManagedProcess（唯一子进程
 * 治理骨架：detached 组杀、TERM→KILL 宽限、有界 drain、reap 兜底）。有意变更已入
 * proposal C7：双流捕获从「各 64KB 前缀」变 rolling-tail（8MB 轴）——失败文案取
 * 头 2KB 切片（STDERR_CAPTURE_BYTES），<8MB 输出下逐字节不变（对拍测试锁定）；
 * 超时从「即刻单 pid SIGKILL + 立即 reject」变「树 TERM→宽限→KILL、子进程真死
 * 后报错」；信号死从 node 的 `code=null → -1` 变 Bun 的 `128+signal`（实测 137，
 * 同入 C7——诊断数值轴，非 API 契约）。`?? -1` 只兜 child-unkillable 的 null。
 */
async function runCommand(
  bin: string,
  args: string[],
  opts: { timeoutMs: number; command?: PluginInstallCommand },
): Promise<CommandResult> {
  if (opts.command) return opts.command({ argv: [bin, ...args], timeoutMs: opts.timeoutMs })
  const r = await runManagedProcess({
    argv: [bin, ...args],
    cwd: process.cwd(),
    env: Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => {
        return typeof entry[1] === 'string'
      }),
    ),
    timeoutMs: opts.timeoutMs,
    captureRawStdout: true,
  })
  if (r.outcome === 'timeout') throw new PluginInstallTimeoutError(opts.timeoutMs)
  if (r.outcome === 'spawn-failed') {
    // 原实现把 node spawn 的 'error' 事件原样 reject（典型 ENOENT）；
    // managedProcess 已把 ENOENT 翻译为指名 argv0 的可读文案。
    throw new Error(r.spawnError ?? `spawn failed: ${bin}`)
  }
  // 'exited'（信号死 exitCode null → -1）与 'child-unkillable'（原实现会永久
  // 挂死的场景，现有界返回、按非零码走安装失败路径）共用同一判定。
  return { stdout: r.rawStdout, stderr: r.stderrTail, exitCode: r.exitCode ?? -1 }
}
