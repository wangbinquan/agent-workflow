// The dependency environments of script nodes on a real disk (RFC-746). The real installer makes them; what it starts in
// place of Python and pip is a shell script that copies nothing from a network.
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createScriptDepsBuilds,
  ensureScriptDepsEnv,
  type EnsureDepsInput,
  type ScriptDepsEnv,
} from '@/modules/task-execution/infrastructure/local/scriptDepsEnv'

export const HOUR_MS = 60 * 60_000
export const DAY_MS = 24 * HOUR_MS

/** The limits a cleanup gets from the settings nobody changed. */
export const DEFAULT_LIMITS = { ttlDays: 30, installTimeoutMs: 10 * 60_000 } as const

const PACKAGE_FILES = ['pkg/__init__.py', 'pkg/data/last.py'] as const

export interface ScriptEnvironmentHome {
  readonly appHome: string
  /** What stands in for the Python interpreter: it answers `--version`, and `-m pip install --target`. */
  readonly interpreter: string
  /** What a script node with these packages does before its script starts. */
  use(
    packages: readonly string[],
    run?: Pick<EnsureDepsInput, 'onLine' | 'signal'>,
  ): Promise<ScriptDepsEnv>
  /** Installations that start from now on do not end before `letGo`. */
  hold(): { letGo(): void }
  /** How many installations have started so far. */
  installations(): number
  /** Whether a run finds in this environment all that was installed. */
  isWhole(environment: Pick<ScriptDepsEnv, 'rootDir' | 'libDir'>): boolean
  /** What lies beside the environments of the Python scripts, sorted. */
  entries(): string[]
  path(name: string): string
  /** The record beside an environment, as it is on the disk. */
  record(name: string): Record<string, unknown>
  /** Says in the record that the last run that used the environment came then. */
  setLastUsed(name: string, at: number): void
  /** Makes a directory, and the record in it if there is one, look unchanged since then. */
  setLastChanged(name: string, at: number): void
  /** The environment once more under another name. */
  copy(from: string, to: string): void
  dispose(): void
}

export function scriptEnvironmentHome(
  appHome: string = mkdtempSync(join(tmpdir(), 'aw-script-environments-')),
): ScriptEnvironmentHome {
  const root = join(appHome, 'script-envs', 'python')
  const path = (name: string) => join(root, name)
  const manifest = (name: string) => join(root, name, 'manifest.json')
  const started = join(appHome, 'installations.log')
  const interpreter = join(appHome, 'python')
  const held = join(appHome, 'installations.held')
  writeFileSync(
    interpreter,
    [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo "Python 3.12.0"; exit 0; fi',
      'target=""; prev=""',
      'for a in "$@"; do if [ "$prev" = "--target" ]; then target="$a"; fi; prev="$a"; done',
      `echo "$target" >> "${started}"`,
      'echo "Collecting pkg"',
      `while [ -e "${held}" ]; do sleep 0.02; done`,
      ...PACKAGE_FILES.map(
        (file) => `mkdir -p "$(dirname "$target/${file}")" && echo "x = 1" > "$target/${file}"`,
      ),
      '',
    ].join('\n'),
  )
  chmodSync(interpreter, 0o755)
  // One daemon: every use joins an installation that is under way.
  const builds = createScriptDepsBuilds()

  const home: ScriptEnvironmentHome = {
    appHome,
    interpreter,
    async use(packages, run = {}) {
      const environment = await ensureScriptDepsEnv(builds, {
        appHome,
        language: 'python',
        interpreterPath: interpreter,
        interpreterVersion: 'Python 3.12.0',
        specs: packages,
        timeoutMs: 30_000,
        ...run,
      })
      if (environment === null) throw new Error('a script without packages has no environment')
      return environment
    },
    hold() {
      writeFileSync(held, '')
      return { letGo: () => rmSync(held, { force: true }) }
    },
    installations: () =>
      existsSync(started) ? readFileSync(started, 'utf8').split('\n').filter(Boolean).length : 0,
    isWhole: ({ rootDir, libDir }) =>
      existsSync(join(rootDir, 'manifest.json')) &&
      PACKAGE_FILES.every((file) => existsSync(join(libDir, file))),
    entries: () => (existsSync(root) ? readdirSync(root).sort() : []),
    path,
    record: (name) => JSON.parse(readFileSync(manifest(name), 'utf8')) as Record<string, unknown>,
    setLastUsed(name, at) {
      const record = { ...home.record(name), lastUsedAt: at }
      writeFileSync(manifest(name), JSON.stringify(record, null, 2))
    },
    setLastChanged(name, at) {
      const time = new Date(at)
      if (existsSync(manifest(name))) utimesSync(manifest(name), time, time)
      utimesSync(path(name), time, time)
    },
    copy(from, to) {
      mkdirSync(root, { recursive: true })
      cpSync(path(from), path(to), { recursive: true })
    },
    dispose: () => rmSync(appHome, { recursive: true, force: true }),
  }
  return home
}
