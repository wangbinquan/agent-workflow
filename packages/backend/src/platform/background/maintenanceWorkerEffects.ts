// RFC-399 B2: neutral Worker effect-module lifetime; selection is injected.
/** Cloneable assembly facts; functions and database connections remain Worker-owned. */
export interface MaintenanceWorkerEffectsDescriptor {
  readonly moduleSpecifier: string
  readonly exportName: string
  readonly configurationJson: string
  readonly capabilities: readonly string[]
  /** RFC-370 §9.2 V9 — the deployment's Worker entry that registers
   * `moduleSpecifier`; absent, the ordinary platform Worker entry runs. */
  readonly workerEntry?: string
}

export interface MaintenanceWorkerEffectsContext {
  readonly appHome: string
  /** Environment lifetime only; never a Task owner or execution authority. */
  readonly instanceRef: string
  readonly configurationJson: string
}

export type MaintenanceWorkerEffectsEnvironment<Selection extends object> = Selection & {
  dispose(): void | Promise<void>
}

export type MaintenanceWorkerEffectsFactory<Selection extends object> = (
  context: MaintenanceWorkerEffectsContext,
) =>
  | MaintenanceWorkerEffectsEnvironment<Selection>
  | Promise<MaintenanceWorkerEffectsEnvironment<Selection>>

export interface MaintenanceWorkerEffectsScope<Selection extends object> {
  readonly ready: Promise<Selection>
  /** Waits for construction and releases even when selection validation failed. */
  dispose(): Promise<void>
}

export function maintenanceWorkerEffectRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
    ? (value as Record<string, unknown>)
    : null
}

export function assertMaintenanceWorkerEffectMethods(
  value: unknown,
  methods: readonly string[],
  family: string,
): void {
  const object = maintenanceWorkerEffectRecord(value)
  if (object === null || methods.some((method) => typeof object[method] !== 'function'))
    throw new Error(`maintenance-worker-effects-incomplete:${family}`)
}

/** Whether what the effect module built for one family holds everything the worker calls on it. */
export type MaintenanceWorkerEffectCheck = (value: unknown, family: string) => void

export const effectMethods =
  (...methods: readonly string[]): MaintenanceWorkerEffectCheck =>
  (value, family) =>
    assertMaintenanceWorkerEffectMethods(value, methods, family)

export const effectTexts =
  (...names: readonly string[]): MaintenanceWorkerEffectCheck =>
  (value, family) => {
    const object = maintenanceWorkerEffectRecord(value)
    if (object === null || names.some((name) => typeof object[name] !== 'string'))
      throw new Error(`maintenance-worker-effects-incomplete:${family}`)
  }

/** One part of a family's value. A refusal names the part as `reportedAs` says, or only the family where that is null. */
export const effectPart =
  (
    part: string,
    check: MaintenanceWorkerEffectCheck,
    reportedAs: string | null,
  ): MaintenanceWorkerEffectCheck =>
  (value, family) =>
    check(
      maintenanceWorkerEffectRecord(value)?.[part],
      reportedAs === null ? family : `${family}-${reportedAs}`,
    )

export const everyEffectCheck =
  (...checks: readonly MaintenanceWorkerEffectCheck[]): MaintenanceWorkerEffectCheck =>
  (value, family) => {
    for (const check of checks) check(value, family)
  }

/**
 * RFC-739: the selection of one worker, out of what its effect module built — the families its descriptor names, each given
 * and complete. The assembly states how each family is checked, and which families stand in for each other.
 */
export function createMaintenanceWorkerEffectsSelector<Selection extends object>(input: {
  readonly families: { readonly [Family in keyof Selection]-?: MaintenanceWorkerEffectCheck }
  readonly notTogether: readonly (readonly (keyof Selection & string)[])[]
}): (
  environment: MaintenanceWorkerEffectsEnvironment<Selection>,
  capabilities: readonly string[],
) => Selection {
  const families = new Map<string, MaintenanceWorkerEffectCheck>(Object.entries(input.families))
  return (environment, capabilities) => {
    assertMaintenanceWorkerEffectMethods(environment, ['dispose'], 'environment')
    if (
      capabilities.length === 0 ||
      new Set(capabilities).size !== capabilities.length ||
      input.notTogether.some((group) => group.every((family) => capabilities.includes(family)))
    )
      throw new Error('maintenance-worker-effects-invalid-selection')
    const built = environment as Readonly<Record<string, unknown>>
    const selection: Record<string, unknown> = {}
    for (const family of capabilities) {
      const check = families.get(family)
      if (check === undefined)
        throw new Error(`maintenance-worker-effects-unknown-selection:${String(family)}`)
      check(built[family], family)
      selection[family] = built[family]
    }
    return Object.freeze(selection) as Selection
  }
}

/** Loads the effect modules a deployment names instead of a file; any other specifier is an ordinary import. */
export function effectModuleLoader(
  named: Readonly<Record<string, () => Promise<Record<string, unknown>>>>,
): (specifier: string) => Promise<Record<string, unknown>> {
  const loaders = new Map(Object.entries(named))
  return (specifier) => (loaders.get(specifier) ?? (() => import(specifier)))()
}

/** Establish the lifetime before import/factory ACK so an early drain can await it. */
export function openMaintenanceWorkerEffectsScope<Selection extends object>(input: {
  readonly selectEffects: (
    environment: MaintenanceWorkerEffectsEnvironment<Selection>,
    capabilities: readonly string[],
  ) => Selection
  readonly descriptor: MaintenanceWorkerEffectsDescriptor
  readonly context: Omit<MaintenanceWorkerEffectsContext, 'configurationJson'>
  readonly importModule?: (specifier: string) => Promise<Record<string, unknown>>
}): MaintenanceWorkerEffectsScope<Selection> {
  const descriptor = Object.freeze({
    moduleSpecifier: input.descriptor.moduleSpecifier,
    exportName: input.descriptor.exportName,
    configurationJson: input.descriptor.configurationJson,
    capabilities: Object.freeze([...input.descriptor.capabilities]),
  })
  const context = Object.freeze({
    appHome: input.context.appHome,
    instanceRef: input.context.instanceRef,
    configurationJson: descriptor.configurationJson,
  })
  // RFC-541: the Worker entry hands its effect-module loader in (the hosted root maps its symbolic name); without one the
  // descriptor's module is an ordinary import. The platform Worker still imports no deployment or business module itself.
  const importer =
    input.importModule ??
    ((specifier: string): Promise<Record<string, unknown>> => import(specifier))
  let environment: MaintenanceWorkerEffectsEnvironment<Selection> | undefined
  let disposal: Promise<void> | undefined
  let closing = false
  const constructed = (async () => {
    const module = await importer(descriptor.moduleSpecifier)
    const factory = module[descriptor.exportName]
    if (typeof factory !== 'function') throw new Error('maintenance-worker-effects-factory-missing')
    environment = await (factory as MaintenanceWorkerEffectsFactory<Selection>)(context)
    return environment
  })()
  const ready = constructed.then((value) => {
    if (closing) throw new Error('maintenance-worker-effects-scope-disposing')
    return input.selectEffects(value, descriptor.capabilities)
  })
  // The Worker immediately awaits readiness; disposal may also wait after a failure.
  void ready.catch(() => {})
  return Object.freeze({
    ready,
    dispose() {
      closing = true
      disposal ??= (async () => {
        await constructed.catch(() => undefined)
        if (environment !== undefined) {
          assertMaintenanceWorkerEffectMethods(environment, ['dispose'], 'environment')
          await environment.dispose()
        }
      })()
      return disposal
    },
  })
}
