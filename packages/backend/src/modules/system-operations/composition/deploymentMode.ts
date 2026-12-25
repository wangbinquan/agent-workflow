// RFC-739: how a deployment is chosen by name, and the refusal of an operation it does not offer. Only `selectDeployment`
// (`bootstrap/deployment.ts`) reads the mode.
export { readDeploymentMode, unavailableOperation } from '../infrastructure/deploymentMode'
