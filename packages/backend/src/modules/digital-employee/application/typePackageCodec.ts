// RFC-737: a type package reaches this context as canonical JSON (`EmployeeTypePackageRegistration`). Its owner decodes it
// here: the descriptor once, and the answer of every callback before it can become authoring state.
import { utf16MaxLength } from '@agent-workflow/shared'
import { z } from 'zod'
import {
  contractValidationCheckSchema,
  employeeTypePackageDescriptorSchema,
  workContractSchema,
  type EmployeeTypeRuntimePackage,
} from '../domain/model'
import type { EmployeeTypePackageRegistration } from '../public/types'

const programUpgradeResultSchema = z
  .object({
    runtimeKind: z.enum(['bash', 'node', 'python']),
    source: z.string().min(1).check(utf16MaxLength(5_000_000)),
  })
  .strict()

export function decodeTypePackage(
  registration: EmployeeTypePackageRegistration,
): EmployeeTypeRuntimePackage {
  const upgradeProgramSourceJson = registration.upgradeProgramSourceJson?.bind(registration)
  return {
    descriptor: employeeTypePackageDescriptorSchema.parse(
      JSON.parse(registration.descriptorJson) as unknown,
    ),
    parseWorkScope(input) {
      return JSON.parse(registration.parseWorkScopeJson(JSON.stringify(input))) as unknown
    },
    summarizeWorkScope(scope, locale) {
      return registration.summarizeWorkScopeJson(JSON.stringify(scope), locale)
    },
    validateContractFixture(input) {
      return z
        .array(contractValidationCheckSchema)
        .parse(
          JSON.parse(registration.validateContractFixtureJson(JSON.stringify(input))) as unknown,
        )
    },
    ...(upgradeProgramSourceJson === undefined
      ? {}
      : {
          upgradeProgramSource(input) {
            const resultJson = upgradeProgramSourceJson(
              JSON.stringify({
                sourceContract: workContractSchema.parse(input.sourceContract),
                targetContract: workContractSchema.parse(input.targetContract),
                implementation: input.implementation,
                source: input.source,
              }),
            )
            return resultJson === null
              ? null
              : programUpgradeResultSchema.parse(JSON.parse(resultJson) as unknown)
          },
        }),
  }
}
