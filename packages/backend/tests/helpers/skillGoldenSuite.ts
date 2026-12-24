// RFC-738 — runs the recordings of `skillCatalogGoldens.ts` for some of its worlds against one fixture, or records them.
// The two test files that use it say why the recordings exist.
//
// `AW_RFC738_RECORD_GOLDENS=1` records anew, one engine after the other (then format the fixtures);
// `AW_RFC738_FULL_DUMP=<path>` also writes the full records, one file per engine, for reading a mismatch and for
// comparing two trees.
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { describeEachProvider } from './eachProvider'
import {
  lastSkillGoldenRecords,
  recordSkillGolden,
  skillGoldenScenarios,
  type SkillGoldenCall,
  type SkillGoldenWorld,
} from './skillCatalogGoldens'

const RECORD = process.env['AW_RFC738_RECORD_GOLDENS'] === '1'
const FULL_DUMP = process.env['AW_RFC738_FULL_DUMP']

type Engine = 'sqlite' | 'postgresql'
type Kept = Partial<SkillGoldenCall>
/** A call as the fixture keeps it: what the engines agree on, and beside it what is an engine's own. */
type Stored = Kept & { readonly call: string } & { readonly [engine in Engine]?: Kept }
type Goldens = Record<string, Record<string, readonly Stored[]>>

function keptOn(engine: Engine, stored: Stored): Kept {
  const { sqlite, postgresql, ...both } = stored
  return { ...both, ...(engine === 'sqlite' ? sqlite : postgresql) }
}
/** The recording of one engine laid over what the fixture has of the other. */
function merged(engine: Engine, recorded: SkillGoldenCall, stored: Stored | undefined): Stored {
  const other = engine === 'sqlite' ? 'postgresql' : 'sqlite'
  const theirs = stored?.call === recorded.call ? keptOn(other, stored) : {}
  const both: Record<string, unknown> = {}
  const own: Record<Engine, Record<string, unknown>> = { sqlite: {}, postgresql: {} }
  for (const field of ['call', 'answer', 'steps', 'digest', 'rows', 'files', 'logs'] as const) {
    const [mine, their] = [recorded[field], theirs[field]]
    if (field === 'call' || Bun.deepEquals(mine, their)) both[field] = mine
    else {
      own[engine][field] = mine
      own[other][field] = their
    }
  }
  const parts = Object.entries(own).filter(([, part]) =>
    Object.values(part).some((v) => v !== undefined),
  )
  return { ...both, ...Object.fromEntries(parts) } as unknown as Stored
}

const readJson = (path: string): Record<string, unknown> =>
  existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>) : {}

export function describeSkillGoldens(
  title: string,
  fixtureName: string,
  worlds: readonly SkillGoldenWorld[],
): void {
  const FIXTURE = join(import.meta.dir, '..', 'fixtures', fixtureName)
  const goldens = readJson(FIXTURE) as Goldens
  describe(`${title}: the fixture`, () => {
    test('has the scenarios of every world, and nothing that no scenario makes', () => {
      if (RECORD) return
      expect(
        Object.entries(goldens).map(([world, found]) => [world, Object.keys(found).sort()]),
      ).toEqual(worlds.map((world) => [world, [...skillGoldenScenarios(world)].sort()]))
    })

    test('says that both engines answer the same, leave the same files and log the same', () => {
      if (RECORD) return
      const differing = Object.entries(goldens).flatMap(([world, found]) =>
        Object.entries(found).flatMap(([scenario, calls]) =>
          calls
            .filter(({ sqlite, postgresql }) =>
              [sqlite, postgresql].some(
                (own) => own !== undefined && ('answer' in own || 'files' in own || 'logs' in own),
              ),
            )
            .map(({ call }) => `${world} / ${scenario} / ${call}`),
        ),
      )
      expect(differing).toEqual([])
    })
  })

  for (const world of worlds)
    describeEachProvider(`${title} (${world})`, (harness) => {
      for (const name of skillGoldenScenarios(world))
        test(
          name,
          async () => {
            const engine = harness.applicationBinding.provider
            const recorded = await recordSkillGolden(harness, world, name)
            if (FULL_DUMP !== undefined) {
              const path = `${FULL_DUMP}.${engine}.json`
              const dump = readJson(path)
              dump[`${world} / ${name}`] = lastSkillGoldenRecords()
              writeFileSync(path, `${JSON.stringify(dump, null, 1)}\n`)
            }
            if (RECORD) {
              const current = readJson(FIXTURE) as Goldens
              const before = current[world]?.[name] ?? []
              const now = recorded.map((call, index) => merged(engine, call, before[index]))
              const found = worlds.filter((w) => w === world || w in current)
              const next = Object.fromEntries(
                found.map((w) => [w, w === world ? { ...current[w], [name]: now } : current[w]]),
              )
              writeFileSync(FIXTURE, `${JSON.stringify(next, null, 1)}\n`)
              return
            }
            expect(recorded).toEqual(
              goldens[world]![name]!.map((stored) => keptOn(engine, stored)) as SkillGoldenCall[],
            )
          },
          120_000,
        )
    })
}
