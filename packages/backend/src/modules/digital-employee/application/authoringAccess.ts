// RFC-737: whom an employee, a tool or a job template belongs to and whether everybody may see it. The routes ask before
// they read or change one, so the answer must exist for every row that exists.
import type {
  DigitalEmployeeAuthoringPersistence,
  DigitalEmployeePlatformToolCatalog,
} from './ports/authoringStore'
import type { DigitalEmployeeQueries } from './ports/digitalEmployeeModule'

interface ArchivableAclRow {
  readonly id: string
  readonly name: string
  readonly ownerUserId: string | null
  readonly visibility: 'private' | 'public'
  readonly archivedAt: number | null
}

/** An archived row counts as gone, the same as on the detail page (404). */
function liveAcl(record: ArchivableAclRow | null) {
  if (record === null || record.archivedAt !== null) return null
  return {
    id: record.id,
    name: record.name,
    ownerUserId: record.ownerUserId,
    visibility: record.visibility,
  }
}

export function createAuthoringAccessQueries(input: {
  readonly store: Pick<
    DigitalEmployeeAuthoringPersistence,
    'getEmployeeDefinitionAcl' | 'getToolAcl' | 'getJobTemplateAcl'
  >
  readonly platformTools: Pick<DigitalEmployeePlatformToolCatalog, 'isPlatformTool'>
}): Pick<DigitalEmployeeQueries, 'getEmployeeAcl' | 'getToolAcl' | 'getJobTemplateAcl'> {
  const { store, platformTools } = input
  return {
    // 走 store 的**窄查询**（只选三列，不解析配置内容）：
    //   - service.getEmployeeDefinition 对 currentRevision === null 的半成品行抛 not-found；
    //   - store.getEmployeeDefinition 会 zod 解析 configuration_json，内容不合 schema 时抛。
    // 授权判据必须对**任何存在的行**可答，否则那些行会从「谁都改不动」退化成 500 甚至绕过判据。
    getEmployeeAcl: async (id) => liveAcl(await store.getEmployeeDefinitionAcl(id)),
    getToolAcl: async (id) => {
      if (platformTools.isPlatformTool(id)) {
        return {
          id,
          name: id,
          ownerUserId: null,
          visibility: 'public',
          builtin: true,
          retiredAt: null,
        }
      }
      const record = await store.getToolAcl(id)
      return record === null ? null : { ...record, builtin: false }
    },
    getJobTemplateAcl: async (id) => liveAcl(await store.getJobTemplateAcl(id)),
  }
}
