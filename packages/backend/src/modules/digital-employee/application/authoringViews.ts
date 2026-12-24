// RFC-737: what the pages see of tools, job templates and employees. A platform tool has no row of its own: it is public,
// belongs to nobody and cannot be edited.
import type { DigitalEmployeeAuthoringService } from './authoringService'
import type { createEmployeeDefinitionViewProjection } from './employeeDefinitionView'
import type {
  DigitalEmployeeCommands,
  DigitalEmployeeQueries,
  JobTemplateView,
  ToolRegistrationView,
} from './ports/digitalEmployeeModule'

export function toolView(
  record: Awaited<ReturnType<DigitalEmployeeAuthoringService['listTools']>>[number],
): ToolRegistrationView {
  return {
    id: record.id,
    typeRef: record.typeRef,
    workItemRef: record.workItemRef,
    content: record.content,
    validationReceipt: record.validationReceipt,
    publishedRevision: record.publishedRevision,
    state:
      record.retiredAt !== null
        ? 'retired'
        : record.publishedRevision === null
          ? 'draft'
          : 'published',
    origin: record.origin ?? 'custom',
    editable: record.origin !== 'platform',
    selection: record.selection ?? 'selectable',
    ownerUserId: record.origin === 'platform' ? null : record.ownerUserId,
    visibility: record.origin === 'platform' ? 'public' : record.visibility,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

export function jobView(
  record: Awaited<ReturnType<DigitalEmployeeAuthoringService['listJobTemplates']>>[number],
): JobTemplateView {
  return {
    id: record.id,
    typeRef: record.typeRef,
    name: record.name,
    draft: record.draft,
    publishedRevision: record.publishedRevision,
    ownerUserId: record.ownerUserId,
    visibility: record.visibility,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

type EmployeeViewProjection = ReturnType<typeof createEmployeeDefinitionViewProjection>

export function createAuthoringQueries(
  service: DigitalEmployeeAuthoringService,
  employeeView: EmployeeViewProjection,
): Pick<
  DigitalEmployeeQueries,
  | 'listTypes'
  | 'getType'
  | 'getAuthoringManifest'
  | 'listTools'
  | 'getToolAuthoring'
  | 'listJobTemplates'
  | 'listEmployees'
  | 'listLaunchableEmployees'
  | 'getEmployee'
> {
  return {
    listTypes: () => service.listTypes(),
    getType: (ref) => service.getType(ref),
    getAuthoringManifest: (ref) => service.getAuthoringManifest(ref),
    listTools: async (ref, workItemRef) =>
      (await service.listTools(ref, workItemRef)).map(toolView),
    getToolAuthoring: async (input) => {
      const authoring = await service.getToolAuthoring(input)
      return { ...toolView(authoring.record), body: authoring.body }
    },
    listJobTemplates: async (ref) => (await service.listJobTemplates(ref)).map(jobView),
    listEmployees: async (ref) =>
      await Promise.all((await service.listEmployeeDefinitions(ref)).map(employeeView)),
    listLaunchableEmployees: async () =>
      await Promise.all((await service.listLaunchableEmployeeDefinitions()).map(employeeView)),
    getEmployee: async (id) => await employeeView(await service.getEmployeeDefinition(id)),
  }
}

/** The person who creates a tool, a job template or an employee owns it. */
export function createAuthoringCommands(
  service: DigitalEmployeeAuthoringService,
  employeeView: EmployeeViewProjection,
): DigitalEmployeeCommands {
  return {
    createTool: async (input) =>
      toolView(
        await service.createTool({
          typeRef: input.typeRef,
          workItemRef: input.workItemRef,
          body: input.body,
          ownerUserId: input.actorUserId,
        }),
      ),
    updateTool: async (input) => toolView(await service.updateTool(input)),
    validateTool: async (input) => toolView(await service.validateTool(input)),
    publishTool: async (input) => (await service.publishTool(input)).ref,
    retireTool: (input) => service.retireTool(input),
    createJobTemplate: async (input) =>
      jobView(
        await service.createJobTemplate({
          typeRef: input.typeRef,
          body: input.body,
          ownerUserId: input.actorUserId,
          adapterVisibilitySubject: input.adapterVisibilitySubject,
        }),
      ),
    updateJobTemplate: async (input) => jobView(await service.updateJobTemplate(input)),
    publishJobTemplate: (input) => service.publishJobTemplate(input),
    createEmployee: async (input) =>
      await employeeView(
        await service.createEmployeeDefinition({
          typeRef: input.typeRef,
          body: input.body,
          ownerUserId: input.actorUserId,
          adapterVisibilitySubject: input.adapterVisibilitySubject,
        }),
      ),
    updateEmployee: async (input) =>
      await employeeView(await service.updateEmployeeDefinition(input)),
  }
}
