// integration 装配：requirement-source adapter runner（RFC-310 PR-3）。
//
// 只做本 context 内的实例化（adapter store → binding resolver → 选定 purpose 的 runner；store 由
// RFC-680 起 bootstrap 交入的 development-automation 工厂建）；development-automation 的 materializer 以结构同形依赖接收
// 返回值（两边形状由边界测试配对锁定），生产 server/daemon 装配点把它注入
// development-automation workspace participant——两个模块互不 import 对方内部。
// 子进程环境（mock 地址、secretProjection）由 bootstrap 选定的 binding 带来。

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createSelectedRequirementSourceAdapter,
  type SelectedRequirementSourceExecution,
} from '../application/developmentRequirementSourceAdapter'
import type { DevelopmentAdapterDefinitionsFactory } from '../application/ports/developmentAdapterDefinitions'
import type { RequirementAdapterBinding } from '../application/ports/developmentPurposeBinding'
import { createAsyncDbAdapterBindingResolver } from '../infrastructure/developmentAdapterBindingResolver'

/** RFC-359 W4-D6：一份装配，两个 provider 共用（绑定解析经中立 store 的 Promise 读）。 */
export function composeSelectedRequirementSourceRunnerFor(
  db: PersistenceDb,
  binding: RequirementAdapterBinding,
  definitions: DevelopmentAdapterDefinitionsFactory,
): SelectedRequirementSourceExecution {
  const store = definitions(db)
  return createSelectedRequirementSourceAdapter({
    resolveBinding: createAsyncDbAdapterBindingResolver((id, revision) =>
      store.getRevision(id, revision),
    ),
    binding,
  })
}
