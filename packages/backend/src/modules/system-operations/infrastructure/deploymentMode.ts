// RFC-370 v2 §3.1: `AW_DEPLOYMENT_MODE` chooses the deployment explicitly (never inferred from whichever platform variables
// happen to be present); standalone is the default.
type DeploymentEnvironment = Readonly<Record<string, string | undefined>>

export class DeploymentModeError extends Error {
  constructor(value: string) {
    super(`AW_DEPLOYMENT_MODE must be "standalone" or "crewstation", got ${JSON.stringify(value)}`)
    this.name = 'DeploymentModeError'
  }
}

export function readDeploymentMode(env: DeploymentEnvironment): 'standalone' | 'crewstation' {
  const value = env.AW_DEPLOYMENT_MODE?.trim() ?? ''
  if (value === '' || value === 'standalone') return 'standalone'
  if (value === 'crewstation') return 'crewstation'
  throw new DeploymentModeError(value)
}

/**
 * RFC-398: an automatic upgrade is for an installation of its own. Every other value, a mistyped one too, leaves the upgrade
 * to the operator (`manual-mode`); it is not refused here.
 */
export function offersAutomaticUpgrade(env: DeploymentEnvironment): boolean {
  return !env.AW_DEPLOYMENT_MODE || env.AW_DEPLOYMENT_MODE === 'standalone'
}

/** RFC-427: the one refusal for an operation the selected deployment does not offer. */
export class DeploymentOperationUnavailableError extends Error {
  constructor(operation: string, required: string) {
    super(`${operation} requires ${required} deployment`)
    this.name = 'DeploymentOperationUnavailableError'
  }
}

export function unavailableOperation(operation: string, required: string): () => Promise<never> {
  return async () => {
    throw new DeploymentOperationUnavailableError(operation, required)
  }
}
