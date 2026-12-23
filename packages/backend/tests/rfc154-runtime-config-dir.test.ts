import {
  nodeRunFixture,
  patchNodeRunFixture,
  readNodeRunFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { readTaskAgentSources } from './helpers/taskAgentSource'
// RFC-154 — per-runtime config-dir injection configurability. Locks in:
//   (1) validateConfigDirName / validateConfigDirEnv — path-traversal +
//       reserved-spawn-env rejection (Codex design-gate P1/P3);
//   (2) resolve: NULL columns → protocol default; row overrides win; empty
//       strings fold to default; CRUD round-trip through migration 0079 columns;
//   (3) freeze survival (Codex design-gate P1): the configDir frozen at first
//       dispatch survives a later edit of the mutable runtimes row — resume /
//       frozenRuntimeOfSession read the snapshot; legacy runtime_params_json
//       (no __configDir key) reads back as the protocol default;
//   (4) spawn: OpenCode custom env/name land in its run config; Claude keeps the
//       inherited user config/auth env and uses the frozen name for an ephemeral
//       worktree project-config skill projection (RFC-276 natural runtime);
//   (5) the runner-preamble redundancy fix: claude business spawns create no
//       `.opencode` dir (pre-RFC-154 the runtime-blind preamble staged skills
//       into `.opencode` even for claude — a dead copy);
//   (6) stageSkills: empty list still creates `<configDir>/skills` (opencode
//       1.17+ writes a .gitignore into the config dir on startup and exits 1
//       when it is missing — see runtime-smoke.test.ts), managed→copy,
//       project→skip, strict vs bestEffort failure modes (RFC-178: managed-only);
//   (7) source guard: the config-dir literals stay confined to the shared
//       DEFAULT_CONFIG_DIR_PROFILE single source (+ the two homedir fallbacks
//       that reference the REAL ~/.claude, not our per-run dir).

import { describe, expect, test } from 'bun:test'
import { canonicalBinaryPath } from './fixtures/platformPaths'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ulid } from 'ulid'
import { DEFAULT_CONFIG_DIR_PROFILE, RESERVED_SPAWN_ENV } from '@agent-workflow/shared'
import type { Agent } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { frozenRuntimeOfSession, resolveFrozenRuntime } from './helpers/nodeRunRuntime'
import {
  createRuntime,
  defaultConfigDirProfile,
  resolveRuntimeByName,
  seedBuiltinRuntimes,
  updateRuntime,
  validateConfigDirEnv,
  validateConfigDirName,
} from './helpers/runtimeRegistryApplication'
import { runtimeRegistryPersistence } from './helpers/runtimeRegistryPersistence'
import type { BusinessNodeSpawnContext } from '../src/modules/runtime-management/infrastructure/drivers/types'
import { stageSkills } from '../src/modules/runtime-management/infrastructure/drivers/stageSkills'
import { createLogger } from '../src/platform/logging/logger'
import { assembleOpencodeBusinessSpawn } from '../src/modules/runtime-management/infrastructure/local/opencodeAgentMaterial'
import { assembleClaudeBusinessSpawn } from '../src/modules/runtime-management/infrastructure/local/claudeAgentMaterial'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

const log = createLogger('rfc154-test')

// --- (1) validators ----------------------------------------------------------

describe('RFC-154 validateConfigDirName', () => {
  test('accepts a leaf name; trims; empty/null → null (unset)', () => {
    expect(validateConfigDirName('.mycode')).toBe('.mycode')
    expect(validateConfigDirName('  cfg  ')).toBe('cfg')
    expect(validateConfigDirName('')).toBeNull()
    expect(validateConfigDirName('   ')).toBeNull()
    expect(validateConfigDirName(null)).toBeNull()
    expect(validateConfigDirName(undefined)).toBeNull()
  })

  test('rejects separators, traversal, "." and NUL', () => {
    for (const bad of ['../x', 'a/b', '/abs', 'a\\b', '.', '..', 'a\0b']) {
      expect(() => validateConfigDirName(bad)).toThrow()
    }
  })
})

describe('RFC-154 validateConfigDirEnv', () => {
  test('accepts legal env names; empty/null → null (unset)', () => {
    expect(validateConfigDirEnv('MYCODE_CONFIG_DIR')).toBe('MYCODE_CONFIG_DIR')
    expect(validateConfigDirEnv('_x9')).toBe('_x9')
    expect(validateConfigDirEnv('')).toBeNull()
    expect(validateConfigDirEnv(null)).toBeNull()
  })

  test('rejects illegal names', () => {
    for (const bad of ['9BAD', 'A B', 'A=B', 'A-B', 'ü']) {
      expect(() => validateConfigDirEnv(bad)).toThrow()
    }
  })

  test('rejects every platform-reserved spawn key (Codex P1)', () => {
    // Full sweep so a future RESERVED_SPAWN_ENV addition is covered automatically.
    for (const reserved of RESERVED_SPAWN_ENV) {
      expect(() => validateConfigDirEnv(reserved)).toThrow(/reserved/)
    }
    // The agent-definition channel is the load-bearing one — assert it by name.
    expect(() => validateConfigDirEnv('OPENCODE_CONFIG_CONTENT')).toThrow()
    // RFC-223 PR-6 scrubs this post-inline override from managed children.
    expect(() => validateConfigDirEnv('OPENCODE_PERMISSION')).toThrow()
  })

  test("the OTHER protocol's default config-dir env is deliberately NOT reserved", () => {
    expect(validateConfigDirEnv('OPENCODE_CONFIG_DIR')).toBe('OPENCODE_CONFIG_DIR')
    expect(validateConfigDirEnv('CLAUDE_CONFIG_DIR')).toBe('CLAUDE_CONFIG_DIR')
  })
})

// --- (2) resolve + CRUD round-trip (exercises migration 0079 columns) --------

describeEachProvider('RFC-154 resolve — NULL → protocol default, overrides win', (harness) => {
  test('defaultConfigDirProfile matches the shared single source per kind', () => {
    expect(defaultConfigDirProfile('opencode')).toEqual(DEFAULT_CONFIG_DIR_PROFILE.opencode)
    expect(defaultConfigDirProfile('claude-code')).toEqual(
      DEFAULT_CONFIG_DIR_PROFILE['claude-code'],
    )
  })

  test('seeded built-ins resolve to the protocol default', async () => {
    const db = harness.db
    await seedBuiltinRuntimes(runtimeRegistryPersistence(db))
    const oc = await resolveRuntimeByName(runtimeRegistryPersistence(db), 'opencode')
    expect(oc.configDir).toEqual({ env: 'OPENCODE_CONFIG_DIR', name: '.opencode' })
    const cc = await resolveRuntimeByName(runtimeRegistryPersistence(db), 'claude-code')
    expect(cc.configDir).toEqual({ env: 'CLAUDE_CONFIG_DIR', name: '.claude' })
    // Unseeded-name + unknown-name fallbacks carry the default too.
    const db2 = harness.db
    expect(
      (await resolveRuntimeByName(runtimeRegistryPersistence(db2), 'claude-code')).configDir.env,
    ).toBe('CLAUDE_CONFIG_DIR')
    expect(
      (await resolveRuntimeByName(runtimeRegistryPersistence(db2), 'no-such')).configDir.env,
    ).toBe('OPENCODE_CONFIG_DIR')
  })

  test('custom row: create → resolve overrides; update → clears back to default', async () => {
    const db = harness.db
    await seedBuiltinRuntimes(runtimeRegistryPersistence(db))
    await createRuntime(runtimeRegistryPersistence(db), {
      name: 'myfork',
      protocol: 'opencode',
      binaryPath: canonicalBinaryPath('myfork'),
      configDirEnv: 'MYFORK_CONFIG_DIR',
      configDirName: '.myfork',
    })
    const r = await resolveRuntimeByName(runtimeRegistryPersistence(db), 'myfork')
    expect(r.configDir).toEqual({ env: 'MYFORK_CONFIG_DIR', name: '.myfork' })
    // Partial override: only the env customized → name stays default.
    await updateRuntime(runtimeRegistryPersistence(db), 'myfork', { configDirName: null })
    expect(
      (await resolveRuntimeByName(runtimeRegistryPersistence(db), 'myfork')).configDir,
    ).toEqual({
      env: 'MYFORK_CONFIG_DIR',
      name: '.opencode',
    })
    // Empty string on update folds to NULL (unset).
    await updateRuntime(runtimeRegistryPersistence(db), 'myfork', { configDirEnv: '' })
    expect(
      (await resolveRuntimeByName(runtimeRegistryPersistence(db), 'myfork')).configDir,
    ).toEqual(DEFAULT_CONFIG_DIR_PROFILE.opencode)
  })

  test('create/update reject invalid values (service-level, not just the route)', async () => {
    const db = harness.db
    await seedBuiltinRuntimes(runtimeRegistryPersistence(db))
    await expect(
      createRuntime(runtimeRegistryPersistence(db), {
        name: 'bad1',
        protocol: 'opencode',
        configDirName: '../evil',
      }),
    ).rejects.toThrow()
    await expect(
      createRuntime(runtimeRegistryPersistence(db), {
        name: 'bad2',
        protocol: 'opencode',
        configDirEnv: 'PWD',
      }),
    ).rejects.toThrow()
    await createRuntime(runtimeRegistryPersistence(db), { name: 'ok', protocol: 'opencode' })
    await expect(
      updateRuntime(runtimeRegistryPersistence(db), 'ok', {
        configDirEnv: 'OPENCODE_CONFIG_CONTENT',
      }),
    ).rejects.toThrow()
  })
})

// --- (3) freeze survival (Codex P1) -------------------------------------------

async function seedRun(db: PersistenceDb): Promise<string> {
  const workflowId = ulid()
  const taskId = ulid()
  await workflowFixture(db, {
    id: workflowId,
    name: 'wf',
    definition: '{}',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  await taskFixture(db, {
    id: taskId,
    name: 't',
    workflowId,
    workflowSnapshot: '{}',
    repoPath: '/r',
    worktreePath: '/w',
    baseBranch: 'main',
    branch: 'b',
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
  })
  const id = ulid()
  await nodeRunFixture(db, { id, taskId, nodeId: 'n1', status: 'pending' })
  return id
}

describeEachProvider('RFC-154 freeze — configDir rides the runtime snapshot', (harness) => {
  test('frozen at first dispatch; a later row edit does NOT re-route resume', async () => {
    const db = harness.db
    await seedBuiltinRuntimes(runtimeRegistryPersistence(db))
    await createRuntime(runtimeRegistryPersistence(db), {
      name: 'myfork',
      protocol: 'opencode',
      configDirEnv: 'MYFORK_CONFIG_DIR',
      configDirName: '.myfork',
    })
    const id = await seedRun(db)
    const first = await resolveFrozenRuntime(db, id, 'myfork', null)
    expect(first.configDir).toEqual({ env: 'MYFORK_CONFIG_DIR', name: '.myfork' })
    // Mutate the registry row — the frozen snapshot must not follow.
    await updateRuntime(runtimeRegistryPersistence(db), 'myfork', {
      configDirEnv: 'CHANGED_DIR',
      configDirName: '.changed',
    })
    const resumed = await resolveFrozenRuntime(db, id, 'myfork', null)
    expect(resumed.configDir).toEqual({ env: 'MYFORK_CONFIG_DIR', name: '.myfork' })
  })

  test('frozenRuntimeOfSession returns the frozen configDir', async () => {
    const db = harness.db
    await seedBuiltinRuntimes(runtimeRegistryPersistence(db))
    await createRuntime(runtimeRegistryPersistence(db), {
      name: 'myfork',
      protocol: 'claude-code',
      configDirEnv: 'MYFORK_CONFIG_DIR',
      configDirName: '.myfork',
    })
    const id = await seedRun(db)
    await resolveFrozenRuntime(db, id, 'myfork', null)
    await patchNodeRunFixture(db, { id }, { opencodeSessionId: 'ses_x' })
    const frozen = await frozenRuntimeOfSession(db, 'ses_x')
    expect(frozen?.configDir).toEqual({ env: 'MYFORK_CONFIG_DIR', name: '.myfork' })
  })

  test('legacy runtime_params_json (no __configDir) reads back as protocol default', async () => {
    const db = harness.db
    const id = await seedRun(db)
    // Hand-freeze a pre-RFC-154 shape: params only, no __configDir key.
    await patchNodeRunFixture(
      db,
      { id },
      {
        runtime: 'claude-code',
        runtimeParamsJson: JSON.stringify({ model: 'opus' }),
      },
    )
    const r = await resolveFrozenRuntime(db, id, null, null)
    expect(r.params.model).toBe('opus')
    expect(r.configDir).toEqual(DEFAULT_CONFIG_DIR_PROFILE['claude-code'])
  })

  test('params whitelist keeps __configDir out of RuntimeProfile', async () => {
    const db = harness.db
    await seedBuiltinRuntimes(runtimeRegistryPersistence(db))
    const id = await seedRun(db)
    const frozen = await resolveFrozenRuntime(db, id, 'opencode', null)
    expect('__configDir' in frozen.params).toBe(false)
    // The persisted JSON carries both faces.
    const row = (
      await readNodeRunFixtures(db, { id }).then((rows) =>
        rows.map((row) => ({ json: row.runtimeParamsJson })),
      )
    )[0]
    const parsed = JSON.parse(row?.json ?? '{}') as Record<string, unknown>
    expect(parsed.__configDir).toEqual(DEFAULT_CONFIG_DIR_PROFILE.opencode)
  })
})

// --- (4)+(5) spawn: custom env/name in both drivers; no `.opencode` for claude --

function mkAgent(name: string): Agent {
  return {
    id: 'a-' + name,
    name,
    description: 'd',
    bodyMd: '## body',
    outputs: [],
    permission: {},
    skills: [],
    mcps: [],
    plugins: [],
    dependsOn: [],
    runtime: null,
    schemaVersion: 1,
    createdAt: 0,
    updatedAt: 0,
  } as unknown as Agent
}

function mkSpawnCtx(
  runRoot: string,
  overrides: Partial<BusinessNodeSpawnContext>,
): BusinessNodeSpawnContext {
  const worktreePath = join(runRoot, 'worktree')
  mkdirSync(worktreePath, { recursive: true })
  return {
    agent: mkAgent('root-agent'),
    prompt: 'P',
    injectedMemoryBlock: null,
    dependents: [],
    mcps: [],
    plugins: [],
    resolvedParamsByAgent: new Map(),
    skills: [],
    worktreePath,
    taskMounts: [worktreePath],
    runRoot,
    configDir: DEFAULT_CONFIG_DIR_PROFILE.opencode,
    freshAgentRun: false,
    nodeRunId: 'nr-1',
    log,
    ...overrides,
  }
}

describe('RFC-154 spawn — frozen config-dir profile lands in the runtime-native projection', () => {
  test('opencode: custom env/name → FOO_DIR set, OPENCODE_CONFIG_DIR absent, skills under .foo', async () => {
    const runRoot = mkdtempSync(join(tmpdir(), 'aw-rfc154-oc-'))
    // Codex impl-gate P2: even when the DAEMON's own environment carries the
    // protocol default key, a custom-env spawn must scrub it — otherwise the
    // child sees BOTH keys and a fork that still consults the default one lands
    // in a stale dir. (Without the poison this assertion passes vacuously.)
    const prevEnv = process.env.OPENCODE_CONFIG_DIR
    scopedEnv.set('OPENCODE_CONFIG_DIR', '/stale/daemon/value')
    try {
      const ctx = mkSpawnCtx(runRoot, {
        opencodeCmd: ['oc'],
        configDir: { env: 'FOO_DIR', name: '.foo' },
      })
      const plan = await assembleOpencodeBusinessSpawn(ctx)
      expect(plan.env.FOO_DIR).toBe(join(runRoot, '.foo'))
      // The default key must NOT be set alongside the custom one (a fork reading
      // FOO_DIR would work, but a stale OPENCODE_CONFIG_DIR would mislead stock
      // binaries and debuggers about where the config lives).
      expect(plan.env.OPENCODE_CONFIG_DIR).toBeUndefined()
      expect(existsSync(join(runRoot, '.foo', 'skills'))).toBe(true)
      expect(existsSync(join(runRoot, '.opencode'))).toBe(false)
    } finally {
      if (prevEnv === undefined) scopedEnv.unset('OPENCODE_CONFIG_DIR')
      else scopedEnv.set('OPENCODE_CONFIG_DIR', prevEnv)
      rmSync(runRoot, { recursive: true, force: true })
    }
  })

  test('opencode: default profile stays byte-identical (golden anchor)', async () => {
    const runRoot = mkdtempSync(join(tmpdir(), 'aw-rfc154-oc2-'))
    try {
      const ctx = mkSpawnCtx(runRoot, { opencodeCmd: ['oc'] })
      const plan = await assembleOpencodeBusinessSpawn(ctx)
      expect(plan.env.OPENCODE_CONFIG_DIR).toBe(join(runRoot, '.opencode'))
      expect(existsSync(join(runRoot, '.opencode', 'skills'))).toBe(true)
    } finally {
      rmSync(runRoot, { recursive: true, force: true })
    }
  })

  test('claude: custom name → worktree .bar skills while inherited auth config remains untouched', async () => {
    const runRoot = mkdtempSync(join(tmpdir(), 'aw-rfc154-cc-'))
    const skillSource = join(runRoot, 'skill-source')
    mkdirSync(skillSource, { recursive: true })
    writeFileSync(join(skillSource, 'SKILL.md'), 'managed')
    // Natural Claude must preserve the operator's real config/auth root. The
    // runtime row's custom env name is not redirected to a fresh directory;
    // configDir.name instead selects the project discovery path in the worktree.
    const prevEnv = process.env.CLAUDE_CONFIG_DIR
    const prevCustomEnv = process.env.BAR_DIR
    scopedEnv.set('CLAUDE_CONFIG_DIR', '/stale/daemon/value')
    scopedEnv.unset('BAR_DIR')
    try {
      const ctx = mkSpawnCtx(runRoot, {
        runtimeCmd: ['cc'],
        configDir: { env: 'BAR_DIR', name: '.bar' },
        skills: [{ name: 'managed', sourceKind: 'managed', sourcePath: skillSource }],
      })
      const plan = await assembleClaudeBusinessSpawn(ctx)
      expect(plan.env.BAR_DIR).toBeUndefined()
      expect(plan.env.CLAUDE_CONFIG_DIR).toBe('/stale/daemon/value')
      const projected = join(ctx.worktreePath, '.bar', 'skills', 'managed', 'SKILL.md')
      expect(readFileSync(projected, 'utf8')).toBe('managed')
      // Regression lock (RFC-154): pre-154 the runner's runtime-blind preamble
      // created `.opencode` for EVERY run incl. claude — a dead copy the claude
      // binary never read. Locks the runner-preamble removal.
      expect(existsSync(join(runRoot, '.opencode'))).toBe(false)
      await plan.cleanup?.()
      expect(existsSync(projected)).toBe(false)
    } finally {
      if (prevEnv === undefined) scopedEnv.unset('CLAUDE_CONFIG_DIR')
      else scopedEnv.set('CLAUDE_CONFIG_DIR', prevEnv)
      if (prevCustomEnv === undefined) scopedEnv.unset('BAR_DIR')
      else scopedEnv.set('BAR_DIR', prevCustomEnv)
      rmSync(runRoot, { recursive: true, force: true })
    }
  })

  test('claude: default profile → worktree .claude projection without setting CLAUDE_CONFIG_DIR', async () => {
    const runRoot = mkdtempSync(join(tmpdir(), 'aw-rfc154-cc2-'))
    const skillSource = join(runRoot, 'skill-source')
    mkdirSync(skillSource, { recursive: true })
    writeFileSync(join(skillSource, 'SKILL.md'), 'managed')
    const prevEnv = process.env.CLAUDE_CONFIG_DIR
    scopedEnv.unset('CLAUDE_CONFIG_DIR')
    try {
      const ctx = mkSpawnCtx(runRoot, {
        runtimeCmd: ['cc'],
        configDir: DEFAULT_CONFIG_DIR_PROFILE['claude-code'],
        skills: [{ name: 'managed', sourceKind: 'managed', sourcePath: skillSource }],
      })
      const plan = await assembleClaudeBusinessSpawn(ctx)
      expect(plan.env.CLAUDE_CONFIG_DIR).toBeUndefined()
      const projected = join(ctx.worktreePath, '.claude', 'skills', 'managed', 'SKILL.md')
      expect(readFileSync(projected, 'utf8')).toBe('managed')
      await plan.cleanup?.()
      expect(existsSync(projected)).toBe(false)
    } finally {
      if (prevEnv === undefined) scopedEnv.unset('CLAUDE_CONFIG_DIR')
      else scopedEnv.set('CLAUDE_CONFIG_DIR', prevEnv)
      rmSync(runRoot, { recursive: true, force: true })
    }
  })
})

// --- (6) stageSkills ----------------------------------------------------------

describe('RFC-154 stageSkills', () => {
  test('empty list still creates <configDir>/skills (opencode pre-spawn contract)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc154-st-'))
    try {
      stageSkills(join(dir, 'cfg'), [], log)
      expect(existsSync(join(dir, 'cfg', 'skills'))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('managed → copy, project → skip, missing sourcePath → skip+warn', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc154-st2-'))
    try {
      const managedSrc = join(dir, 'managed-src')
      mkdirSync(managedSrc, { recursive: true })
      writeFileSync(join(managedSrc, 'SKILL.md'), 'managed')
      const cfg = join(dir, 'cfg')
      stageSkills(
        cfg,
        [
          { name: 'm', sourceKind: 'managed', sourcePath: managedSrc },
          { name: 'p', sourceKind: 'project', sourcePath: '/never' },
          { name: 'x', sourceKind: 'managed' }, // missing sourcePath
        ],
        log,
      )
      expect(readFileSync(join(cfg, 'skills', 'm', 'SKILL.md'), 'utf8')).toBe('managed')
      expect(existsSync(join(cfg, 'skills', 'p'))).toBe(false)
      expect(existsSync(join(cfg, 'skills', 'x'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('strict mode throws on a staging error; bestEffort logs and continues', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc154-st3-'))
    try {
      const cfg = join(dir, 'cfg')
      // A managed skill whose sourcePath does not exist → cpSync throws.
      const broken = [{ name: 'b', sourceKind: 'managed' as const, sourcePath: join(dir, 'nope') }]
      expect(() => stageSkills(cfg, broken, log)).toThrow()
      expect(() => stageSkills(cfg, broken, log, { bestEffort: true })).not.toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// --- (7) source guards ---------------------------------------------------------

describe('RFC-154 source guards — config-dir literals confined to the single source', () => {
  const BACKEND_SRC = resolve(import.meta.dir, '../src')

  test('runner.ts no longer hardcodes the .opencode preamble', () => {
    const src = readTaskAgentSources()
    expect(src).not.toContain("join(runRoot, '.opencode')")
    expect(src).not.toContain('prepareSkills(')
  })

  test('drivers/spawn modules carry no quoted config-dir literals (import the shared profile instead)', () => {
    // The homedir fallbacks reference the REAL ~/.claude (vanilla claude's home
    // dir — semantically NOT our per-run profile) and stay literal by design:
    //   claudeCode/sessionCapture.ts (transcript fallback)
    //   claudeCode/config.ts (credentials bridge source)
    const files = [
      // RFC-454: the `services/runner` re-export is gone; the runner body is task-execution's native agent run.
      // RFC-491: that compatibility run (contract tests only) moved to tests/helpers.
      '../tests/helpers/nativeTaskAgentRun.ts',
      'modules/runtime-management/infrastructure/drivers/opencode/driver.ts',
      'modules/runtime-management/infrastructure/drivers/opencode/spawn.ts',
      'modules/runtime-management/infrastructure/drivers/claudeCode/driver.ts',
      'modules/runtime-management/infrastructure/drivers/claudeCode/spawn.ts',
      'modules/runtime-management/infrastructure/drivers/stageSkills.ts',
      'modules/runtime-management/infrastructure/local/opencodeAgentMaterial.ts',
      'modules/runtime-management/infrastructure/local/claudeAgentMaterial.ts',
    ]
    for (const f of files) {
      const src = readFileSync(join(BACKEND_SRC, f), 'utf8')
      const code = src
        .split('\n')
        .filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
        .join('\n')
      expect(code).not.toContain("'OPENCODE_CONFIG_DIR'")
      expect(code).not.toContain("'CLAUDE_CONFIG_DIR'")
      expect(code).not.toContain("'.opencode'")
      expect(code).not.toContain("'.claude'")
    }
  })
})
