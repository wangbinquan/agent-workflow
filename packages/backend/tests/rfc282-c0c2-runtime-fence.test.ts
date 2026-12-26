// RFC-282 C0+C2 — runtime-fence hardening locks.
//
// C0: the runner's re-export laundering channel is GONE — `import {x} from
//     '@/services/runner'` can no longer hand out opencode internals that the
//     importer-side ESLint rule cannot see; ProbeOpts has one definition
//     (runtime/types), util/opencode only re-exports it (until C3 moves it).
// C2: runtime dispatch is capability-driven — the `readInventory !==
//     undefined` proxy (an if-opencode-else-claude in disguise; a third
//     runtime silently fell into the claude branch) is gone from both
//     consumers, and an unknown runtime kind THROWS on execution paths while
//     read/display paths degrade per-row (决策 13 v2 / 设计门 P2-1).
//     The P2-E followup guard survives: observationRequiresFreshRun comes
//     FIRST, so an opencode followup still records NO verification row.

import { readTaskAgentSources } from './helpers/taskAgentSource'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  getRuntimeDriver,
  tryGetRuntimeDriver,
} from '../src/modules/runtime-management/infrastructure/drivers'
import type { RuntimeKind } from '../src/modules/runtime-management/public/types'

const SRC = resolve(import.meta.dir, '..', 'src')
const read = (rel: string): string => readFileSync(resolve(SRC, rel), 'utf8')

describe('RFC-282 C0 — laundering channel closed', () => {
  test('ProbeOpts has ONE definition (runtime/types); the opencode util takes it from there', () => {
    // C3 relocated util/opencode.ts → services/runtime/opencode/util.ts; RFC-492 moved the driver family into
    // runtime-management's infrastructure (`modules/runtime-management/infrastructure/drivers/`), next to the types.
    expect(read('modules/runtime-management/infrastructure/drivers/types.ts')).toContain(
      'export interface ProbeOpts',
    )
    const util = read('modules/runtime-management/infrastructure/drivers/opencode/util.ts')
    expect(util).not.toContain('export interface ProbeOpts')
    expect(util).toContain("import type { ProbeOpts } from '../types'")
  })
})

describe('RFC-282 C2 — capability-driven dispatch', () => {
  test('unknown runtime kind THROWS on the execution lookup (no silent opencode)', () => {
    expect(() => getRuntimeDriver('made-up-runtime' as RuntimeKind)).toThrow(
      /unknown runtime kind 'made-up-runtime'/,
    )
  })

  // RFC-740 F5 (design/RFC-740-closed-set-exhaustiveness-and-editor-fixes §4.2): the registry is an object, so these
  // names are present on it; only the closed set of kinds decides which lookups are allowed.
  test('names every object carries are not runtime kinds: execution lookup throws, display lookup is null', () => {
    for (const name of ['__proto__', 'constructor', 'toString']) {
      expect(() => getRuntimeDriver(name as RuntimeKind), name).toThrow(
        `unknown runtime kind '${name}' — no registered driver (RFC-282 决策 13)`,
      )
      expect(tryGetRuntimeDriver(name), name).toBeNull()
    }
  })

  test('read/display lookup degrades to null instead of throwing (P2-1)', () => {
    expect(tryGetRuntimeDriver('made-up-runtime')).toBeNull()
    expect(tryGetRuntimeDriver(null)).toBeNull()
    expect(tryGetRuntimeDriver(undefined)).toBeNull()
    expect(tryGetRuntimeDriver('opencode')).not.toBeNull()
  })

  test('the readInventory proxy predicate is gone from both consumers', () => {
    for (const rel of [
      'modules/task-execution/application/taskAgentRun.ts',
      // RFC-584: the one-hop native address is deleted; the check reads the local implementation it pointed at.
      'modules/resource-catalog/infrastructure/local/mcpDiagnosticsEffects.ts',
      // RFC-488: the MCP test bench's startup observation now lives in Task Execution's local runner.
      'modules/task-execution/infrastructure/local/mcpDiagnosticRunner.ts',
    ]) {
      const text = read(rel)
      expect(text, `${rel} still discriminates on readInventory presence`).not.toContain(
        'readInventory !== undefined',
      )
    }
  })

  // RFC-297 T12：判据本身收进单点 `observationForVerification`（RFC-463 起在 shared）
  // ——它此前在 runner 与 MCP 测试台各写一遍，第三个运行时接入要记得改两处，
  // 漏一处就悄悄落回二选一。锁随判据一起搬：穷尽分支断言移到单点所在文件，
  // runner 侧只保留「fresh-run 守卫仍在取观测之前」这条顺序不变量（P1-7/P2-E：
  // 顺序一反，每个 followup 都会被标成「无法验证」）。
  test('the capability switch is single-point and exhaustive (incl. the third-runtime arm)', () => {
    const text = read('../../shared/src/startupVerification.ts')
    expect(text).toContain('switch (capabilities.startupObservation)')
    expect(text).toContain("case 'inventory-file':")
    expect(text).toContain("case 'init-event':")
    expect(text).toContain("case 'none':")
    expect(text).toContain("reason: 'runtime-has-no-observation'")
    // 两个消费方都不得再自己判——包括「换个写法判同一件事」。
    for (const rel of [
      'modules/task-execution/application/taskAgentRun.ts',
      // RFC-584: the one-hop native address is deleted; the check reads the local implementation it pointed at.
      'modules/resource-catalog/infrastructure/local/mcpDiagnosticsEffects.ts',
      // RFC-488: the MCP test bench's startup observation now lives in Task Execution's local runner.
      'modules/task-execution/infrastructure/local/mcpDiagnosticRunner.ts',
    ]) {
      const consumer = read(rel)
      expect(consumer, `${rel} still switches on startupObservation`).not.toContain(
        'switch (caps.startupObservation)',
      )
      expect(consumer, `${rel} still switches on startupObservation`).not.toContain(
        'switch (driver.capabilities.startupObservation)',
      )
      expect(consumer, `${rel} still switches on startupObservation`).not.toContain(
        'switch (protocol.capabilities.startupObservation)',
      )
    }
  })

  test('runner keeps the fresh-run guard BEFORE taking the observation (P1-7 / P2-E)', () => {
    const text = readTaskAgentSources()
    const guardIdx = text.indexOf('caps.observationRequiresFreshRun && !freshAgentRun')
    const takeIdx = text.indexOf('observationForVerification(caps')
    expect(guardIdx).toBeGreaterThan(0)
    expect(takeIdx).toBeGreaterThan(guardIdx)
  })

  test('C2 followup regression lock: fresh-run-only observation + no fresh run ⇒ skip recording', () => {
    // The guard is data-driven now: for opencode (observationRequiresFreshRun
    // = true) a followup (freshAgentRun=false) must skip verification —
    // exactly RFC-280 实现门 P2-E's behavior, re-expressed over capabilities.
    const oc = getRuntimeDriver('opencode').capabilities
    expect(oc.observationRequiresFreshRun && !false).toBe(true) // followup shape skips
    const cl = getRuntimeDriver('claude-code').capabilities
    expect(cl.observationRequiresFreshRun).toBe(false) // claude always observes
  })

  test('DRIVERS fallback `?? opencodeDriver` is gone from the registry', () => {
    const text = read('modules/runtime-management/infrastructure/drivers/index.ts')
    expect(text).not.toContain('?? opencodeDriver')
  })
})
