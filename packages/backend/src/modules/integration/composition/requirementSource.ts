// integration 装配：requirement-source adapter runner（RFC-310 PR-3）。
//
// 只做本 context 内的实例化（adapter store → binding resolver → CLI runner；store 由
// RFC-680 起 bootstrap 交入的 development-automation 工厂建）；development-automation 的 materializer 以结构同形依赖接收
// 返回值（两边形状由边界测试配对锁定），生产 server/daemon 装配点把它注入
// development-automation workspace participant——两个模块互不 import 对方内部。
//
// AW_REQUIREMENT_MOCK_URL：system-mocks E2E 座席。adapter 子进程 env 从空
// 对象构造（developmentAdapterRunner），mock provider CLI 需要上游 URL 时由
// 平台进程 env 透传这一个名字；真实内网 adapter 只读取已发布定义点名的
// connectionRef 与 daemon-boot secretProjection。

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createAsyncDbAdapterBindingResolver,
  createRequirementSourceAdapter,
  type RequirementSourceExecution,
} from '../infrastructure/local/legacyRequirementSourceAdapter'
import type { DevelopmentAdapterDefinitionsFactory } from '../application/ports/developmentAdapterDefinitions'

function runner(input: {
  readonly resolveBinding: Parameters<typeof createRequirementSourceAdapter>[0]['resolveBinding']
}): RequirementSourceExecution {
  const secretSource = Object.freeze({ ...process.env })
  const mockUrl = process.env.AW_REQUIREMENT_MOCK_URL
  return createRequirementSourceAdapter({
    resolveBinding: input.resolveBinding,
    secretSource,
    ...(mockUrl === undefined ? {} : { extraEnv: { AW_REQUIREMENT_MOCK_URL: mockUrl } }),
  })
}

/** RFC-359 W4-D6：一份装配，两个 provider 共用（绑定解析经中立 store 的 Promise 读）。 */
export function composeRequirementSourceRunnerFor(
  db: PersistenceDb,
  definitions: DevelopmentAdapterDefinitionsFactory,
): RequirementSourceExecution {
  const store = definitions(db)
  return runner({
    resolveBinding: createAsyncDbAdapterBindingResolver((id, revision) =>
      store.getRevision(id, revision),
    ),
  })
}

import {
  createSelectedRequirementSourceAdapter,
  type SelectedRequirementSourceExecution,
} from '../application/developmentRequirementSourceAdapter'
import type { RequirementAdapterBinding } from '../application/ports/developmentPurposeBinding'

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
