// RFC-544 — 内建员工模板的 ID、升级映射与工具配置（RFC-294 W9-D）。它们随发布写进用户的库，改一个就断了已有实例的升级，所以逐条钉住。
import { describe, expect, test } from 'bun:test'
import {
  DEVELOPMENT_DIGITAL_EMPLOYEE_AGENT_TEMPLATE_IDS_V2,
  DEVELOPMENT_PIPELINE_CLASSIFIER_DEFAULT_CATEGORIES_V2,
} from '@/modules/development-automation/domain/developmentAgentTemplatesV2'
import * as legacy from '@/modules/development-automation/domain/legacyDigitalEmployeeAgentTemplates'

describe('RFC-544 ③ 模板的结局不变', () => {
  test('合并的全部 ID、升级映射与工具配置', () => {
    const legacyIds = legacy.LEGACY_DIGITAL_EMPLOYEE_AGENT_TEMPLATE_IDS
    expect(legacyIds).toHaveLength(8)
    expect(DEVELOPMENT_DIGITAL_EMPLOYEE_AGENT_TEMPLATE_IDS_V2).toHaveLength(8)
    expect(legacy.DIGITAL_EMPLOYEE_AGENT_TEMPLATE_IDS).toEqual([
      ...legacyIds,
      ...DEVELOPMENT_DIGITAL_EMPLOYEE_AGENT_TEMPLATE_IDS_V2,
    ])
    expect(new Set(legacy.DIGITAL_EMPLOYEE_AGENT_TEMPLATE_IDS).size).toBe(16)
    legacyIds.forEach((id, index) =>
      expect(legacy.digitalEmployeeBuiltinAgentSuccessorId(id)).toBe(
        DEVELOPMENT_DIGITAL_EMPLOYEE_AGENT_TEMPLATE_IDS_V2[index]!,
      ),
    )
    expect(legacy.digitalEmployeeBuiltinAgentSuccessorId('not-a-template')).toBeNull()
    const configured = DEVELOPMENT_DIGITAL_EMPLOYEE_AGENT_TEMPLATE_IDS_V2.filter(
      (id) => legacy.digitalEmployeeBuiltinToolConfiguration(id) !== null,
    )
    expect(configured).toEqual([DEVELOPMENT_DIGITAL_EMPLOYEE_AGENT_TEMPLATE_IDS_V2[1]])
    expect(
      legacy.digitalEmployeeBuiltinToolConfiguration(
        DEVELOPMENT_DIGITAL_EMPLOYEE_AGENT_TEMPLATE_IDS_V2[1],
      ),
    ).toEqual({ dispatchRouteDefinitions: DEVELOPMENT_PIPELINE_CLASSIFIER_DEFAULT_CATEGORIES_V2 })
    expect(legacy.DIGITAL_EMPLOYEE_AGENT_TEMPLATES.map((template) => template.id)).toEqual([
      ...legacyIds,
    ])
  })
})
