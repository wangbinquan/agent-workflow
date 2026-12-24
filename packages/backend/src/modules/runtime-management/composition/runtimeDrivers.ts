// RFC-492 (RFC-294 §4.7): bootstrap's entry to the runtime driver family in this module's `infrastructure/drivers/`.
// Re-exports only: the startup declaration self-check (`bootstrap/daemonApplication.ts`), the managed-injection
// name-conflict judgment bootstrap puts into Resource Catalog's task-execution policy bundle
// (`bootstrap/taskExecutionResourceDependencies.ts`), and two questions about a runtime that the module's queries and the
// hosted preparation ask through what bootstrap hands them (RFC-736): what it can do, and whether it can be tested.
export { RUNTIME_KINDS } from '../domain/runtimeProfile'
export { getRuntimeDriver } from '../infrastructure/drivers'
export { assertRuntimeDeclarations } from '../infrastructure/drivers/selfCheck'
export {
  findManagedInjectionNameConflict,
  formatManagedInjectionNameConflict,
} from '../infrastructure/drivers/injectionIdentity'
export { isRuntimeMcpTestEligible } from '../infrastructure/mcpTestEligibility'
export { runtimeCapabilityFacts } from '../infrastructure/runtimeProtocolFacts'
