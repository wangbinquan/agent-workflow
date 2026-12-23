// Regression: every Bun.spawn that launches opencode must set `PWD = cwd` in
// the child env. opencode 1.14.51+ (upstream commit 7f2b5ee8c, the Effect-TS
// rewrite of `packages/opencode/src/cli/cmd/run.ts`) resolves its root via
// `process.env.PWD ?? process.cwd()` — not just `process.cwd()`. Bun.spawn's
// `cwd:` option updates `process.cwd()` but inherits `PWD` from the daemon's
// parent shell. If we don't override PWD, opencode treats the daemon's launch
// directory (often the repo source root) as the project root, loads TWO
// Instances (one at the spawn cwd via effectCmd preload, one at PWD as the
// SDK default), the session lands in the wrong one, and `--format json`
// events stop reaching the runner's stdout pump entirely. Every node then
// fails "no <workflow-output> envelope found in stdout" with exit 0, and
// SessionTab renders empty because node_run_events has no parseable rows.
//
// Hands-on reproduction (2026-05-20): with opencode-ai 1.14.51 globally
// installed and PWD differing from cwd, `opencode run ... --format json
// --thinking --dangerously-skip-permissions </dev/null > out.txt` emitted
// ONLY the toolkit plugin's `console.log` lines, ZERO JSON events. Setting
// PWD = cwd restored the expected 3-event stream byte-identically.
//
// This test source-greps every opencode spawn site to lock the contract.
//
// RFC-735: the check of the task agent run read the text of a test helper; it reads the production family now.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { blindClauses, brokenPlaces, type PlacedLock } from '../../shared/tests/helpers/sourceLock'

// RFC-111 PR-A: the opencode spawn ENV literal (the `const env = {...}` block
// carrying `PWD = cwd`) moved out of runner.ts into the runtime driver
// (runtime/opencode/spawn.ts, `PWD: ctx.worktreePath`). RFC-280 / RFC-370 route
// the runner through the selected execution participant and the one native spawn.
// RFC-117: memoryDistiller.ts no longer assembles its own env block — it routes
// through the runtime driver's buildSpawn, so PWD is set by buildOpencodeEnv
// (locked by the driver site below). RFC-224 gives the system invocation its
// own worktree subdirectory. The distiller's PWD=cwd contract now holds via
// (a) buildSpawn({ worktreePath: worktreeDir }) and (b) Bun.spawn({
// cwd: worktreeDir, env: plan.env }) — asserted separately below.
const ENV_PWD_SITES = [
  // (file, identifier PWD is set from in the env block)
  ['src/modules/runtime-management/infrastructure/drivers/opencode/spawn.ts', 'ctx.worktreePath'],
] as const
const SPAWN_CWD_SITES = [
  // (file, identifier the Bun.spawn cwd is read from, env expression)
  // RFC-280 T7: the runner no longer Bun.spawns — every agent child (business /
  // system / smoke / distiller / playground) goes through the unified
  // executor, whose managedProcess core is the ONE spawn site keeping cwd/env
  // in lock-step (HANDOVER below follows the directory up to it).
  ['src/platform/execution/local/managedProcess.ts', 'req.cwd', 'req.env'],
] as const

const TE_LOCAL = 'task-execution/infrastructure/local'
const HANDOVER = {
  // Task agents (RFC-370): every binding of the family runs in the scope's workspace, and the material is compiled for it.
  family: {
    at: `${TE_LOCAL}/taskAgentRunFamily.ts`,
    times: { 'workingDirectory: () => scope.workspaceRef,': 3 },
  },
  material: {
    at: 'runtime-management/infrastructure/local/agentMaterialCompiler.ts',
    says: ['cwd: input.contents.workspace(intent.workspace),'],
  },
  // System agents (RFC-224): the isolated worktree under the caller's scratch.
  scratch: {
    at: 'runtime-management/infrastructure/local/agentMaterialWorkspace.ts',
    says: ["join(root, 'worktree')"],
  },
  system: {
    at: `${TE_LOCAL}/nativeSystemAgentRun.ts`,
    says: [
      'const worktreeDir = materialWorkspace.locations.workingDirectory',
      'parent: () => opts.scratchParent,',
      'cwd: worktreeDir,',
      'workingDirectory: () => worktreeDir,',
      'environment: () => prepared.env,',
    ],
  },
  // Both end in the one native spawn.
  invocation: {
    at: `${TE_LOCAL}/agentInvocation.ts`,
    says: [
      'const environment = () => input.taskSnapshot?.environment ?? input.plan.env',
      'workingDirectory: input.workingDirectory,',
      'environment,',
    ],
  },
  spawn: {
    at: `${TE_LOCAL}/agentExecutionEffect.ts`,
    order: [
      'const runNative = input.runNative ?? runAgentProcess',
      'const result = await runNative({',
      'cwd: input.workingDirectory(),',
      'env: input.environment(),',
    ],
  },
} satisfies Record<string, PlacedLock>

describe('opencode spawn sites set PWD = cwd in env', () => {
  for (const [rel, cwdExpr] of ENV_PWD_SITES) {
    test(`${rel} sets PWD: ${cwdExpr} in the spawn env block`, () => {
      const src = readFileSync(resolve(import.meta.dir, '..', rel), 'utf-8')

      // The env literal is a `const env: Record<string, string> = { ... }`
      // block. Assert it carries the PWD override pointing at the same
      // expression the Bun.spawn cwd will use, plus the process.env baseline.
      const envBlockRe = /const env: Record<string, string> = \{([\s\S]*?)\n\s*\}/g
      const matches: string[] = []
      let m: RegExpExecArray | null
      while ((m = envBlockRe.exec(src)) !== null) matches.push(m[1]!)
      expect(matches.length).toBeGreaterThan(0)
      const found = matches.some(
        (block) =>
          block.includes(`PWD: ${cwdExpr}`) &&
          block.includes('...(process.env as Record<string, string>)'),
      )
      expect(found).toBe(true)
    })
  }

  // The one directory of a run reaches both the material (which writes PWD) and the executor (which spawns there).
  test('a task agent run and a system agent run keep the directory and the environment in lock-step', () => {
    const read = (path: string) =>
      readFileSync(resolve(import.meta.dir, '..', 'src/modules', path), 'utf-8')
    expect(brokenPlaces(read, HANDOVER)).toEqual([])
    expect(blindClauses(HANDOVER)).toEqual([])
  })

  // RFC-367: the distiller stopped assembling its own spawn. It hands a scratch
  // name to `runSystemAgent`, which owns the worktreeDir → buildSpawn → executor
  // chain (the same one intent / change-narrative / the MCP playground use). So
  // the distiller's PWD contract is now inherited rather than self-asserted, and
  // this file locks BOTH halves: the distiller must not re-grow a spawn of its
  // own, and the primitive it delegates to must keep cwd and env in lock-step.
  test('memoryDistiller.ts delegates its spawn — no self-assembled plan or executor call', () => {
    const src = readFileSync(
      resolve(import.meta.dir, '..', 'src/modules/memory/application/distill/memoryDistiller.ts'),
      'utf-8',
    )
    expect(src).toContain('systemAgents.run({')
    // One scratch for the whole follow-up chain: the name is allocated here and
    // handed to every round, because claude resolves `--resume` against the
    // cwd-slugged project dir (RFC-367 design §3).
    expect(src).toContain('scratchName')
    expect(src).toContain('systemAgents.workspaces.withName(scratchParent, scratchName)')
    const retainedContents = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src/modules/runtime-management/infrastructure/local/systemAgentRetainedContents.ts',
      ),
      'utf-8',
    )
    expect(retainedContents).toContain(
      "const directoryName = namespace === 'intent' ? 'intent-scratch' : 'scratch'",
    )
    expect(retainedContents).toContain(
      'parents.set(selected, join(input.appHome(), directoryName))',
    )
    // Re-growing any of these here would re-open the PWD gap this file exists for.
    expect(src).not.toContain('buildSpawn(')
    expect(src).not.toContain('runAgentProcess(')
    expect(src).not.toContain('Bun.spawn(')
  })

  for (const [rel, cwdExpr, envExpr] of SPAWN_CWD_SITES) {
    test(`${rel} passes cwd: ${cwdExpr} + ${envExpr} into Bun.spawn`, () => {
      // Why: a future refactor that changes the spawn cwd (say to
      // `runDir` or `repoPath`) but forgets to update PWD would silently
      // reintroduce the 1.14.51 stdout break. This grep keeps the Bun.spawn
      // cwd and the passed-in env in lock-step at the source level.
      const src = readFileSync(resolve(import.meta.dir, '..', rel), 'utf-8')
      const spawnBlockRe = /Bun\.spawn\(\{([\s\S]*?)\n\s*\}\)/g
      let m: RegExpExecArray | null
      let asserted = false
      while ((m = spawnBlockRe.exec(src)) !== null) {
        const block = m[1]!
        // Only enforce on the opencode spawn (skips git / tar / etc. blocks).
        if (!block.includes(`cwd: ${cwdExpr}`)) continue
        expect(block).toContain(`env: ${envExpr}`)
        asserted = true
      }
      expect(asserted).toBe(true)
    })
  }
})
