import { AgentSkillRefSchema, type AgentSkillRef } from '@agent-workflow/shared'

/** RFC-395 II-a A5 源读者：II-b 转换器复用；保留字符串顺序、重复和空字符串。 */
export function decodeAgentReferenceIds(value: string | (() => string)): string[] {
  try {
    const decoded: unknown = JSON.parse(typeof value === 'function' ? value() : value)
    return Array.isArray(decoded)
      ? decoded.filter((entry): entry is string => typeof entry === 'string')
      : []
  } catch {
    return []
  }
}

export function decodeAgentSkillReferences(value: string): AgentSkillRef[] {
  try {
    const decoded: unknown = JSON.parse(value)
    if (!Array.isArray(decoded)) return []
    return decoded.flatMap((entry) => {
      const parsed = AgentSkillRefSchema.safeParse(entry)
      return parsed.success ? [parsed.data] : []
    })
  } catch {
    return []
  }
}
