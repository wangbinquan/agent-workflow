// RFC-739 (design §6): what a maintenance worker gets of the effect module its deployment names used to be one long `switch` in
// the assembly root. The checks are platform's now and the assembly states a table: how each family is checked, and which
// families stand in for each other. Guarded here: every refusal the switch had, with its code — a module that built a family
// without something the worker calls has to be refused before any job runs, not in the middle of one.
// RFC-749 changed what the worker calls on two families: the staged files of one skill write are given up by the name of that
// write (`discardSkillStage`), and only records of v0.19, which nobody takes further any more, needed the folder of a skill
// (`root`).
import { describe, expect, test } from 'bun:test'
import {
  openMaintenanceWorkerEffectsScope,
  type MaintenanceWorkerEffectsSelections,
} from '@/bootstrap/maintenanceWorkerEffects'
import {
  createMaintenanceWorkerEffectsSelector,
  effectMethods,
  effectModuleLoader,
  effectPart,
  effectTexts,
  everyEffectCheck,
  type MaintenanceWorkerEffectCheck,
} from '@/platform/background/maintenanceWorkerEffects'

const method = () => undefined
const incomplete = (family: string) => `maintenance-worker-effects-incomplete:${family}`

interface Families {
  readonly files?: unknown
  readonly archive?: unknown
  readonly recovery?: unknown
  readonly recoveryContent?: unknown
}

function selector(looked: string[] = []) {
  const check =
    (...methods: readonly string[]): MaintenanceWorkerEffectCheck =>
    (value, family) => {
      looked.push(family)
      effectMethods(...methods)(value, family)
    }
  return createMaintenanceWorkerEffectsSelector<Families>({
    families: {
      files: check('list', 'remove'),
      archive: check('move'),
      recovery: check('resume'),
      recoveryContent: check('read'),
    },
    notTogether: [['recovery', 'recoveryContent']],
  })
}
const built = {
  files: { list: method, remove: method },
  archive: { move: method },
  recovery: { resume: method },
  recoveryContent: { read: method },
  dispose: method,
}

describe('the selection of one worker', () => {
  test('holds the families its descriptor names, as they were built, and no other', () => {
    const selection = selector()(built, ['archive', 'files'])
    expect(Object.keys(selection)).toEqual(['archive', 'files'])
    expect(selection.files).toBe(built.files)
    expect(selection.archive).toBe(built.archive)
    expect(Object.isFrozen(selection)).toBe(true)
  })

  test('an environment that cannot be released is refused before anything is looked at', () => {
    const looked: string[] = []
    const { dispose: _left, ...rest } = built
    expect(() => selector(looked)(rest as never, ['files'])).toThrow(incomplete('environment'))
    expect(looked).toEqual([])
  })

  for (const [what, capabilities] of [
    ['nothing at all', []],
    ['one family twice', ['files', 'files']],
    ['two families that stand in for each other', ['files', 'recovery', 'recoveryContent']],
  ] as const)
    test(`a descriptor that names ${what} is refused before any family is looked at`, () => {
      const looked: string[] = []
      expect(() => selector(looked)(built, capabilities)).toThrow(
        'maintenance-worker-effects-invalid-selection',
      )
      expect(looked).toEqual([])
    })

  test('either of two families that stand in for each other can be selected alone', () => {
    expect(selector()(built, ['recovery'])).toEqual({ recovery: built.recovery })
    expect(selector()(built, ['recoveryContent'])).toEqual({
      recoveryContent: built.recoveryContent,
    })
  })

  test('a family nobody knows is refused by name, also when every object has a member of that name', () => {
    for (const unknown of ['plugins', 'constructor', 'dispose'])
      expect(() => selector()(built, [unknown])).toThrow(
        `maintenance-worker-effects-unknown-selection:${unknown}`,
      )
  })

  test('a family that is missing or lacks a method is refused by the name of the family', () => {
    for (const files of [
      undefined,
      null,
      'files',
      {},
      { list: method },
      { list: method, remove: 1 },
    ])
      expect(() => selector()({ ...built, files }, ['files'])).toThrow(incomplete('files'))
  })
})

describe('the checks a family is stated with', () => {
  const passes = (check: MaintenanceWorkerEffectCheck, value: unknown) => check(value, 'family')

  test('methods count wherever the object has them: its own, its class, a callable with members', () => {
    class Files {
      list() {}
    }
    const callable = Object.assign(() => undefined, { list: method })
    for (const value of [{ list: method }, new Files(), callable])
      expect(() => passes(effectMethods('list'), value)).not.toThrow()
  })

  test('texts have to be texts', () => {
    const check = effectTexts('runsDir', 'logsDir')
    expect(() => passes(check, { runsDir: 'runs', logsDir: '' })).not.toThrow()
    for (const value of [undefined, null, { runsDir: 'runs' }, { runsDir: 'runs', logsDir: 7 }])
      expect(() => passes(check, value)).toThrow(incomplete('family'))
  })

  test('a part is refused under its own name when it has one to report, else under the name of the family', () => {
    const named = effectPart('scratch', effectMethods('restore'), 'scratch')
    const unnamed = effectPart('content', effectMethods('read'), null)
    for (const value of [undefined, {}, { scratch: {}, content: {} }]) {
      expect(() => passes(named, value)).toThrow(incomplete('family-scratch'))
      expect(() => passes(unnamed, value)).toThrow(new RegExp(`${incomplete('family')}$`))
    }
    const whole = { scratch: { restore: method }, content: { read: method } }
    expect(() => passes(everyEffectCheck(named, unnamed), whole)).not.toThrow()
  })

  test('of several checks the first that refuses is the one reported', () => {
    const check = everyEffectCheck(
      effectMethods('filesystem'),
      effectPart('scratch', effectMethods('restore'), 'scratch'),
    )
    expect(() => passes(check, {})).toThrow(new RegExp(`${incomplete('family')}$`))
    expect(() => passes(check, { filesystem: method })).toThrow(incomplete('family-scratch'))
  })
})

describe('the families of the daemon', () => {
  type Family = keyof MaintenanceWorkerEffectsSelections
  type Built = { readonly [Name in string]: Built | (() => undefined) | string }
  const methods = (...names: readonly string[]): Built =>
    Object.fromEntries(names.map((name) => [name, method]))

  /** Everything the worker's jobs call on each family, and what a family is called when a part of it is missing. */
  const WHOLE: { readonly [Name in Family]-?: Built } = {
    contentStore: methods('put', 'read', 'release'),
    objectPublications: methods('run'),
    databaseBackups: methods('prune'),
    eventsArchive: methods('recover', 'archive'),
    databaseWrites: methods('assertHeld'),
    workspaceMaintenance: {
      filesystem: method,
      preparation: methods('create'),
      scratch: methods('prepare', 'restore', 'cleanup'),
    },
    intentScratch: methods('staleTurnIds', 'remove'),
    intentArtifactContent: methods(
      'pluginExists',
      'discardPlugin',
      'publishSkill',
      'discardSkill',
      'discardSkillStage',
    ),
    taskArchive: {
      content: methods(
        'resolve',
        'exists',
        'list',
        'createDirectory',
        'remove',
        'move',
        'appendText',
        'writeText',
        'restoreMovedDirectories',
        'releaseTaskStorage',
      ),
      locations: { archiveDir: 'archives', runsDir: 'runs', logsDir: 'logs' },
    },
    resourcePackageRecovery: methods('rollForward', 'compensate'),
    resourcePackageRecoveryContent: methods(
      'live',
      'version',
      'staged',
      'candidate',
      'normalize',
      'parent',
      'storedReference',
      'assertManaged',
      'acquire',
    ),
    pluginGenerationGc: methods('hasCandidates', 'collect'),
    scriptEnvironments: methods('list'),
  }
  const REPORTED: Readonly<Record<string, string>> = {
    'workspaceMaintenance.preparation': 'workspaceMaintenance-preparation',
    'workspaceMaintenance.scratch': 'workspaceMaintenance-scratch',
    'taskArchive.locations': 'taskArchive-locations',
  }

  /** The value without one of its members, for every member at any depth, and under which name its lack is reported. */
  function lacking(
    family: string,
    value: Built,
  ): { readonly what: string; value: Built; as: string }[] {
    return Object.entries(value).flatMap(([name, member]) => {
      const { [name]: _left, ...rest } = value
      const without = { what: `${family}.${name}`, value: rest, as: family }
      if (typeof member !== 'object') return [without]
      const part = `${family}.${name}`
      const reported = REPORTED[part] ?? family
      return [
        { ...without, as: reported },
        ...Object.keys(member).map((inner) => {
          const { [inner]: _gone, ...others } = member
          return {
            what: `${part}.${inner}`,
            value: { ...value, [name]: others },
            as: reported,
          }
        }),
      ]
    })
  }

  async function select(family: Family, value: Built): Promise<string | object> {
    const scope = openMaintenanceWorkerEffectsScope({
      descriptor: {
        moduleSpecifier: 'fixture:effects',
        exportName: 'createEffects',
        configurationJson: '{}',
        capabilities: [family],
      },
      context: { appHome: 'fixture-home', instanceRef: 'fixture-instance' },
      importModule: async () => ({ createEffects: () => ({ [family]: value, dispose() {} }) }),
    })
    try {
      return await scope.ready
    } catch (error) {
      return (error as Error).message
    } finally {
      await scope.dispose()
    }
  }

  for (const [family, whole] of Object.entries(WHOLE) as [Family, Built][])
    test(`${family}: complete it is selected; without any one of its members it is refused`, async () => {
      expect(await select(family, whole)).toEqual({ [family]: whole })
      const cases = lacking(family, whole)
      expect(cases.length).toBeGreaterThan(0)
      for (const { what, value, as } of cases)
        expect([what, await select(family, value)]).toEqual([what, incomplete(as)])
    })
})

describe('where an effect module is loaded from', () => {
  test('a name the deployment states is loaded by it; anything else is an ordinary import', async () => {
    const loaded: string[] = []
    const load = effectModuleLoader({
      'aw:fixture': async () => {
        loaded.push('fixture')
        return { createEffects: 'the fixture' }
      },
    })
    expect(await load('aw:fixture')).toEqual({ createEffects: 'the fixture' })
    expect(loaded).toEqual(['fixture'])
    expect(await load('node:path')).toHaveProperty('basename')
    expect(loaded).toEqual(['fixture'])
    // A name every object has is not a name the deployment stated.
    await expect(load('constructor')).rejects.toThrow()
  })
})
