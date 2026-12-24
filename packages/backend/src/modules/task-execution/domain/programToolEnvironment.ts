/**
 * What a program tool finds in its environment, besides the contract input. The trial run before publishing and the real
 * run both take it from here: a program that reads one of these variables must not fail its trial over a variable that
 * only the real run sets, nor pass the trial and miss one later.
 */
export function programToolEnvironment(input: {
  readonly parametersJson: string
  /** The connection the tool is bound to; null when it needs none, and in a trial run. */
  readonly connectionRef: unknown
  /** The slot of the work item the tool fills; empty in a trial run, which has no work item. */
  readonly toolSlotRef: string
  readonly materialInstructions?: string | null
}): Record<string, string> {
  return {
    DIGITAL_EMPLOYEE_TOOL_PARAMETERS_JSON: input.parametersJson,
    DIGITAL_EMPLOYEE_TOOL_CONNECTION_REF_JSON: JSON.stringify(input.connectionRef ?? null),
    DIGITAL_EMPLOYEE_TOOL_SLOT: input.toolSlotRef,
    ...(input.materialInstructions
      ? { DIGITAL_EMPLOYEE_MATERIAL_INSTRUCTIONS: input.materialInstructions }
      : {}),
  }
}
