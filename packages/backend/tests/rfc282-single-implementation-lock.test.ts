// RFC-282 A2 (§4.1) — source-level single-implementation lock.
//
// Three families of facts, each with a ratcheted exception ledger:
//   1. every resource-conversion function has exactly ONE definition point and
//      its call sites live inside an explicit whitelist (adding a call site
//      must edit this file — review-visible);
//   2. forbidden token families: runtime wire/config knowledge must not appear
//      outside the driver directories (services/runtime/** until RFC-492 moved them to runtime-management
//      `infrastructure/drivers/**`; and the two C3-pending opencode embed
//      modules), and driver internals must not be laundered back out through
//      `export … from`;
//   3. the RFC282 exception ledgers themselves are STALE-RATCHETED (copied
//      from scripts/depcheck.ts's staleIgnores): an entry that no longer
//      matches fails the suite, so the ledgers can only shrink. Ledger empty =
//      完工判据 1 (proposal §8).
//
// The lock proves its own teeth (RFC-280 实现门 P2-D: a guard that cannot
// catch a violation is not a guard): a sanity block feeds known-bad fixtures
// through the same matchers.

import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

import { RUNTIME_KINDS } from '@/modules/runtime-management/infrastructure/drivers'

const SRC = resolve(import.meta.dir, '..', 'src')

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else if (p.endsWith('.ts') && !p.endsWith('.d.ts')) out.push(p)
  }
  return out
}

const FILES = walk(SRC).map((p) => ({
  rel: relative(SRC, p).replaceAll('\\', '/'),
  text: readFileSync(p, 'utf8'),
}))

/** Strip line comments and block comments so doc references don't trip token
 *  matchers. Keeps string literals intact (naive but sufficient: the tokens we
 *  ban do not appear inside template literals with comment markers). */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')
}

// ---------------------------------------------------------------------------
// 1. conversion functions: one definition, whitelisted call sites
// ---------------------------------------------------------------------------

interface ConversionLock {
  readonly face: string
  readonly fn: string
  /** file that owns the ONE definition */
  readonly definedIn: string
  /** files allowed to CALL it (definition file implicitly allowed) */
  readonly callers: readonly string[]
}

// Call-site whitelists mirror today's wiring; B/C batches shrink them.
const CONVERSION_LOCKS: readonly ConversionLock[] = [
  {
    face: 'mcp-wire-opencode',
    fn: 'renderOpencodeMcpEntry',
    definedIn: 'modules/runtime-management/infrastructure/drivers/agentInjection.ts',
    callers: [],
  },
  {
    face: 'mcp-wire-claude',
    fn: 'renderClaudeMcpServerEntry',
    definedIn: 'modules/runtime-management/infrastructure/drivers/agentInjection.ts',
    callers: [],
  },
  {
    face: 'agent-entry-opencode',
    fn: 'renderOpencodeAgentEntry',
    definedIn: 'modules/runtime-management/infrastructure/drivers/agentInjection.ts',
    callers: [
      'modules/runtime-management/infrastructure/local/opencodeAgentMaterial.ts',
      'modules/runtime-management/infrastructure/drivers/opencode/inlineConfig.ts',
    ],
  },
  {
    face: 'subagent-entries-claude',
    fn: 'renderClaudeSubagentEntries',
    definedIn: 'modules/runtime-management/infrastructure/drivers/agentInjection.ts',
    callers: ['modules/runtime-management/infrastructure/drivers/claudeCode/inject.ts'],
  },
  {
    face: 'skill-staging',
    fn: 'stageSkills',
    definedIn: 'modules/runtime-management/infrastructure/drivers/stageSkills.ts',
    callers: [
      'modules/runtime-management/infrastructure/local/opencodeAgentMaterial.ts',
      'modules/runtime-management/infrastructure/drivers/claudeCode/config.ts',
    ],
  },
  {
    face: 'plugin-spec',
    fn: 'buildPluginSpecArray',
    definedIn: 'modules/runtime-management/infrastructure/drivers/opencode/pluginSpec.ts',
    callers: ['modules/runtime-management/infrastructure/drivers/opencode/inlineConfig.ts'],
  },
  {
    face: 'permission-map-claude',
    fn: 'mapAgentPermissionToClaudeTools',
    definedIn: 'modules/runtime-management/infrastructure/drivers/claudeCode/permissionMap.ts',
    callers: [],
  },
  {
    face: 'boundary-opencode',
    fn: 'composeOpencodeBoundary',
    definedIn: 'modules/runtime-management/infrastructure/drivers/opencode/boundary.ts',
    callers: ['modules/runtime-management/infrastructure/drivers/opencode/inlineConfig.ts'],
  },
  {
    face: 'boundary-claude',
    fn: 'renderClaudeBoundary',
    definedIn: 'modules/runtime-management/infrastructure/drivers/claudeCode/boundary.ts',
    callers: ['modules/runtime-management/infrastructure/drivers/claudeCode/spawn.ts'],
  },
]

describe('RFC-282 A2 — conversion definition points are unique', () => {
  for (const lock of CONVERSION_LOCKS) {
    test(`${lock.face}: '${lock.fn}' defined once, called only from the whitelist`, () => {
      const defRe = new RegExp(`(?:export )?function ${lock.fn}\\(`)
      const defFiles = FILES.filter((f) => defRe.test(f.text)).map((f) => f.rel)
      expect(defFiles).toEqual([lock.definedIn])

      const callRe = new RegExp(`(?<![.\\w])${lock.fn}\\(`)
      const callFiles = FILES.filter(
        (f) => f.rel !== lock.definedIn && callRe.test(stripComments(f.text)),
      ).map((f) => f.rel)
      const allowed = new Set(lock.callers)
      const strays = callFiles.filter((f) => !allowed.has(f))
      expect(strays).toEqual([])
      // 实现门 P3-3 — alias dodge: `import { fn as r }` then `r(...)` beats the
      // bare-call regex. Pin the IMPORT of the symbol too — any module naming
      // this function in an import clause must be a whitelisted caller.
      const importRe = new RegExp(`import[^;]*?[{,\\s]${lock.fn}[\\s,}]`, 's')
      const importFiles = FILES.filter(
        (f) => f.rel !== lock.definedIn && importRe.test(stripComments(f.text)),
      ).map((f) => f.rel)
      const importStrays = importFiles.filter((f) => !allowed.has(f))
      expect(importStrays, `${lock.fn} imported outside the whitelist`).toEqual([])
      // Ratchet the other way too: a whitelist entry that no longer calls it
      // is stale and must be pruned.
      const staleWhitelist = lock.callers.filter((c) => !callFiles.includes(c))
      expect(staleWhitelist).toEqual([])
    })
  }
})

// ---------------------------------------------------------------------------
// 2. forbidden token families outside the driver directories (runtime-management `infrastructure/drivers/**`)
// ---------------------------------------------------------------------------

/** C3-pending modules: the opencode embed production line still lives at src
 *  root; it MOVES wholesale in C3 (its entries here die with that batch). */
// Currently EMPTY — today's non-comment code is already clean; C3 moves the
// embed production line wholesale, so no entries are expected to appear.
const RUNTIME_TOKEN_EXCEPTIONS: readonly string[] = []

/**
 * 允许出现 runtime 方言的**驱动实现**目录。
 *
 * 从驱动注册表派生而不是手抄：新增一个 runtime 驱动时，如果作者忘了在这里开口子，
 * 守卫会立刻红——那是正确的提醒；反过来，如果这里手抄的目录名与实际驱动走散，
 * 守卫会安静地把一个真实驱动当成公共层（或把公共层当成驱动），两种都不会报错。
 */
const RUNTIME_DRIVER_DIRS = RUNTIME_KINDS.map(
  (kind) =>
    `modules/runtime-management/infrastructure/drivers/${kind === 'claude-code' ? 'claudeCode' : kind}/`,
)

// The complete native assembly moved to these exact runtime owner files.
const RUNTIME_LOCAL_MATERIAL_FILES = RUNTIME_KINDS.map(
  (kind) =>
    `modules/runtime-management/infrastructure/local/${kind === 'claude-code' ? 'claude' : kind}AgentMaterial.ts`,
)

const FORBIDDEN_TOKENS = ['OPENCODE_CONFIG_CONTENT', '--mcp-config', '.claude/'] as const

describe('RFC-282 A2 — runtime wire knowledge stays inside the fence', () => {
  test('forbidden tokens appear only in the driver directories (+ C3-pending exceptions)', () => {
    const offenders: string[] = []
    /** RFC-317 T33 —— 正向控制：证明公共层**真的**进了扫描面（见下方断言）。 */
    const scannedRuntimeCommons: string[] = []
    for (const f of FILES) {
      // RFC-317 T33（RT-03）—— 豁免只覆盖**驱动实现**，不覆盖它们共用的中立内核。
      //
      // 原判据是 `startsWith('services/runtime/')`：它把「在 services/runtime/ 下」
      // 当成了「是一个驱动」的同义词。但那个目录是**混合区**——两个驱动子目录，外加
      // 每个驱动都会调用的中立公共层（stageSkills / spawnCtx / head / selfCheck /
      // types / injectionIdentity / index）。于是 runtime 方言破坏力最大的那一块
      // ——两个驱动共同调用的共享内核——恰恰是唯一没有任何守卫看过的地方。
      if (RUNTIME_DRIVER_DIRS.some((dir) => f.rel.startsWith(dir))) continue
      if (RUNTIME_LOCAL_MATERIAL_FILES.includes(f.rel)) continue
      if (f.rel.startsWith('modules/runtime-management/infrastructure/drivers/'))
        scannedRuntimeCommons.push(f.rel)
      if (RUNTIME_TOKEN_EXCEPTIONS.includes(f.rel)) continue
      const code = stripComments(f.text)
      for (const token of FORBIDDEN_TOKENS) {
        if (code.includes(token)) offenders.push(`${f.rel} :: ${token}`)
      }
    }
    // RFC-317 T33 —— 见 rfc143 同名断言：少了它，把豁免放宽回整目录后一切照绿。
    expect(
      scannedRuntimeCommons.length,
      '驱动一族（RFC-492 后在 runtime-management 的 infrastructure/drivers）下的中立公共层一个都没进扫描面——豁免又变回整目录了',
    ).toBeGreaterThanOrEqual(5)
    expect(offenders).toEqual([])
  })

  test('C3-pending exceptions are live (stale ratchet)', () => {
    // Empty ledger short-circuits; the loop is the ratchet for future entries.
    for (const rel of RUNTIME_TOKEN_EXCEPTIONS) {
      const f = FILES.find((x) => x.rel === rel)
      expect(f, `${rel} vanished — prune the exception`).toBeDefined()
      const code = stripComments(f!.text)
      expect(
        FORBIDDEN_TOKENS.some((t) => code.includes(t)),
        `${rel} no longer carries a forbidden token — prune the exception`,
      ).toBe(true)
    }
  })
})

// ---------------------------------------------------------------------------
// 3. re-export laundering + ESLint exception ledger (three-tuple + ratchet)
// ---------------------------------------------------------------------------

const REEXPORT_RE =
  // RFC-492: the driver directories moved from services/runtime to runtime-management `infrastructure/drivers`.
  /^export\s+(?:\{[^}]*\}|\*)\s+from\s+['"][^'"]*(?:runtime|drivers)\/(?:opencode|claudeCode)\/[^'"]*['"]/m

/** (file, next-line import text) tuples allowed to carry an eslint-disable for
 *  no-restricted-imports. Owning batch in the comment at the site. Ledger
 *  empty = 完工判据 1. */
// E1b：清单已归零（完工判据 1）。棘轮保持——任何新 disable 都必须先登记在这。
const RFC282_IMPORT_EXCEPTIONS: readonly { file: string; importText: string }[] = []

describe('RFC-282 A2 — re-export laundering & the import-exception ledger', () => {
  test('no NEW export-from of driver internals outside the ledger', () => {
    const ledgeredReexports = new Set(
      RFC282_IMPORT_EXCEPTIONS.filter((e) => e.importText.startsWith('export')).map(
        (e) => `${e.file}::${e.importText}`,
      ),
    )
    const offenders: string[] = []
    for (const f of FILES) {
      if (f.rel.startsWith('modules/runtime-management/infrastructure/drivers/')) continue
      for (const line of stripComments(f.text).split('\n')) {
        if (REEXPORT_RE.test(line) && !ledgeredReexports.has(`${f.rel}::${line.trim()}`)) {
          offenders.push(`${f.rel} :: ${line.trim()}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })

  test('every eslint-disable of no-restricted-imports is in the ledger (and vice versa — stale ratchet)', () => {
    const found: { file: string; importText: string }[] = []
    for (const f of FILES) {
      const lines = f.text.split('\n')
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]!.includes('eslint-disable-next-line no-restricted-imports')) {
          found.push({ file: f.rel, importText: (lines[i + 1] ?? '').trim() })
        }
      }
    }
    const foundKeys = new Set(found.map((e) => `${e.file}::${e.importText}`))
    const ledgerKeys = new Set(RFC282_IMPORT_EXCEPTIONS.map((e) => `${e.file}::${e.importText}`))
    const unledgered = [...foundKeys].filter((k) => !ledgerKeys.has(k))
    const stale = [...ledgerKeys].filter((k) => !foundKeys.has(k))
    expect(unledgered).toEqual([]) // new exception without a ledger entry
    expect(stale).toEqual([]) // ledger entry whose site was fixed — prune it
  })
})

// ---------------------------------------------------------------------------
// 4. inline-duplicate ledger (RFC282_DEFINITION_EXCEPTIONS) — counted, ratcheted
// ---------------------------------------------------------------------------

interface DuplicateEntry {
  readonly what: string
  readonly owning: string
  readonly signature: RegExp
  /** files expected to carry the duplicate today; convergence shrinks this */
  readonly sites: readonly { file: string; count: number }[]
}

export const RFC282_DEFINITION_EXCEPTIONS: readonly DuplicateEntry[] = [
  // B4 CONVERGED (2026-08-12): memory weave → agentInjection.weaveMemoryBlock;
  // mcp-config write → ONE claude helper; plugin filter → declarePlugins /
  // selectShippedPlugins; managed predicate → managedSkillsOf. The pinned
  // counts below now lock the SINGLE remaining spelling of each.
  {
    what: 'memory weave — drivers must use weaveMemoryBlock (no inline template)',
    owning: 'B4',
    signature: /\$\{ctx\.injectedMemoryBlock\}/,
    sites: [],
  },
  {
    what: 'claude mcp-config write — the ONE helper',
    owning: 'B4',
    signature: /= join\([^)]+, 'mcp-config\.json'\)/,
    sites: [
      { file: 'modules/runtime-management/infrastructure/local/claudeAgentMaterial.ts', count: 1 },
    ],
  },
  {
    what: 'plugin enabled filter — declarePlugins + selectShippedPlugins only',
    owning: 'B4',
    signature: /\((?:p|plugin)\) => (?:p|plugin)\.enabled !== false|if \(p\.enabled === false\)/,
    sites: [
      { file: 'modules/runtime-management/infrastructure/drivers/agentInjection.ts', count: 1 },
      {
        file: 'modules/runtime-management/infrastructure/drivers/opencode/pluginSpec.ts',
        count: 1,
      },
    ],
  },
  {
    // RFC-491: `managedSkillsOf` moved to shared (`declaredInjection.ts`, checked below); the backend keeps only the boot gate.
    what: "managed-skill predicate — managedSkillsOf (+ skillBootVerify's distinct boot gate)",
    owning: 'B4',
    signature: /sourceKind === 'managed'/,
    sites: [
      {
        file: 'modules/resource-catalog/infrastructure/legacy/skillBootVerify.ts',
        count: 1,
      },
    ],
  },
]

describe('RFC-282 A2 — inline-duplicate ledger (counts pinned, both directions)', () => {
  for (const entry of RFC282_DEFINITION_EXCEPTIONS) {
    test(`${entry.what} [→ ${entry.owning}]`, () => {
      const expected = new Map(entry.sites.map((s) => [s.file, s.count]))
      for (const f of FILES) {
        const code = stripComments(f.text)
        const hits = code.split('\n').filter((l) => entry.signature.test(l)).length
        const want = expected.get(f.rel) ?? 0
        expect(
          hits,
          `${f.rel}: '${String(entry.signature)}' hit ${hits}×, ledger says ${want}× — ` +
            (hits > want ? 'a NEW duplicate crept in' : 'convergence happened: shrink the ledger'),
        ).toBe(want)
      }
    })
  }
})

// RFC-491: the managed-skill predicate's single spelling moved with the declared-manifest builders into shared.
test('the managed-skill predicate is spelled once in shared (managedSkillsOf)', () => {
  const shared = stripComments(
    readFileSync(resolve(SRC, '..', '..', 'shared', 'src', 'declaredInjection.ts'), 'utf8'),
  )
  expect(shared.split('\n').filter((line) => /sourceKind === 'managed'/.test(line))).toHaveLength(1)
  expect(shared).toContain('export function managedSkillsOf<')
})

// ---------------------------------------------------------------------------
// 4b. B3 — the disabled-plugin error code has ONE spelling site
// ---------------------------------------------------------------------------

describe('RFC-282 B3 — plugin-disabled code is single-sourced', () => {
  // RFC-477: the declaration moved with the disabled-resource policy into resource-catalog's domain.
  test("the 'plugin-disabled' literal exists only at the Resource Catalog declaration site", () => {
    // RFC-569: the declaration site spells the literal twice on adjacent lines — the code's named type and the constant
    // annotated with it (so contracts name the type without `typeof`); the annotation makes the compiler tie the two.
    const allowed = new Map([['modules/resource-catalog/domain/disabledResourcePolicy.ts', 2]])
    for (const f of FILES) {
      const hits = stripComments(f.text).split("'plugin-disabled'").length - 1
      expect(
        hits,
        `${f.rel}: 'plugin-disabled' literal ${hits}×, allowed ${allowed.get(f.rel) ?? 0}× — emitters must import PLUGIN_DISABLED_ERROR_CODE`,
      ).toBe(allowed.get(f.rel) ?? 0)
    }
  })
})

// ---------------------------------------------------------------------------
// 5. the lock's own teeth (sanity — RFC-280 实现门 P2-D)
// ---------------------------------------------------------------------------

describe('RFC-282 A2 — sanity: the matchers actually catch violations', () => {
  test('the walk sees a real codebase', () => {
    expect(FILES.length).toBeGreaterThan(200)
  })

  test('a smuggled forbidden token would be caught', () => {
    const fixture = 'const env = { OPENCODE_CONFIG_CONTENT: JSON.stringify(cfg) }'
    expect(FORBIDDEN_TOKENS.some((t) => stripComments(fixture).includes(t))).toBe(true)
  })

  test('a commented-out token is NOT flagged (comment stripping works)', () => {
    const fixture = '// mentions OPENCODE_CONFIG_CONTENT in prose only\nconst x = 1\n'
    expect(FORBIDDEN_TOKENS.some((t) => stripComments(fixture).includes(t))).toBe(false)
  })

  test('a smuggled re-export would be caught', () => {
    expect(REEXPORT_RE.test("export { x } from './runtime/opencode/spawn'")).toBe(true)
    expect(REEXPORT_RE.test("export * from '../runtime/claudeCode/events'")).toBe(true)
    expect(REEXPORT_RE.test("export { x } from '../drivers/opencode/spawn'")).toBe(true)
    expect(REEXPORT_RE.test("import { x } from './runtime/opencode/spawn'")).toBe(false)
  })

  test('a second definition of a locked conversion would be caught', () => {
    const defRe = /(?:export )?function renderOpencodeMcpEntry\(/
    expect(defRe.test('export function renderOpencodeMcpEntry(m: Mcp) {')).toBe(true)
  })
})
