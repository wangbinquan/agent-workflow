// integration 装配：pipeline-gate adapter runner（RFC-310 PR-6 T63）。
//
// 只做本 context 内的实例化（adapter store → binding resolver → 选定 purpose 的 runner；store 由
// RFC-680 起 bootstrap 交入的 development-automation 工厂建），requirementSource 同款；development-automation 的 pipeline
// evidence importer 以结构同形依赖接收返回值，装配点（routes/cli）把它注入
// composeDevelopmentAutomation——两个模块互不 import 对方内部。
// 子进程环境（mock 地址、secretProjection）由 bootstrap 选定的 binding 带来。

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createSelectedPipelineEvidenceAdapter,
  type SelectedPipelineEvidenceExecution,
} from '../application/developmentPipelineAdapter'
import type { DevelopmentAdapterDefinitionsFactory } from '../application/ports/developmentAdapterDefinitions'
import type { PipelineAdapterBinding } from '../application/ports/developmentPurposeBinding'
import { createAsyncDbAdapterBindingResolver } from '../infrastructure/developmentAdapterBindingResolver'

/** RFC-359 W4-D6：一份装配，两个 provider 共用（绑定解析经中立 store 的 Promise 读）。 */
export function composeSelectedPipelineEvidenceRunnerFor(
  db: PersistenceDb,
  binding: PipelineAdapterBinding,
  definitions: DevelopmentAdapterDefinitionsFactory,
): SelectedPipelineEvidenceExecution {
  const store = definitions(db)
  return createSelectedPipelineEvidenceAdapter({
    resolveBinding: createAsyncDbAdapterBindingResolver((id, revision) =>
      store.getRevision(id, revision),
    ),
    binding,
  })
}
