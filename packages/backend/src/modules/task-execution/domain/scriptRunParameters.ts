// What a script run records when its process starts (`node_run_configs.runtime_params_json`).

export interface ScriptRunParameters {
  readonly interpreter: string
  readonly interpreterVersion: string
  /** The dependency environment it runs with; null without dependencies. */
  readonly depsHash: string | null
}

export function scriptRunParametersJson(parameters: ScriptRunParameters): string {
  return JSON.stringify({ script: parameters })
}

/** The environment recorded by a script run; null for one without, and for the parameters of any other run. */
export function recordedDepsHash(runtimeParamsJson: string): string | null {
  let recorded: { readonly script?: { readonly depsHash?: unknown } | null } | null
  try {
    recorded = JSON.parse(runtimeParamsJson)
  } catch {
    return null
  }
  const hash = recorded?.script?.depsHash
  return typeof hash === 'string' ? hash : null
}
