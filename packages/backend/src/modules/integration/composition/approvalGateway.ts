// RFC-502（RFC-294 S10 第九步）：审批网关的回执投影迁入 `application/developmentApprovalGateway.ts`；
// 这里的装配只建 store、绑定解析与执行适配器，再交给它。

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createSelectedApprovalExecutionAdapter } from '../application/developmentApprovalAdapter'
import { createDevelopmentApprovalGateway } from '../application/developmentApprovalGateway'
import type { ApprovalAdapterBinding } from '../application/ports/developmentPurposeBinding'
import { createAsyncDbAdapterBindingResolver } from '../infrastructure/developmentAdapterBindingResolver'
import type { DevelopmentAdapterDefinitionsFactory } from '../application/ports/developmentAdapterDefinitions'

/** RFC-359 W4-D6：一份装配，两个 provider 共用（绑定解析经中立 store 的 Promise 读）。 */
export function composeSelectedApprovalGatewayRunnerFor(
  db: PersistenceDb,
  binding: ApprovalAdapterBinding,
  definitions: DevelopmentAdapterDefinitionsFactory,
) {
  const store = definitions(db)
  return createDevelopmentApprovalGateway(
    createSelectedApprovalExecutionAdapter({
      resolveBinding: createAsyncDbAdapterBindingResolver((id, revision) =>
        store.getRevision(id, revision),
      ),
      binding,
    }),
  )
}
