import type { RuntimeKind } from '../../public/types'
import type { AgentInvocationProtocol } from '../../application/ports/agentProtocol'
import type { AgentMaterialEvidenceCapabilities } from '../../application/ports/agentMaterial'
import type { AgentMaterialEvidence } from '../../application/ports/agentMaterialEvidence'
import {
  createLocalAgentMaterialCompiler,
  createNativeAgentMaterialReferences,
  type NativeAgentMaterialContents,
  type NativeAgentMaterialFixture,
} from './agentMaterialCompiler'
import {
  createLocalAgentMaterialEvidence,
  type NativeAgentMaterialEvidenceScope,
} from './agentMaterialEvidence'
import { bindNativeAgentProtocol } from './agentProtocol'
import { buildOpencodeNativeMaterial } from './opencodeAgentMaterial'
import { buildClaudeNativeMaterial } from './claudeAgentMaterial'
import { getRuntimeDriver } from '../drivers'

/** A native bootstrap selects this definition, then opens a compiler for one
 * owner-bound content scope. The compiler calls the existing material body;
 * the legacy buildSpawn compilation facade is never called again. */
export interface LocalAgentMaterialDefinition {
  readonly protocol: AgentInvocationProtocol
  /** RFC-489: the run's evidence over this protocol's driver hooks; the caller gives the run's scope. */
  evidence(scope: NativeAgentMaterialEvidenceScope): AgentMaterialEvidence
  /** RFC-489: the material reference of one native plan (the compiler's own reference when it compiled the plan).
   * RFC-491: a wrapped plan given its source plan takes the source's reference. */
  materialReference(plan: object, sourcePlan?: object): string
  createCompiler(
    contents: NativeAgentMaterialContents,
    fixture?: NativeAgentMaterialFixture,
  ): ReturnType<typeof createLocalAgentMaterialCompiler>
}

// The native root owns the complete protocol-to-material pairing. Keyed by the domain's kinds, like DRIVERS: a kind
// without a material builder does not compile.
const nativeMaterialBuilders: Record<RuntimeKind, typeof buildOpencodeNativeMaterial> = {
  opencode: buildOpencodeNativeMaterial,
  'claude-code': buildClaudeNativeMaterial,
}

export function selectLocalAgentMaterialDefinition(
  kind: RuntimeKind,
): LocalAgentMaterialDefinition {
  // Refuses an unknown kind (RFC-282 决策 13), so the table below is read with a registered kind only.
  const driver = getRuntimeDriver(kind)
  const buildNative = nativeMaterialBuilders[kind]
  // RFC-535: this definition's reference table — its compilers record into it and `materialReference` reads it (one
  // run compiles and references through the same definition).
  const references = createNativeAgentMaterialReferences()
  return {
    protocol: bindNativeAgentProtocol(driver),
    evidence: (scope) => createLocalAgentMaterialEvidence({ hooks: driver, scope }),
    materialReference: (plan, sourcePlan) => references.reference(plan, sourcePlan),
    createCompiler(contents, fixture) {
      const evidenceCapabilities: AgentMaterialEvidenceCapabilities = {
        usageMeter: driver.usageMeter !== undefined,
        sessionCapture: true,
        inventory: driver.readInventory !== undefined,
        finalEvents: driver.drainFinalEvents !== undefined,
        liveCapture: driver.startLiveCapture !== undefined,
        sessionSinkCapture: driver.captureSessionsToSink !== undefined,
      }
      return createLocalAgentMaterialCompiler({
        protocol: kind,
        contents,
        buildNative,
        evidenceCapabilities,
        ...(fixture === undefined ? {} : { fixture }),
        references,
      })
    },
  }
}
