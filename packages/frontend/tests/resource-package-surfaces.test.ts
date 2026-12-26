// RFC-740 (design/RFC-740-closed-set-exhaustiveness-and-editor-fixes) F3 — locks
// where each packable resource type lands after an import: which page opens it,
// which queries refresh, what it is called. The regression: three hand-written
// lists covered six of the seven types, so importing a capability template
// offered an "open" button that did nothing and showed a raw translation key.
// Expected values are written by hand, never read from the table under test.
// The last block spells out, the same way, the workflow-call texts of the connection
// dialog (F2): the dialog's own tests look them up by key and never read the wording.

import { describe, expect, test, vi } from 'vitest'
import { BUNDLE_RESOURCE_TYPES, type ResourcePackageType } from '@agent-workflow/shared'
import { enUS } from '@/i18n/en-US'
import { zhCN } from '@/i18n/zh-CN'
import {
  RESOURCE_PACKAGE_QUERY_KEYS,
  RESOURCE_PACKAGE_SURFACES,
} from '@/lib/resource-package-surfaces'

const PAGES: ReadonlyArray<[ResourcePackageType, string]> = [
  ['agent', '/agents/$id'],
  ['skill', '/skills/$id'],
  ['mcp', '/mcps/$id'],
  ['plugin', '/plugins/$id'],
  ['workflow', '/workflows/$id'],
  ['workgroup', '/workgroups/$id'],
]

const NAMES: ReadonlyArray<[ResourcePackageType, string, string]> = [
  ['agent', '代理', 'Agent'],
  ['skill', '技能', 'Skill'],
  ['mcp', 'MCP', 'MCP'],
  ['plugin', '插件', 'Plugin'],
  ['workflow', '工作流', 'Workflow'],
  ['workgroup', '工作组', 'Workgroup'],
  ['capability_template', '能力模板', 'Capability template'],
]

describe('RFC-740 F3 — resource package surfaces', () => {
  test('the table covers exactly the closed set of packable types', () => {
    expect(Object.keys(RESOURCE_PACKAGE_SURFACES).sort()).toEqual([...BUNDLE_RESOURCE_TYPES].sort())
  })

  test.each(PAGES)('%s opens its own detail page', (type, to) => {
    const navigate = vi.fn().mockResolvedValue(undefined)
    const open = RESOURCE_PACKAGE_SURFACES[type].open
    expect(open).not.toBeNull()
    open?.(navigate, 'R-1')
    expect(navigate.mock.calls).toEqual([[{ to, params: { id: 'R-1' } }]])
  })

  test('a capability template has no page', () => {
    expect(RESOURCE_PACKAGE_SURFACES.capability_template.open).toBeNull()
  })

  test('the refreshed queries are the six list keys, in their established order', () => {
    expect(RESOURCE_PACKAGE_QUERY_KEYS).toEqual([
      ['agents'],
      ['skills'],
      ['mcps'],
      ['plugins'],
      ['workflows'],
      ['workgroups'],
    ])
  })

  test('every type with a page refreshes at least one query', () => {
    for (const type of BUNDLE_RESOURCE_TYPES) {
      const surface = RESOURCE_PACKAGE_SURFACES[type]
      if (surface.open !== null) expect(surface.queryKeys.length, type).toBeGreaterThan(0)
    }
  })

  test('every type has a name in both languages', () => {
    expect(NAMES.map(([type]) => type).sort()).toEqual([...BUNDLE_RESOURCE_TYPES].sort())
    for (const [type, zh, en] of NAMES) {
      expect(zhCN.resourcePackage.type[type]).toBe(zh)
      expect(enUS.resourcePackage.type[type]).toBe(en)
    }
  })

  test('the texts for a root without a page do not promise to open it', () => {
    expect(zhCN.resourcePackage.rootMismatchNoPageBody).toBe(
      '当前打开的是{{expected}}创建页，但配置包的根资源是{{actual}}“{{name}}”。这类资源没有单独的页面，导入完成后请在导入报告里核对结果。',
    )
    expect(enUS.resourcePackage.rootMismatchNoPageBody).toBe(
      'You opened the {{expected}} creator, but this package root is {{actual}} “{{name}}”. This type has no page of its own; check the result in the import report.',
    )
    expect(zhCN.resourcePackage.rootReused).toBe('已复用')
    expect(enUS.resourcePackage.rootReused).toBe('reused')
  })
})

describe('RFC-740 F2 — texts about the inputs of a called workflow', () => {
  const zh = zhCN.editor.connectionDialog
  const en = enUS.editor.connectionDialog

  test('inputs that cannot be listed yet and no declared inputs read differently', () => {
    expect(zh.declaredPortsUnresolved).toBe('被调工作流未选择、不可见或仍在加载，暂时列不出输入。')
    expect(en.declaredPortsUnresolved).toBe(
      'The called workflow is not selected, not visible, or still loading, so its inputs cannot be listed yet.',
    )
    expect(zh.declaredPortsEmpty).toBe('被调工作流没有声明输入。')
    expect(en.declaredPortsEmpty).toBe('The called workflow declares no inputs.')
  })

  test('the reason a step cannot be inserted names the undeclared input', () => {
    expect(zh.insertTargetPortUndeclared).toBe(
      '旧边接的输入“{{port}}”不在被调工作流声明的输入里，请先在边检查器里改对。',
    )
    expect(en.insertTargetPortUndeclared).toBe(
      'This edge lands on the input “{{port}}”, which the called workflow does not declare. Correct it in the edge inspector first.',
    )
    // The canvas passes `port` only; any other placeholder would reach the user as it is written.
    for (const text of [zh.insertTargetPortUndeclared, en.insertTargetPortUndeclared]) {
      expect(text.match(/{{[^}]*}}/g)).toEqual(['{{port}}'])
    }
  })
})
