// Shared backend test isolation.
//
// `--isolate` gives every file a fresh global object, while cases inside one
// file still share process.env and cwd. Snapshot after suite-level beforeAll
// hooks and restore after each case so randomized neighbors inherit the suite
// baseline rather than the previous case's mutations.

import { afterAll, afterEach, beforeEach } from 'bun:test'
import { readdirSync } from 'node:fs'
import { withoutInstalledModelRuntimes } from './helpers/modelRuntimesOff'
import { getActiveWithScopedEnvDepth, restoreAllUseScopedEnv } from './helpers/scopedEnv'
import { getActiveWithScopedSpyDepth, restoreAllUseScopedSpies } from './helpers/scopedSpy'

// RFC-696 T2c: Zero-cold-start hook registry so helpers that import heavy modules
// (`scopedRouteRegistry.ts`, `gitHttpRemote.ts`) register their fail-closed `afterEach`
// cleanups only when imported by a test, adding 0ms preload overhead to pure read-only suites.
export interface SetupAfterEachCleanupHook {
  readonly name: string
  checkDanglingDepth?(): number
  cleanup?(): void
  /** What the ended case started and left running, each by a name a reader can find it by. */
  leftRunning?(): Promise<readonly string[]>
}
const SETUP_AFTER_EACH_HOOKS_KEY = Symbol.for('agent-workflow.backendTestSetup.afterEachHooks')
function getSetupAfterEachHooks(): SetupAfterEachCleanupHook[] {
  const holder = globalThis as Record<PropertyKey, unknown>
  let hooks = holder[SETUP_AFTER_EACH_HOOKS_KEY] as SetupAfterEachCleanupHook[] | undefined
  if (hooks === undefined) {
    hooks = []
    holder[SETUP_AFTER_EACH_HOOKS_KEY] = hooks
  }
  return hooks
}

// The optimized local gate runs several complete Bun shards in parallel. Keep
// a hidden per-process baseline so a test file that deliberately deletes
// AGENT_WORKFLOW_HOME/TMPDIR cannot make the next isolated file fall back to the
// user's real home or another shard's temporary namespace.
const shardHome = process.env.AGENT_WORKFLOW_TEST_SHARD_HOME
const shardTemp = process.env.AGENT_WORKFLOW_TEST_SHARD_TMP
if (shardHome !== undefined) process.env.AGENT_WORKFLOW_HOME = shardHome
if (shardTemp !== undefined) {
  process.env.TMPDIR = shardTemp
  process.env.TMP = shardTemp
  process.env.TEMP = shardTemp
}

// Bun 1.4.3 waits for `await expect(work).rejects` / `.resolves` in a nested event loop. When `work` yielded through
// `setImmediate` (every SQLite transaction does) and something is alive in the process — a listening server, a Worker thread,
// also one an earlier file of a shared process left behind — that loop sleeps until the next live timer. Without one that is
// Bun's own garbage collection timer: once a second at first, later every thirty seconds, which is past a test's time limit.
// This timer bounds each such sleep to about 10 ms. It is unref'd so that it does not itself count as "something alive": with
// nothing else alive these waits stay immediate, while a ref'd timer would add about 10 ms to every one of them. (`bun test`
// ends its process either way.)
// Cost: one timer per test process (under `--isolate` one per file, gone with its file), up to a hundred empty callbacks a second.
// What it hides: a server or thread that is never closed no longer shows up as slow or timed-out `.rejects` cases, which is
// how the leak fixed in e8ee446a6 was found. Evaluated and decided in docs/audit-backlog.md (“后端用例里还有约三千处
// `.rejects`”), explained in docs/dev-gotchas.md (“`await expect(promise).rejects` 会睡到下一个定时器到期”).
setInterval(() => {}, 10).unref()

// No test starts the model runtime installed on the machine it runs on.
if (process.env.PATH !== undefined)
  process.env.PATH = withoutInstalledModelRuntimes(process.env.PATH)

// RFC-635 Track B1: load the shared-app-pool singleton resetter at preload time ONLY inside
// non-isolated app-pool batches so pure read-only and isolated tests pay zero import cost.
// (RFC-670: it no longer preloads MCP operation declarations — a route a tool binds declares its
// own id, so load order cannot create a conflicting `http.*` binding.)
let sharedPoolResetFn: (() => void) | undefined
function getSharedPoolResetFn(): (() => void) | undefined {
  if (process.env.AW_TEST_SHARED_APP_POOL !== '1') return undefined
  if (sharedPoolResetFn === undefined) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('./helpers/sharedPoolReset') as {
      resetBackendSharedPoolSingletons: () => void
    }
    sharedPoolResetFn = mod.resetBackendSharedPoolSingletons
  }
  return sharedPoolResetFn
}
if (process.env.AW_TEST_SHARED_APP_POOL === '1') {
  getSharedPoolResetFn()
}

// RFC-635 Track B5: reference-count concurrent `test.concurrent` siblings so an
// early-finishing sibling never clears the baseline snapshot of a still-running sibling.
let activeTestDepth = 0
let envAtTestStart: NodeJS.ProcessEnv | undefined
let cwdAtTestStart: string | undefined
let cwdEntriesAtTestStart: Set<string> | undefined

function restoreEnv(snapshot: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(snapshot, key)) delete process.env[key]
  }
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

/**
 * Entries of `dir`, or undefined when it cannot be read (a test that chdir'd
 * into a directory it later removes must not turn the guard into the failure).
 */
function listEntries(dir: string): Set<string> | undefined {
  try {
    return new Set(readdirSync(dir))
  } catch {
    return undefined
  }
}

beforeEach(() => {
  if (activeTestDepth === 0) {
    envAtTestStart = { ...process.env }
    cwdAtTestStart = process.cwd()
    cwdEntriesAtTestStart = listEntries(cwdAtTestStart)
  }
  activeTestDepth += 1
})

afterEach(() => {
  activeTestDepth = Math.max(0, activeTestDepth - 1)
  if (activeTestDepth > 0) return

  const env = envAtTestStart
  const cwd = cwdAtTestStart
  const entriesBefore = cwdEntriesAtTestStart
  envAtTestStart = undefined
  cwdAtTestStart = undefined
  cwdEntriesAtTestStart = undefined
  const danglingScopedEnvDepth = getActiveWithScopedEnvDepth()
  const danglingScopedSpyDepth = getActiveWithScopedSpyDepth()
  const registeredHooks = getSetupAfterEachHooks()
  const danglingHookErrors: string[] = []
  for (const hook of registeredHooks) {
    const depth = hook.checkDanglingDepth?.() ?? 0
    if (depth > 0) {
      danglingHookErrors.push(`${hook.name} (${depth} active scope(s))`)
    }
  }
  restoreAllUseScopedEnv()
  restoreAllUseScopedSpies()
  for (const hook of registeredHooks) {
    hook.cleanup?.()
  }
  if (env !== undefined) restoreEnv(env)
  if (cwd !== undefined && process.cwd() !== cwd) process.chdir(cwd)
  getSharedPoolResetFn()?.()
  if (danglingScopedEnvDepth > 0) {
    throw new Error(
      `Test exited with ${danglingScopedEnvDepth} active withScopedEnv(...) scope(s) still open; await every async withScopedEnv call.`,
    )
  }
  if (danglingScopedSpyDepth > 0) {
    throw new Error(
      `Test exited with ${danglingScopedSpyDepth} active withScopedSpy(...) scope(s) still open; await every async withScopedSpy call.`,
    )
  }
  if (danglingHookErrors.length > 0) {
    throw new Error(
      `Test exited with active scoped cleanup hook(s) still open: ${danglingHookErrors.join(', ')}.`,
    )
  }

  // Working-directory leak invariant.
  //
  // A test that writes relative paths without first chdir'ing into a temp dir
  // deposits them in the repository root, and nothing in a path-based test
  // suite can see that: the assertions still pass, the files just pile up.
  // That is not hypothetical — `loadConfig('')` took a branch no test covered
  // and 21 suites spent two months depositing ~40 files per run into the repo
  // root (11493 files / 45 MB accumulated) with the gate green throughout.
  //
  // Resource leaks have no result to assert on, only an invariant, so it has to
  // be checked by the harness rather than by each author remembering to. This
  // is the cheapest possible form: one readdir of a single directory per test.
  //
  // If this fires: the test wrote into the repo (or wherever it was launched
  // from) instead of a temp dir — give it `mkdtempSync(join(tmpdir(), …))` and
  // clean up in afterEach, or chdir before the write.
  //
  // See design/test-guard-audit-2026-07-21 §3 结构守卫 G2 / 逃逸机制⑨.
  if (entriesBefore !== undefined && cwd !== undefined) {
    const after = listEntries(cwd)
    if (after !== undefined) {
      const leaked = [...after]
        .filter((entry) => !entriesBefore.has(entry))
        // Bun writes a transient `.<hash>-<n>.bun-build` file into cwd while
        // `Bun.build({ compile })` runs and removes it asynchronously (a few
        // tests shell out to the binary build). It is not a real leak — the
        // afterEach snapshot just catches it mid-flight. Ignoring the exact
        // pattern keeps the guard sound for genuine leaks without racing Bun's
        // own cleanup.
        .filter((entry) => !/^\.[0-9a-f]+-[0-9a-f]+\.bun-build$/.test(entry))
        .sort()
      if (leaked.length > 0) {
        throw new Error(
          `Test leaked ${leaked.length} entr${leaked.length === 1 ? 'y' : 'ies'} into its working directory (${cwd}):\n` +
            `${leaked.map((entry) => `  - ${entry}`).join('\n')}\n` +
            'Write to a temp dir instead (mkdtempSync(join(tmpdir(), …))) and clean it up.',
        )
      }
    }
  }
})

// Work a case started and left running reaches later cases, and in a shared process later files. The helper that can start
// such work names what is left; the case that started it turns red. A separate hook, so that the synchronous one above stays
// synchronous for files that load no such helper. It runs last: the file's own hooks have ended what they end.
afterEach(() => {
  if (activeTestDepth > 0) return
  const checks = getSetupAfterEachHooks().flatMap((hook) => hook.leftRunning?.() ?? [])
  if (checks.length === 0) return
  return Promise.all(checks).then((lists) => {
    const left = lists.flat()
    if (left.length > 0)
      throw new Error(`Test ended while work it started still runs: ${left.join(', ')}.`)
  })
})

afterAll(() => {
  if (activeTestDepth === 0) getSharedPoolResetFn()?.()
})
