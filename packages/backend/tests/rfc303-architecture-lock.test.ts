// RFC-303 / RFC-294 architecture ratchet: provider integration invokes the task-execution participant with an effect it cannot
// aim at a task of its choice, and stays away from the workspace paths. Internal termination identity and fences also stay out
// of the public task request/response wire schemas. (That integration reaches task-execution only through its public contract
// holds for every context: rfc376-structural-guards.)
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { backendUnits, moduleLocation } from './architecture/census'

const REPO = resolve(import.meta.dir, '..', '..', '..')
const read = (path: string) => readFileSync(resolve(REPO, 'packages', path), 'utf8')

const INSTALLATION_PATHS = /from ['"]@\/platform\/configuration\/installationPaths['"]/

/** The member names of one exported type, in order. */
function membersOf(source: string, name: string): string[] {
  const body = source.match(
    new RegExp(`export (?:type|interface) ${name}\\b[^{]*\\{\\n([\\s\\S]*?)\\n\\}`),
  )?.[1]
  return [...(body ?? '').matchAll(/^ {2}(\w+)[?(:]/gm)].map((member) => member[1]!)
}

describe('RFC-303 architecture locks', () => {
  test('integration does not reach for the installation paths outside its composition', () => {
    const units = backendUnits(REPO).filter(
      (unit) => moduleLocation(unit.path)?.context === 'integration',
    )
    expect(units.length).toBeGreaterThanOrEqual(150)
    expect(
      units
        .filter((unit) => !moduleLocation(unit.path)!.rest.startsWith('composition/'))
        .filter((unit) => INSTALLATION_PATHS.test(unit.text))
        .map((unit) => unit.path),
    ).toEqual([])
  })

  test('the cross-context command cannot select a task; the receipt says what happened, nothing of the run', () => {
    const source = read(
      'backend/src/modules/task-execution/application/applySourceTerminationEffect.ts',
    )
    expect(membersOf(source, 'TaskSourceTerminationEffectInput')).toEqual([
      'effectId',
      'binding',
      'streamRevision',
      'kind',
      'deliveryId',
    ])
    expect(membersOf(source, 'TaskSourceTerminationReceipt')).toEqual([
      'taskId',
      'priorStatus',
      'fenceOutcome',
      'cancelOutcome',
      'releaseOutcome',
      'errorCode',
    ])
    expect(membersOf(source, 'TaskSourceTerminationParticipant')).toEqual(['apply'])
  })

  test('task HTTP wire schemas expose no internal binding, fence, capability, or effect revision', () => {
    const sources = [
      read('shared/src/schemas/task.ts'),
      read('backend/src/modules/task-execution/inbound/http/taskRoutes.ts'),
      // RFC-588: the task workspace-insight endpoints (split out of the task routes) are task HTTP too.
      read('backend/src/modules/workspace-insight/inbound/http/taskWorkspaceInsightRoutes.ts'),
    ].join('\n')
    for (const internalName of [
      'sourceTerminationBinding',
      'sourceTerminationFence',
      'sourceTerminationEffectRev',
      'SourceTerminationEffectCapability',
    ]) {
      expect(sources).not.toContain(internalName)
    }
  })

  test('negative control: a made-up import and a made-up member are seen', () => {
    expect(
      INSTALLATION_PATHS.test(
        "import { worktreePath } from '@/platform/configuration/installationPaths'",
      ),
    ).toBe(true)
    expect(INSTALLATION_PATHS.test("import { log } from '@/platform/logging/logger'")).toBe(false)
    expect(
      membersOf(
        'export type SampleInput = Readonly<{\n  effectId: string\n  taskId?: string\n  stop(): void\n}>\n',
        'SampleInput',
      ),
    ).toEqual(['effectId', 'taskId', 'stop'])
  })
})
