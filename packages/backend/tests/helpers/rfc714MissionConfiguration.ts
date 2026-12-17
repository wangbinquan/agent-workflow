// RFC-714: the legacy mission configuration of `rfc359-w14-legacy-mission-execution.test.ts` (a published action
// template, automation policy and digital employee routing Java repositories to one agent or script action), shared by
// the RFC-714 mission freeze cases.
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createActionTemplate,
  publishActionTemplate,
} from '@/modules/development-automation/application/commands/actionTemplateCommands'
import { defaultAutomationPolicyContent } from '@/modules/development-automation/domain/automationPolicy'
import { createActionTemplatePersistence } from '@/modules/development-automation/infrastructure/configResourceStore'
import {
  createAutomationPolicy,
  createDigitalEmployee,
  publishAutomationPolicy,
  publishDigitalEmployee,
} from './digitalEmployeeStore'

export async function publishLegacyMissionConfiguration(
  db: PersistenceDb,
  userId: string,
  executor:
    | { kind: 'agent'; agentRef: string }
    | { kind: 'script'; language: 'node'; scriptRef: string },
): Promise<string> {
  const store = createActionTemplatePersistence(db)
  const template = await createActionTemplate(
    { store, now: Date.now },
    {
      actorUserId: userId,
      name: 'legacy-java-action',
      capabilityId: 'change.implement',
      draft: {
        schemaVersion: 1,
        capabilityId: 'change.implement',
        capabilityContractVersion: 1,
        labels: [],
        compatibility: [],
        executor,
        runtimeProfileRef: 'rt',
        promptSupplement: 'Return the actual legacy mission action result.',
        skillRefs: [],
        mcpRefs: [],
        readOnlyResourceRefs: [],
        contextProfileRef: null,
        writablePathPolicyRef: null,
        additionalProtectedPathClasses: [],
        verificationProfileRef: 'vp',
        retryDefaults: { sameSession: 0, freshSession: 0 },
      },
    },
  )
  await publishActionTemplate({ store, now: Date.now }, { id: template.id, actorUserId: userId })
  const policy = await createAutomationPolicy(db, {
    name: 'legacy-execution-policy',
    ownerUserId: userId,
    draft: {
      ...defaultAutomationPolicyContent(),
      actionPriority: {
        rules: [
          {
            ruleId: 'implement-ready-java',
            when: [
              { kind: 'boolean-is', fact: 'requirement.bundleComplete', value: true },
              { kind: 'set-contains-any', fact: 'repository.languages', values: ['java'] },
              // The legacy policy explicitly admits only its first action.
              { kind: 'enum-equals', fact: 'action.lastOutcome', value: 'none' },
            ],
            capabilityId: 'change.implement',
          },
        ],
      },
    },
  })
  await publishAutomationPolicy(db, { id: policy.id, publishedBy: userId })
  const employee = await createDigitalEmployee(db, {
    name: 'legacy-execution-employee',
    ownerUserId: userId,
    draft: {
      schemaVersion: 1,
      description: 'Real legacy action execution fixture',
      supportedRepositoryFacts: [],
      capabilityRoutes: [
        {
          capabilityId: 'change.implement',
          rules: [
            {
              ruleId: 'java-route',
              when: [{ kind: 'set-contains-any', fact: 'repository.languages', values: ['java'] }],
              templateRef: { id: template.id, revision: 1 },
            },
          ],
          fallbackTemplateRef: null,
        },
      ],
      requirementSources: [],
      pipelineProviders: [],
      defaultPolicyRef: { id: policy.id, revision: 1 },
    },
  })
  await publishDigitalEmployee(db, { id: employee.id, publishedBy: userId })
  return employee.id
}
