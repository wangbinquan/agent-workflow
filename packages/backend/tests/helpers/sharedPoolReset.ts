// RFC-635 Track B1: centralized test-only singleton reset hook invoked by
// `packages/backend/tests/setup.ts` ONLY when `AW_TEST_SHARED_APP_POOL === '1'`.
// Uses only existing production reset exports — zero new production singletons or exports — plus (RFC-711) the legacy
// test helpers' own driver lifecycle ports (`driverHeartbeatPorts.ts`).
// RFC-670: no MCP binding preload — the routes a tool binds declare their own operation ids.

import { clearEndpointCaches } from '@/modules/identity-access/infrastructure/oidc/endpoints'
import { resetNpmProbeCacheForTests } from '@/modules/resource-catalog/infrastructure/local/filePluginInstallation'
import { clearOpencodeModelsCache } from '@/modules/runtime-management/infrastructure/drivers/opencode/models'
import { resetOpencodeBinaryVersionsForTests } from '@/modules/runtime-management/infrastructure/drivers/opencode/versionRegistry'
import { stopTestDriverHeartbeats } from './driverHeartbeatPorts'
import { resetKernel32CacheForTests } from '@/platform/execution/local/windowsJobObject'
import { __resetRecoveryCountersForTest } from '@/platform/health/recoveryCounters'
import { resetLoggerForTest } from '@/platform/logging/logger'
import { resetTarProbeForTests } from '@/platform/persistence/archive'

/** Reset all audited process-global mutable singletons between tests in shared app pool runs. */
export function resetBackendSharedPoolSingletons(): void {
  clearEndpointCaches()
  clearOpencodeModelsCache()
  // RFC-711: the owner heartbeats are per port now; an application's dispose stops its own, the legacy helpers' ports
  // are stopped here (the process-wide hook this replaced stopped both).
  stopTestDriverHeartbeats()
  resetLoggerForTest()
  __resetRecoveryCountersForTest()
  resetOpencodeBinaryVersionsForTests()
  resetNpmProbeCacheForTests()
  resetKernel32CacheForTests()
  resetTarProbeForTests()
}
