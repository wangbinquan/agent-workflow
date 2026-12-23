// RFC-607 — 需求物化器的需求文档只从 `evidence.documents` 读，入参里没有可选的 `documents` 覆盖（RFC-294 W4-E8 余项）。
//
// 覆盖又加回来（`deps.documents ?? evidence.documents`）能过编译，也没有别的守卫或行为用例会说（RFC-735 植入过），所以由类型在编译期锁住。
import { expect, test } from 'bun:test'
import type { RequirementMaterializerDeps } from '@/modules/development-automation/application/requirementMaterializer'

type Lacks<T, K extends string> = K extends keyof T ? never : true
type WithOverride = RequirementMaterializerDeps & { readonly documents?: object }

test('RFC-607 —— 物化器的入参没有 documents 覆盖（编译期）', () => {
  const none: Lacks<RequirementMaterializerDeps, 'documents'> = true
  // @ts-expect-error 负对照：带着覆盖的入参过不了编译
  const control: Lacks<WithOverride, 'documents'> = true
  expect([none, control]).toEqual([true, true])
})
