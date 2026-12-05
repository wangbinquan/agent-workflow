// RFC-635 Track B1: centralized test-only singleton reset hook invoked by
// `packages/backend/tests/setup.ts` ONLY when `AW_TEST_SHARED_APP_POOL === '1'`.
// Uses only existing production reset exports — zero new production singletons or exports.
// Also preloads canonical MCP HTTP operation declarations before any route-only test can
// trigger fallback `legacy-http.*` route bindings in the shared process.
import '@/platform/mcp/operationBindings'

import { clearEndpointCaches } from '@/modules/identity-access/infrastructure/oidc/endpoints'
import { clearPendingFlows } from '@/modules/identity-access/infrastructure/oidc/flow'
import { resetSkillBootVerifyForTest } from '@/modules/resource-catalog/infrastructure/legacy/skillBootVerify'
import { resetNpmProbeCacheForTests } from '@/modules/resource-catalog/infrastructure/local/filePluginInstallation'
import { clearOpencodeModelsCache } from '@/modules/runtime-management/infrastructure/drivers/opencode/models'
import { resetOpencodeBinaryVersionsForTests } from '@/modules/runtime-management/infrastructure/drivers/opencode/versionRegistry'
import { clearTaskDriverLifecycleForTesting } from '@/modules/task-execution/infrastructure/taskDriverLifecycle'
import { resetKernel32CacheForTests } from '@/platform/execution/local/windowsJobObject'
import { __resetRecoveryCountersForTest } from '@/platform/health/recoveryCounters'
import { resetLoggerForTest } from '@/platform/logging/logger'
import { resetTarProbeForTests } from '@/platform/persistence/archive'
import { resetBroadcastersForTests } from '@/ws/broadcaster'
import { resetConnectionsForTest } from '@/ws/connections'

/** Reset all audited process-global mutable singletons between tests in shared app pool runs. */
export function resetBackendSharedPoolSingletons(): void {
  clearEndpointCaches()
  clearPendingFlows()
  clearOpencodeModelsCache()
  clearTaskDriverLifecycleForTesting()
  resetBroadcastersForTests()
  resetConnectionsForTest()
  resetLoggerForTest()
  __resetRecoveryCountersForTest()
  resetSkillBootVerifyForTest()
  resetOpencodeBinaryVersionsForTests()
  resetNpmProbeCacheForTests()
  resetKernel32CacheForTests()
  resetTarProbeForTests()
}
