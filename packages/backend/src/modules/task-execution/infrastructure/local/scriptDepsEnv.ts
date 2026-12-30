// RFC-253 §6 — prepared dependency environments.
//
// A script node declares exact package pins; the platform installs them once
// into a content-addressed directory under appHome and reuses that directory.
//
// Three properties are load-bearing:
//
// A cache hit performs no install and spawns no process. Install commands keep
// deterministic artifact settings (`--only-binary=:all:` / `--ignore-scripts`)
// and run as ordinary managed child processes.

import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import {
  normalizeScriptDependencies,
  serializeScriptDepsEnvKeyV1,
  type ScriptLanguage,
} from '@agent-workflow/shared'
import { ulid } from 'ulid'
import type { Logger } from '@/platform/logging/logger'
import { runManagedProcess } from '@/platform/execution/local/managedProcess'
import { sha256Hex } from '@/platform/contracts/hash'
import {
  ScriptDepsInstallError,
  ScriptDepsInstallStopped,
} from '../../application/ports/taskScriptRunFamily'
import { expiredDirectoryName, installationDirectoryName } from '../../domain/scriptEnvironments'
import {
  readScriptDepsManifest,
  scriptEnvsRoot,
  writeScriptDepsManifest,
  type ScriptDepsManifest,
} from './scriptDepsManifest'

export interface ScriptDepsEnv {
  /** Content hash identifying this environment; recorded on the node_run. */
  hash: string
  /** Directory the interpreter should search (PYTHONPATH / NODE_PATH). */
  libDir: string
  /** Root of the reusable dependency environment. */
  rootDir: string
}

function envDirFor(appHome: string, language: ScriptLanguage, hash: string): string {
  return join(scriptEnvsRoot(appHome), language, hash)
}

/**
 * Records that the environment is used now. False when its directory is gone: the cleanup took it away after it was
 * found. A record that cannot be written (a full or read-only disk) leaves an environment that still works.
 */
function recordUse(rootDir: string, found: ScriptDepsManifest): boolean {
  try {
    writeScriptDepsManifest(rootDir, { ...found, lastUsedAt: Date.now() })
  } catch {
    // The directory decides.
  }
  return existsSync(rootDir)
}

function moved(from: string, to: string): boolean {
  try {
    renameSync(from, to)
    return true
  } catch {
    return false
  }
}

/** Deletes what nobody uses any more. What cannot be deleted keeps its name, by which the cleanup finds it. */
async function discard(directory: string): Promise<void> {
  await rm(directory, { recursive: true, force: true }).catch(() => undefined)
}

/** Puts a finished installation in its place. */
async function publish(buildDir: string, rootDir: string): Promise<void> {
  if (moved(buildDir, rootDir)) return
  // A directory without a readable record can serve no run and would stand in the way of every later installation: it
  // makes room for this one.
  if (readScriptDepsManifest(rootDir) === null) {
    const broken = join(dirname(rootDir), expiredDirectoryName(basename(rootDir), ulid()))
    moved(rootDir, broken)
    const published = moved(buildDir, rootDir)
    await discard(broken)
    if (published) return
  }
  // Lost the race to another builder (or another daemon). Their directory
  // is equivalent by construction — same hash, same inputs — so drop ours.
  await discard(buildDir)
  if (readScriptDepsManifest(rootDir) === null) {
    throw new ScriptDepsInstallError('dependency environment publish failed', rootDir)
  }
}

/**
 * In-process build lock keyed by hash. Two nodes starting the same cold
 * environment concurrently must produce ONE directory, not race each other's
 * partial installs (AC-21). The atomic rename in `publish` is the cross-process
 * backstop; this map keeps the common single-daemon case from doing the work
 * twice.
 *
 * RFC-711 (RFC-294 S20, task-execution): the map is the host's. The environments live under the daemon's app home,
 * which the provider-switch source and candidate applications share, so the standalone deployment profile builds one
 * map (`standaloneSelections`) and every drive of every application in the daemon uses it; a hosted task image
 * command builds its own (one command per process, as before).
 */
export type ScriptDepsBuilds = Map<string, Promise<ScriptDepsEnv>>

/** RFC-711: one per standalone deployment profile (the daemon host); one per task image command. */
export function createScriptDepsBuilds(): ScriptDepsBuilds {
  return new Map<string, Promise<ScriptDepsEnv>>()
}

export interface EnsureDepsInput {
  appHome: string
  language: ScriptLanguage
  interpreterPath: string
  interpreterVersion: string
  specs: readonly string[]
  timeoutMs: number
  signal?: AbortSignal
  onLine?: (stream: 'stdout' | 'stderr', line: string) => Promise<void> | void
  log?: Logger
}

/**
 * Return the prepared environment for `specs`, building it if absent.
 * Throws `ScriptDepsInstallError` when the build fails.
 */
export async function ensureScriptDepsEnv(
  inFlight: ScriptDepsBuilds,
  input: EnsureDepsInput,
): Promise<ScriptDepsEnv | null> {
  const specs = normalizeScriptDependencies(input.specs)
  if (specs.length === 0) return null

  const hash = sha256Hex(
    serializeScriptDepsEnvKeyV1({
      language: input.language,
      interpreterPath: input.interpreterPath,
      interpreterVersion: input.interpreterVersion,
      specs,
    }),
  )

  const rootDir = envDirFor(input.appHome, input.language, hash)
  // impl-gate 4.2: the search path is per package manager. `pip --target lib`
  // puts packages directly in `lib/`, while `npm --prefix <dir>` writes
  // `<dir>/node_modules` — pointing NODE_PATH at `lib/` gave every node script
  // an empty search path, so `language: 'node'` + dependencies never worked.
  const libDir = join(rootDir, input.language === 'node' ? 'node_modules' : 'lib')

  for (;;) {
    const existing = readScriptDepsManifest(rootDir)
    if (existing !== null && recordUse(rootDir, existing)) return { hash, libDir, rootDir }
    const pending = inFlight.get(hash)
    if (pending === undefined) break
    try {
      return await pending
    } catch (error) {
      // The installation went with the run that had started it. This run was not stopped, so it sees to its own.
      if (!(error instanceof ScriptDepsInstallStopped) || input.signal?.aborted === true)
        throw error
    }
  }

  const build = (async (): Promise<ScriptDepsEnv> => {
    const buildDir = join(
      dirname(rootDir),
      installationDirectoryName(hash, process.pid, Date.now()),
    )
    const buildLib = join(buildDir, 'lib')
    mkdirSync(buildLib, { recursive: true })

    const argv =
      input.language === 'python'
        ? [
            input.interpreterPath,
            '-m',
            'pip',
            'install',
            '--no-input',
            '--disable-pip-version-check',
            // D14: refuse source distributions outright. A source distribution
            // would run the package's own `setup.py` at install time, which is
            // arbitrary code execution during a step the author never sees.
            '--only-binary=:all:',
            '--target',
            buildLib,
            ...specs,
          ]
        : [
            'npm',
            'install',
            // D14: the npm equivalent — no preinstall/postinstall/prepare.
            '--ignore-scripts',
            '--no-audit',
            '--no-fund',
            '--prefix',
            buildDir,
            ...specs,
          ]

    const result = await runManagedProcess({
      argv,
      cwd: buildDir,
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter((entry): entry is [string, string] => {
            return typeof entry[1] === 'string'
          }),
        ),
        PWD: buildDir,
      },
      timeoutMs: input.timeoutMs,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...(input.log === undefined ? {} : { log: input.log }),
      onStdoutLine: (line) => input.onLine?.('stdout', line),
      onStderrLine: (line) => input.onLine?.('stderr', line),
    })

    if (result.outcome !== 'exited' || result.exitCode !== 0) {
      rmSync(buildDir, { recursive: true, force: true })
      const tail = result.stderrTail.slice(-2000)
      if (input.signal?.aborted === true)
        throw new ScriptDepsInstallStopped('dependency install stopped with its run', tail)
      // The most common failure by far is "this package has no wheel", and the
      // raw pip message does not explain why the platform refuses it.
      const hint = /no matching distribution|only-binary|could not build/i.test(tail)
        ? ' — the platform installs prebuilt artifacts only and never runs a package build script; pick a release that publishes a wheel'
        : ''
      throw new ScriptDepsInstallError(`dependency install failed${hint}`, tail)
    }

    writeScriptDepsManifest(buildDir, {
      language: input.language,
      interpreterPath: input.interpreterPath,
      interpreterVersion: input.interpreterVersion,
      specs,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      resolved: specs,
    })
    await publish(buildDir, rootDir)
    return { hash, libDir, rootDir }
  })()

  inFlight.set(hash, build)
  try {
    return await build
  } finally {
    inFlight.delete(hash)
  }
}
