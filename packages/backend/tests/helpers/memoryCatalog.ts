// RFC-359 W4-D4 —— 测试用的 memory 目录装配：生产同一份（中立目录 + identity-access 夹具上下文 +
// resource-catalog 的 scope 访问 participant），不是 stub。
//
// 旧的 `services/memory` 函数式面（`createManualCandidate(db, …)` 一类）随 SQLite 专属目录一起退役，
// 用例改经 `MemoryCatalogOperations` 合同——与路由 / MCP 面走的是同一条路。

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createIdentityAccessRuntime } from '../../src/modules/identity-access/composition'
import {
  composeMemoryCatalogOperations,
  type MemoryCatalogTestHooks,
} from '../../src/modules/memory/infrastructure/memoryCatalogOperations'
import type { MemoryCatalogOperations } from '../../src/modules/memory/public/operations'
import {
  TEST_REPOSITORY_SCOPE_AUTHORIZATION,
  TEST_RESOURCE_SCOPE_AUTHORIZATION,
} from './resourceScopeAuthority'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import { createMemoriesRealtimeTopic } from '../../src/modules/memory/composition'
import type { MemoriesRealtimeTopic } from '../../src/modules/memory/infrastructure/realtimeTopics'
export function memoryCatalogOf(
  // RFC-359：入参就是中立库。下面两个 composer 收的都是 `PersistenceDb`，
  // 这里此前写 `DbClient` 纯属类型债——它把这个夹具挡在双引擎用例之外。
  db: PersistenceDb,
  testHooks?: MemoryCatalogTestHooks,
  /** RFC-668: the topic the catalog's frames go to (a case that observes them passes its own). */
  realtime: MemoriesRealtimeTopic = createMemoriesRealtimeTopic(),
): MemoryCatalogOperations {
  return composeMemoryCatalogOperations({
    realtime,
    accounts: createAccountDirectoryReads,
    db,
    contexts: createIdentityAccessRuntime({ db, runtimeTests: composeDisabledOwnerRuntimeTests() })
      .contexts,
    authorization: TEST_RESOURCE_SCOPE_AUTHORIZATION,
    repositoryScopes: TEST_REPOSITORY_SCOPE_AUTHORIZATION,
    ...(testHooks === undefined ? {} : { testHooks }),
  })
}
