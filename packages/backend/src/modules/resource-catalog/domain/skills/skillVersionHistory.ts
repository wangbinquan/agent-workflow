/** One recorded version of a skill, as far as its history is concerned. */
export interface SkillHistoryVersion {
  readonly versionIndex: number
  readonly contentHash: string | null
}

/**
 * What is wrong with a skill's recorded history, `null` when nothing is: every version from 1 to the current one has to be
 * there, once, with the digest its files are checked against.
 */
export function skillHistoryDefect(
  contentVersion: number,
  versions: readonly SkillHistoryVersion[],
): string | null {
  const current = versions.find((version) => version.versionIndex === contentVersion)
  if (current === undefined || current.contentHash === null) return 'no current version row / hash'
  const indices = versions.map((version) => version.versionIndex).sort((a, b) => a - b)
  if (
    indices.length !== contentVersion ||
    indices.some((version, offset) => version !== offset + 1)
  )
    return 'version history is not the complete 1..contentVersion sequence'
  const unhashed = versions.find((version) => version.contentHash === null)
  return unhashed === undefined ? null : `version ${unhashed.versionIndex} has no content hash`
}
