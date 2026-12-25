// RFC-294 review 2026-08-30 §B1 —— observed offered-consumption 边必须落在 design.md §3.1 的 DAG 里。
//
// 为什么存在（design/RFC-294-backend-layered-target-architecture/review-2026-08-30.md §B1）：
// 历史的 cross-context 库存曾把 TE→collaboration、TE→digital-employee、DE→TE、
// DA→TE 这些 design §3.1 明确不画的 offered 边记成 `role=offered-consumption`、
// `removeAfterWave=null`——即“目标态”；而 `rfc294-canonical-manifests.test.ts` 只做
// `targetEdges === TARGET_CONTEXT_EDGES`（常量对常量），从不检查 observed ⊆ target。
// 于是 DAG 只对自己成立，不对代码成立。
//
// 规则：每条跨 context 的 exact `public/*` 导入，其 (from → to) 必须是 design DAG 的 offered
// 边；另行分类的只有 identity-access type-only authority/context 边，以及 design §3.1 虚线
// 明列、按 provider 文件 + exact entrypoint + symbol + kind/syntax 收紧的 required-SPI implementation。
// DAG 外的存量边逐条入 `OFF_DAG_OFFERED_EDGE_DEBT`，只降不升，每条点名清偿波次；
// 边被删掉后必须同批销账（stale ⇒ 红）。
//
// 虚线边（实现别的模块声明的端口）同样与代码两向相等：provider 的代码从 consumer 的 `composition/required-ports` 取了类型，
// 这一对就须在图上；图上的一对没有代码取了，同批删掉。2026-12-24 的评估查出常量与代码对不上（发现 4：两对漏登、六对过期），
// 此前虚线边只有“图 === 常量”一道核对。
//
// 判据是 census.ts 的 AST import 边，与按需报告使用相同的边语法。

import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'

import ts from 'typescript'

import {
  PUBLIC_ENTRYPOINTS,
  backendUnits,
  importEdges,
  isModuleUnit,
  moduleLocation,
  sourceUnit,
  targetModule,
  type SourceUnit,
} from './census'
import { REQUIRED_CONTEXT_PAIRS, TARGET_CONTEXT_EDGES } from './rfc294Target'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')

export interface OffDagOfferedEdge {
  readonly from: string
  readonly fromContext: string
  readonly toContext: string
  readonly specifier: string
  readonly edgeKind: 'type' | 'value'
  readonly importedSymbols: readonly string[]
}

interface OfferedEdgeDebt {
  readonly from: string
  readonly to: string
  readonly why: string
  readonly removeAfterWave: string
}

export function offeredPairs(
  edges: ReadonlyArray<{
    readonly fromContext: string
    readonly toContext: string
    readonly role: string
  }>,
): ReadonlySet<string> {
  return new Set(
    edges
      .filter((edge) => edge.role === 'offered-consumption')
      .map((edge) => `${edge.fromContext}->${edge.toContext}`),
  )
}

const EXACT_PUBLIC = new Set<string>(PUBLIC_ENTRYPOINTS)

interface NamedModuleBinding {
  readonly specifier: string
  readonly symbol: string
  readonly edgeKind: 'type' | 'value'
  readonly syntax: 'export' | 'static-import'
}

// RFC-678: the last exact required-SPI binding (`workgroup-task-room-provider`) retired with the room, which moved into
// task-execution; a cross-context public import is offered consumption on the DAG or an off-DAG edge.

/** Named static import/export bindings (the reported edge's imported symbols); default, namespace and star are sentinels. */
function namedModuleBindings(unit: SourceUnit): NamedModuleBinding[] {
  const out: NamedModuleBinding[] = []
  for (const node of unit.source.statements) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text
      const clause = node.importClause
      if (clause === undefined) {
        out.push({ specifier, symbol: '<side-effect>', edgeKind: 'value', syntax: 'static-import' })
        continue
      }
      if (clause.name !== undefined) {
        out.push({
          specifier,
          symbol: '<default>',
          edgeKind: clause.isTypeOnly ? 'type' : 'value',
          syntax: 'static-import',
        })
      }
      const bindings = clause.namedBindings
      if (bindings === undefined) continue
      if (ts.isNamespaceImport(bindings)) {
        out.push({
          specifier,
          symbol: '<namespace>',
          edgeKind: clause.isTypeOnly ? 'type' : 'value',
          syntax: 'static-import',
        })
        continue
      }
      for (const element of bindings.elements) {
        out.push({
          specifier,
          symbol: (element.propertyName ?? element.name).text,
          edgeKind: clause.isTypeOnly || element.isTypeOnly ? 'type' : 'value',
          syntax: 'static-import',
        })
      }
      continue
    }
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      const specifier = node.moduleSpecifier.text
      if (node.exportClause === undefined || ts.isNamespaceExport(node.exportClause)) {
        out.push({
          specifier,
          symbol: '<namespace>',
          edgeKind: node.isTypeOnly ? 'type' : 'value',
          syntax: 'export',
        })
        continue
      }
      for (const element of node.exportClause.elements) {
        out.push({
          specifier,
          symbol: (element.propertyName ?? element.name).text,
          edgeKind: node.isTypeOnly || element.isTypeOnly ? 'type' : 'value',
          syntax: 'export',
        })
      }
    }
  }
  return out
}

/** identity-access 的 type-only authority/context 边：所有含 command/query 的 context 都允许。 */
function isAuthorityTypeOnly(toContext: string, entry: string, edgeKind: string): boolean {
  return (
    toContext === 'identity-access' &&
    edgeKind === 'type' &&
    (entry === 'types' || entry === 'participants')
  )
}

export function offDagOfferedEdges(
  units: readonly SourceUnit[],
  pairs: ReadonlySet<string>,
): OffDagOfferedEdge[] {
  const out: OffDagOfferedEdge[] = []
  for (const unit of units) {
    const from = moduleLocation(unit.path)
    if (from === null) continue
    const namedBindings = namedModuleBindings(unit)
    for (const edge of importEdges(unit)) {
      const to = targetModule(edge)
      if (to === null || to.context === from.context) continue
      const parts = to.rest.split('/')
      if (parts.length !== 2 || parts[0] !== 'public') continue
      const entry = parts[1] ?? ''
      if (!EXACT_PUBLIC.has(entry)) continue
      if (isAuthorityTypeOnly(to.context, entry, edge.kind)) continue
      if (pairs.has(`${from.context}->${to.context}`)) continue
      out.push({
        from: unit.path,
        fromContext: from.context,
        toContext: to.context,
        specifier: edge.specifier,
        edgeKind: edge.kind,
        importedSymbols: namedBindings
          .filter(
            (binding) =>
              binding.specifier === edge.specifier &&
              binding.edgeKind === edge.kind &&
              binding.syntax === edge.syntax,
          )
          .map((binding) => binding.symbol)
          .sort(),
      })
    }
  }
  return out.sort((left, right) =>
    `${left.from}|${left.toContext}|${left.specifier}`.localeCompare(
      `${right.from}|${right.toContext}|${right.specifier}`,
    ),
  )
}

/** 取了别的模块 `composition/required-ports` 的模块对，写作 `provider->consumer`；转出（`export … from`）与动态导入同样算。 */
export function requiredPortPairs(units: readonly SourceUnit[]): string[] {
  const pairs = new Set<string>()
  for (const unit of units) {
    const from = moduleLocation(unit.path)
    if (from === null) continue
    for (const edge of importEdges(unit)) {
      const to = targetModule(edge)
      if (to === null || to.context === from.context) continue
      if (to.rest === 'composition/required-ports') pairs.add(`${from.context}->${to.context}`)
    }
  }
  return [...pairs].sort()
}

/**
 * 存量 DAG 外 offered 边（RFC-376 阶段 B，committed HEAD `2a70c9328` 重算）。
 * 每条一个 `(from 文件, to context)`；只降不升。
 */
// Recomputed from committed HEAD 2a70c93285000d9413dfb7c2c835714a99701e2d; individual successor reasons retained.
export const OFF_DAG_OFFERED_EDGE_DEBT: readonly OfferedEdgeDebt[] = [
  // RFC-562：指向 system-operations 的 15 条销账——托管对象发布日志（合同与实现）进了 platform/content（collaboration、development-automation、
  // digital-employee、resource-catalog、task-execution 的 14 个文件改取平台合同），恢复归一参与者成了 system-operations 的 required 端口
  // （task-execution 经指定 adapter 实现）。
  // RFC-566：development-automation 取 integration public 的 2 条销账——研发用途选择（把 integration 的适配绑定与本模块的暂存、文档写入拼在
  // 一起、只有 bootstrap 读）声明到 bootstrap 的 `developmentPurposeRoot.ts`；流水线证据执行面改用 development-automation 自己的端口
  // `SelectedPipelineEvidenceRunnerPort`（RFC-508），integration 的实现由 bootstrap 交入。
  // RFC-561：intent 的平台清单聚合（`application/platformInventoryParticipant.ts`）取 development-automation / digital-employee public 的
  // 2 条销账——两个来源改由它自己的端口声明（`application/ports/platformInventorySources.ts`），bootstrap 绑定。
  // RFC-564：指向 runtime-management 的最后 3 条销账——resource-catalog 的 MCP 诊断端口与托管诊断改用自己的形状（诊断意图、用量快照、读到的托管
  // 能力），memory 的蒸馏端口从 task-execution 的系统代理运行合同上取词汇（memory → task-execution 是目标 DAG 上的边）。
  // RFC-563：source-control 与 resource-catalog 取 runtime-management public 的 4 条销账——任务代理的内容引用与资源材料改由它们用自己的形状声明
  // （source-control 的工作区引用、resource-catalog 的技能 / 插件材料与托管插件读取的入参），bootstrap 照旧结构绑定。
  // RFC-724（W5 第一步）：source-control 的 `application/ports/workspaceMaintenance.ts` 取 task-execution 终态维护认领类型的
  // 一条销账——回收协议、两层认领与终戳归 task-execution 的 application，source-control 只经公开回收参与方做物理删除并回执。
  // RFC-561：system-operations 的总览聚合（`application/overview.ts`）取 integration / memory / resource-catalog / source-control /
  // task-execution public 的 5 条销账——五个来源改由它自己的端口声明（`application/ports/systemOverviewSources.ts`），bootstrap 绑定。
  // RFC-638：system-operations 的备份准备改由它自己的端口（`application/ports/repositoryBackupPreparation.ts`）定型，bootstrap 交入
  // source-control 的参与者；`composition.ts` → source-control 这一对销账。
  // RFC-481：task-execution → collaboration 的 8 条（`PreparedHumanGateRef`、`CollaborationRuntimeMechanics`、
  // `TaskDagCollaborationOperations` 与转手的协作上下文）销账——三组端口改由 task-execution 声明、collaboration 实现。
  // RFC-491: `local/nativeTaskAgentRunOptions.ts` (contract tests only) moved to tests/helpers — its memory edge settled.
]

const PAIRS = offeredPairs(TARGET_CONTEXT_EDGES)
const UNITS = backendUnits(REPO_ROOT).filter(isModuleUnit)

describe('RFC-294 review §B1 —— observed offered 边 ⊆ design §3.1 DAG', () => {
  test('语料下限：确实扫到了 modules/** 生产源码', () => {
    expect(UNITS.length).toBeGreaterThanOrEqual(300)
  })

  test('DAG 外的 offered 边与债务账本逐条相等（新增 ⇒ 红；边已删不销账 ⇒ 红）', () => {
    const observed = [
      ...new Set(offDagOfferedEdges(UNITS, PAIRS).map((edge) => `${edge.from}|${edge.toContext}`)),
    ].sort()
    const ledger = OFF_DAG_OFFERED_EDGE_DEBT.map((entry) => `${entry.from}|${entry.to}`).sort()
    const unlisted = observed.filter((key) => !ledger.includes(key))
    const stale = ledger.filter((key) => !observed.includes(key))
    expect(
      unlisted,
      'design §3.1 DAG 之外的 offered public 导入：要么补 DAG（改 design.md §3.1 与 TARGET_CONTEXT_EDGES），' +
        '要么入 OFF_DAG_OFFERED_EDGE_DEBT 并点名清偿波次',
    ).toEqual([])
    expect(stale, '账本条目对应的边已不存在：同批删掉该条').toEqual([])
  })

  test('每条债务都点名清偿波次与理由', () => {
    const bad = OFF_DAG_OFFERED_EDGE_DEBT.filter(
      (entry) => !/^W\d/.test(entry.removeAfterWave) || entry.why.trim().length < 20,
    ).map((entry) => `${entry.from}|${entry.to}`)
    expect(bad).toEqual([])
  })
})

describe('RFC-294 design §3.1 的虚线边 === 代码里实现别的模块端口的模块对', () => {
  test('没登记的实现 ⇒ 红；登记了却没有代码实现 ⇒ 红', () => {
    const observed = requiredPortPairs(UNITS)
    expect(
      observed.filter((pair) => !REQUIRED_CONTEXT_PAIRS.has(pair)),
      '这几对模块实现了对方声明的端口，图上没有：补进 design.md §3.1 的虚线与 REQUIRED_CONTEXT_EDGES',
    ).toEqual([])
    expect(
      [...REQUIRED_CONTEXT_PAIRS].filter((pair) => !observed.includes(pair)),
      '这几对在图上，代码里已经没有：从 design.md §3.1 与 REQUIRED_CONTEXT_EDGES 同批删掉',
    ).toEqual([])
  })

  test('判据自己咬得动：引用、转出、相对路径都算；取自己的端口、取对方的 public 不算', () => {
    const pairs = (path: string, text: string): string[] =>
      requiredPortPairs([sourceUnit(`packages/backend/src/modules/${path}`, text)])
    const adapter = 'intent/application/adapters/memory-adapter.ts'
    expect(
      pairs(adapter, "import type { APort } from '@/modules/memory/composition/required-ports'"),
    ).toEqual(['intent->memory'])
    expect(
      pairs(adapter, "export type { APort } from '@/modules/memory/composition/required-ports'"),
    ).toEqual(['intent->memory'])
    expect(
      pairs(adapter, "import type { APort } from '../../../memory/composition/required-ports'"),
    ).toEqual(['intent->memory'])
    expect(
      pairs(adapter, "import type { APort } from '@/modules/intent/composition/required-ports'"),
    ).toEqual([])
    expect(pairs(adapter, "import type { AType } from '@/modules/memory/public/types'")).toEqual([])
    expect(REQUIRED_CONTEXT_PAIRS.has('intent->memory')).toBe(false)
  })
})

describe('RFC-294 review §B1 —— 负 fixture：判据自己咬得动', () => {
  test('RFC-678: the retired RC→TE room binding and its variants are all off-DAG edges', () => {
    const violations = offDagOfferedEdges(
      [
        // The exact binding that `workgroup-task-room-provider` used to exempt (HEAD d661055b).
        sourceUnit(
          'packages/backend/src/modules/resource-catalog/infrastructure/workgroupTaskRoom.ts',
          `
            import type {
              WorkgroupTaskRoomEventIdentity,
              WorkgroupTaskRoomTaskParticipantInTx,
            } from '@/modules/task-execution/public/commands'
          `,
        ),
        sourceUnit(
          'packages/backend/src/modules/resource-catalog/application/workgroups/workgroupRoomProjection.ts',
          `
            import {
              WORKGROUP_TURN_LEADER_NODE_ID,
              WORKGROUP_TURN_MEMBER_NODE_ID,
            } from '@/modules/task-execution/public/commands'
          `,
        ),
        sourceUnit(
          'packages/backend/src/modules/resource-catalog/infrastructure/workgroupTaskRoom.ts',
          `
            import type {
              TaskRecoveryOperations,
              WorkgroupTaskRoomEventIdentity,
            } from '@/modules/task-execution/public/commands'
          `,
        ),
        sourceUnit(
          'packages/backend/src/modules/resource-catalog/infrastructure/workgroupTaskRoom.ts',
          "import type { WorkgroupTaskRoomEventIdentity } from '@/modules/task-execution/public/queries'\n",
        ),
        sourceUnit(
          'packages/backend/src/modules/resource-catalog/infrastructure/workgroupTaskRoom.ts',
          "export type { WorkgroupTaskRoomEventIdentity } from '@/modules/task-execution/public/commands'\n",
        ),
        sourceUnit(
          'packages/backend/src/modules/resource-catalog/infrastructure/workgroupTaskRoom.ts',
          "import { WorkgroupTaskRoomEventIdentity } from '@/modules/task-execution/public/commands'\n",
        ),
        sourceUnit(
          'packages/backend/src/modules/resource-catalog/application/agents/agentApplication.ts',
          `
            import type { WorkgroupTaskRoomEventIdentity }
              from '@/modules/task-execution/public/commands'
          `,
        ),
      ],
      PAIRS,
    )
    expect(violations).toHaveLength(7)
    expect(violations.map((edge) => `${edge.from}|${edge.specifier}`)).toEqual([
      'packages/backend/src/modules/resource-catalog/application/agents/agentApplication.ts|@/modules/task-execution/public/commands',
      'packages/backend/src/modules/resource-catalog/application/workgroups/workgroupRoomProjection.ts|@/modules/task-execution/public/commands',
      'packages/backend/src/modules/resource-catalog/infrastructure/workgroupTaskRoom.ts|@/modules/task-execution/public/commands',
      'packages/backend/src/modules/resource-catalog/infrastructure/workgroupTaskRoom.ts|@/modules/task-execution/public/commands',
      'packages/backend/src/modules/resource-catalog/infrastructure/workgroupTaskRoom.ts|@/modules/task-execution/public/commands',
      'packages/backend/src/modules/resource-catalog/infrastructure/workgroupTaskRoom.ts|@/modules/task-execution/public/commands',
      'packages/backend/src/modules/resource-catalog/infrastructure/workgroupTaskRoom.ts|@/modules/task-execution/public/queries',
    ])
    expect(violations.flatMap((edge) => edge.importedSymbols)).toEqual(
      expect.arrayContaining(['WorkgroupTaskRoomTaskParticipantInTx', 'TaskRecoveryOperations']),
    )
  })

  test('DAG 外的 public 导入会被报', () => {
    expect(
      offDagOfferedEdges(
        [
          sourceUnit(
            'packages/backend/src/modules/task-execution/application/probe.ts',
            "import type { HumanGateIdentity } from '@/modules/collaboration/public/types'\n",
          ),
        ],
        PAIRS,
      ).map((edge) => edge.toContext),
    ).toEqual(['collaboration'])
  })

  test('DAG 内的边、identity-access type-only 边、非 exact public 深层导入都不报', () => {
    expect(
      offDagOfferedEdges(
        [
          sourceUnit(
            'packages/backend/src/modules/collaboration/application/probe.ts',
            "import type { TaskExecutionReadModels } from '@/modules/task-execution/public/types'\n",
          ),
          sourceUnit(
            'packages/backend/src/modules/resource-catalog/public/probe.ts',
            "import type { QueryContext } from '@/modules/identity-access/public/participants'\n",
          ),
          sourceUnit(
            'packages/backend/src/modules/integration/application/probe.ts',
            "import { x } from '@/modules/task-execution/composition/sourceTermination'\n",
          ),
        ],
        PAIRS,
      ),
    ).toEqual([])
  })

  test('value 形态的 identity-access participants 导入不享受 type-only 豁免', () => {
    expect(
      offDagOfferedEdges(
        [
          sourceUnit(
            'packages/backend/src/modules/resource-catalog/application/probe.ts',
            "import { resolveAuthority } from '@/modules/identity-access/public/participants'\n",
          ),
        ],
        PAIRS,
      ).map((edge) => edge.edgeKind),
    ).toEqual(['value'])
  })
})
