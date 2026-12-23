import type { DigitalEmployeeAuthoringAdapter } from '../ports/authoringStore'

export function createDigitalEmployeeResourceCatalogAclAdapters(
  store: Pick<DigitalEmployeeAuthoringAdapter, 'resourceAclIdentities'>,
) {
  return Object.freeze({
    employeeDefinition: store.resourceAclIdentities.employeeDefinition,
    employeeTool: store.resourceAclIdentities.employeeTool,
    employeeJobTemplate: store.resourceAclIdentities.employeeJobTemplate,
  })
}
