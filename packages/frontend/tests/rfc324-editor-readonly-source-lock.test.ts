// RFC-324 —— 工作流编辑器只读态的源码层锁。
//
// 被锁的缺陷（`docs/audit-backlog.md:489-499`，2026-08-08 用户实报）：非 owner 打开别人的工作流，编辑器完全可交互——画布
// 随便拖、Inspector 随便改，直到第一发自动保存吃到 403，然后弹出「此工作流可能已删除或权限已变化」。那句话两条都不成立。
//
//   1. `canUpdate` 同时看方法级权限点与**行级授权档**：`workflows:update` 在 user 预设里人人都有，只看它等于「看得见就编辑
//      得动」。
//   2. 403 不能一律当作「访问丢失」——只读拒绝有自己的码，工作流仍然可读。
//   3. 只读徽标只在判定到达且确为只读时出现，未解析时不许闪。
//   4. 权限入口与权限弹窗挂同一个守卫 `canManageAcl`，不挂收紧后的 `canUpdate`：它对只读者是只读视图，被授权者要看得见
//      自己的档位。入口改了、弹窗漏改，就是一个点了没反应的按钮（e2e-full-nightly 在 722c82499 上红过）。
//
// 第一发自动保存要等判定到达，由 `workflow-editor-route-draft.test.tsx` 看住（RFC-735 拆掉那半句即红）。其余三处把整条
// 编辑器路由拉起来也看不出来（RFC-735 逐处改坏，相关用例全绿），所以仍锁源码。

import { describe, expect, test } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { blindClauses, brokenPlaces, type PlacedLock } from '../../shared/tests/helpers/sourceLock'

// vitest 下没有 `import.meta.dir`（那是 Bun 的扩展）；用 URL 推路径两边都成立。
const read = (path: string) =>
  readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src', path), 'utf8')

const EDITOR = 'routes/workflows.edit.tsx'
const LOCKS = {
  access: {
    at: EDITOR,
    says: [
      'useResourceAccess(`/api/workflows/${workflowId}`)',
      "const canManageAcl = usePermission('workflows:update')",
      'const canUpdate = canManageAcl && workflowAccess.canEdit',
    ],
  },
  refusals: {
    at: EDITOR,
    within: ['const READ_ONLY_REFUSAL_CODES', '])'],
    says: ["'resource-read-only'", "'resource-govern-owner-only'", "'resource-rename-owner-only'"],
  },
  inaccessible: { at: EDITOR, says: ['return !READ_ONLY_REFUSAL_CODES.has(error.code)'] },
  badge: {
    at: EDITOR,
    says: [
      /workflowAccess\.isResolved && !workflowAccess\.canEdit && \(\s*<span[^>]*data-testid="workflow-readonly-badge"/,
    ],
  },
} satisfies Record<string, PlacedLock>

/** The name in the nearest `{name && ` before a marker; '' when the marker or the guard is missing. */
function guardOf(source: string, marker: string): string {
  const at = source.indexOf(marker)
  return at === -1 ? '' : ([...source.slice(0, at).matchAll(/\{(\w+) &&/g)].at(-1)?.[1] ?? '')
}
const aclGuards = (source: string, kind: string) => ({
  button: guardOf(source, `data-testid="${kind}-acl-button"`),
  dialog: guardOf(source, `data-testid="${kind}-acl-dialog"`),
})
const BOTH = { button: 'canManageAcl', dialog: 'canManageAcl' }

describe('RFC-324 —— 编辑器只读态', () => {
  test('行级授权档、只读拒绝码与只读徽标', () => {
    expect(brokenPlaces(read, LOCKS)).toEqual([])
  })

  // 其余 4 个详情页把入口与弹窗一起交给 `DetailHeaderActions` 的单个 `acl` prop；只有这两条路由把两者分开写。
  test('权限入口与权限弹窗挂同一个守卫', () => {
    expect(aclGuards(read(EDITOR), 'workflow')).toEqual(BOTH)
    expect(aclGuards(read('routes/workgroups.detail.tsx'), 'workgroup')).toEqual(BOTH)
  })

  test('negative control: a broken clause and a dialog behind another guard are seen', () => {
    expect(blindClauses(LOCKS)).toEqual([])
    const made = `{canManageAcl && <button data-testid="workflow-acl-button" />}
      {canUpdate && (<Dialog data-testid="workflow-acl-dialog" />)}`
    expect(aclGuards(made, 'workflow')).toEqual({ ...BOTH, dialog: 'canUpdate' })
    expect(aclGuards('export function Page() {}', 'workflow')).toEqual({ button: '', dialog: '' })
  })
})
