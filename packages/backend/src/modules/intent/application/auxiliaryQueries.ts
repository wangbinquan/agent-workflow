import type { Config } from '@agent-workflow/shared'
import type { IntentPersistence } from './ports/intentPersistence'
import type {
  IntentDumpAuxiliaryQueries,
  IntentPlatformInventoryParticipant,
  IntentTurnRuntimeResolver,
  IntentResolvedRuntime,
  IntentTurnResolvedRuntime,
} from './ports/intentAuxiliaryQueries'

type RuntimeSelectionResolver<Runtime> = {
  resolve(input: Parameters<IntentTurnRuntimeResolver['resolve']>[0]): Promise<
    Omit<Awaited<ReturnType<IntentTurnRuntimeResolver['resolve']>>, 'runtime'> & {
      readonly runtime: Runtime
    }
  >
}

/** The runtime a turn uses, and the one its agents fall back to. */
export function createIntentTurnRuntimeResolver<Runtime = IntentTurnResolvedRuntime>(
  persistence: IntentPersistence,
  selectRuntime: (runtime: IntentResolvedRuntime) => Runtime,
): RuntimeSelectionResolver<Runtime> {
  const resolver: RuntimeSelectionResolver<Runtime> = {
    async resolve(config) {
      const runtime = await persistence.resolveIntentRuntime(
        config.runtimeName ?? config.defaultRuntime ?? 'opencode',
      )
      const agentDefault = await persistence.resolveIntentRuntime(
        config.defaultRuntime ?? 'opencode',
      )
      return {
        runtime: selectRuntime(runtime),
        effectiveDefaultRuntime: {
          name: agentDefault.name,
          protocol: agentDefault.protocol,
        },
      }
    },
  }
  return Object.freeze(resolver)
}

export function createIntentDumpAuxiliaryQueries(input: {
  readonly persistence: IntentPersistence
  readonly configuration: {
    read(): Pick<Config, 'defaultRuntime'> | Promise<Pick<Config, 'defaultRuntime'>>
  }
  readonly platformInventory: IntentPlatformInventoryParticipant
}): IntentDumpAuxiliaryQueries {
  const queries: IntentDumpAuxiliaryQueries = {
    runtimeInventory: Object.freeze({
      list: () => input.persistence.listIntentRuntimeInventory(),
      async resolveDefault() {
        const runtime = await input.persistence.resolveIntentRuntime(
          (await input.configuration.read()).defaultRuntime ?? 'opencode',
        )
        return { name: runtime.name, protocol: runtime.protocol }
      },
    }),
    loadAgentPorts: (ids) => input.persistence.loadIntentAgentPortNames(ids),
    platformInventory: input.platformInventory,
  }
  return Object.freeze(queries)
}
