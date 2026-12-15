import type {
  CapabilityGroupSummary,
  CapabilityResource,
  CapabilityUnit,
} from '@agent-workflow/shared'
import { sha256Hex } from '@/platform/contracts/hash'
import type { CapabilityGroupRevision } from '@agent-workflow/shared'
export interface GroupRecord {
  id: string
  user: string
  scope: string
  versions: CapabilityGroupRevision[]
  requests: Record<string, { digest: string; version: number }>
}

export function groupSummary(row: GroupRecord): CapabilityGroupSummary {
  const v = row.versions.at(-1)!
  return {
    id: v.id,
    name: v.name,
    version: v.version,
    updatedAt: v.savedAt,
    members: v.members.map(({ type, id, source, proposal }) => ({
      type,
      id,
      source,
      ...(proposal ? { proposal } : {}),
    })),
  }
}
export function groupVersions(items: CapabilityGroupSummary[]) {
  return sha256Hex(JSON.stringify(items.map((g) => [g.id, g.version]).sort()))
}
export function unitTotals(groups: ReadonlyArray<{ members: CapabilityResource[] }>) {
  const all = new Map<string, CapabilityUnit>(),
    overlaps = new Set<string>()
  for (const g of groups) {
    const seen = new Set<string>()
    for (const resource of g.members)
      for (const unit of resource.units) {
        const key = unit.type + '/' + unit.unitId
        if (seen.has(key)) continue
        seen.add(key)
        if (all.has(key)) overlaps.add(key)
        all.set(key, unit)
      }
  }
  return {
    teamTotal: all.size,
    interventions: [...all.values()].reduce((n, u) => n + u.interventions, 0),
    overlaps: [...overlaps].map((k) => all.get(k)!),
  }
}
