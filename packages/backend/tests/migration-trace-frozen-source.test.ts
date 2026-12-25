// `db migration trace` opens the old database a second time. What it opens it with has to come from the records of the operation
// and of its run, not from whoever asks: an upgrade nobody attended accepted what an operator's run refuses, and completing an
// upgrade moves an old file into the folder of the operation. Taken from the asker, the question ends in a refusal that names
// something else. The answers after real upgrades are in migration-trace-grouped-rows (one that nobody attended) and in
// rfc395-production-source-manifest (an operator's); here the request itself is looked at, so every way an old database can lie
// is asked for without upgrading one.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { composeEpochSwitchMaterial } from '@/bootstrap/conversionRules'
import type {
  ContentInventoryPort,
  EpochSourcePort,
  EpochSwitchJournalPort,
  MigrationMetaReadPort,
} from '@/modules/system-operations/application/ports/epochSwitch'
import type { EpochSwitchJournal } from '@/modules/system-operations/domain/epochSwitch/model'
import { recordedPathToday } from '@/modules/system-operations/domain/epochSwitch/recordedPlaces'
import { createEpochTrace } from '@/modules/system-operations/infrastructure/epochSwitch/conversionTrace'
import { pathInMovedFolder } from '@/platform/content/locations/movedFolder'
import type {
  ContentRootSpec,
  EpochSwitchArtifactPort,
  FrozenSourceHandle,
  MigrationRun,
} from '@/platform/persistence/migration/run/types'

const OPERATION = 'dbm_e2_asked'
const RUN = 'emr_asked'
const POINTER = '{"payload":{"generationId":"dbg_of_the_old_release"}}'
const THIS_FAR = new Error('this far and no further')
const BINDING = {
  sourceWatermark: 'sha256:current',
  preUpgradeWatermark: 'sha256:before',
  sourceGenerationId: 'dbg_of_the_old_release',
}
const EMPTY = [{ table: 'left_empty' }] as unknown as MigrationRun['emptyTables']
const ARCHIVE = { kind: 'retained-epoch1-archive', path: '/kept', digest: 'sha256:kept' } as const
/** The copy the operation's artifact store keeps of a backup that was restored. */
const COPY = '/the/copy/of/the/backup'

const HOME_CONTENT: ContentRootSpec = {
  kind: 'app-home',
  root: '/the/installation',
  runsSupplied: true,
  objects: 'none',
}
const STORE: EpochSwitchArtifactPort = {
  put: () => Promise.reject(new Error('a trace keeps nothing')),
  get: async (name, digest) => `${name} ${digest}`,
}

let home: string
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'aw-trace-source-'))
})
afterAll(() => rmSync(home, { recursive: true, force: true }))

async function* none(): AsyncGenerator<never> {}

/** Asks about a row the receipts know nothing of, up to the moment its content would be opened, and answers what was opened. */
let operations = 0
async function opened(given: {
  readonly location: (operationRoot: string) => EpochSwitchJournal['payload']['source']['location']
  readonly contentRoot?: ContentRootSpec
  /** The folder of the installation when it is asked; the recorded one unless it was moved since. */
  readonly today?: (operationRoot: string) => string
  readonly pointer?: string
  readonly unattended: boolean
}) {
  const root = join(home, `operation-${operations++}`)
  const location = given.location(root)
  const operationContent = given.contentRoot ?? HOME_CONTENT
  const run = {
    operationId: OPERATION,
    runId: RUN,
    emptyTables: EMPTY,
    binding: BINDING,
    conversionPlan: given.unattended ? { resolution: 'automatic' } : {},
  } as unknown as MigrationRun
  const operation = {
    payload: {
      operationId: OPERATION,
      deployment: 'standalone',
      inputs: { contentRoot: operationContent },
      source: {
        location,
        pointer: {
          bytesBase64: given.pointer ? Buffer.from(given.pointer).toString('base64') : null,
        },
      },
      run: { runId: RUN },
    },
  } as unknown as EpochSwitchJournal
  const journal: Pick<
    EpochSwitchJournalPort,
    'read' | 'operationRoot' | 'writeOnce' | 'readArtifact' | 'artifacts'
  > = {
    read: async (id) => (id === OPERATION ? operation : null),
    operationRoot: () => root,
    writeOnce: async (_operation, name, bytes) => {
      mkdirSync(dirname(join(root, name)), { recursive: true })
      writeFileSync(join(root, name), bytes)
      return { name } as never
    },
    readArtifact: async (_operation, name) =>
      Buffer.from(
        JSON.stringify({ kept: name, digest: `of ${name}`, roots: [operationContent.root] }),
      ),
    artifacts: () => STORE,
  }
  const frozen: Parameters<EpochSourcePort['freeze']>[0][] = []
  const contents: Parameters<ContentInventoryPort['open']>[0][] = []
  let closed = 0
  const source = { close: async () => void closed++ } as unknown as FrozenSourceHandle
  const trace = createEpochTrace(composeEpochSwitchMaterial(), {
    journal: journal as EpochSwitchJournalPort,
    defaultContentRoot: { ...HOME_CONTENT, ...(given.today ? { root: given.today(root) } : {}) },
    sourceFor: (of) => {
      expect(of).toBe(operation)
      return {
        freeze: async (request) => {
          frozen.push(request)
          return source
        },
        discover: () => Promise.reject(new Error('a trace never looks at a database in use')),
      }
    },
    content: {
      open: async (request) => {
        contents.push(request)
        throw THIS_FAR
      },
      capture: () => Promise.reject(new Error('a trace lists no content')),
    },
    postgresqlArchive: async (of, kept) => {
      expect([of, kept]).toEqual([source, operation])
      return ARCHIVE
    },
    materializeBackup: async (digest, artifacts) => {
      expect([digest, artifacts]).toEqual(['of inputs/backup.json', STORE])
      return { root: COPY }
    },
  })
  const meta: Partial<MigrationMetaReadPort> = {
    migrationRun: async (id) => (id === RUN ? run : null),
    dispositions: none,
    unitSources: async () => [],
    units: none,
    records: none,
    blocks: async () => [],
  }
  const asked = trace(meta as MigrationMetaReadPort, {
    operationId: OPERATION,
    runId: RUN,
    table: 'tasks',
    key: [{ type: 'text', value: 'never-existed' }],
    replay: true,
  })
  await expect(asked).rejects.toBe(THIS_FAR)
  expect({ frozen: frozen.length, contents: contents.length, closed }).toEqual({
    frozen: 1,
    contents: 1,
    closed: 1,
  })
  return { root, location, source, request: frozen[0]!, content: contents[0]! }
}

const onAServer = () => ({ kind: 'postgresql-database', profileRef: 'env:OLD_URL' }) as const

test('only what lay below the folder moves with it', () => {
  const today = (path: string) => pathInMovedFolder(path, '/homes/one', '/elsewhere/two')
  expect(today('/homes/one')).toBe('/elsewhere/two')
  for (const below of ['skills/a/files', '..data/files'])
    expect(today(`/homes/one/${below}`)).toBe(join('/elsewhere/two', below))
  for (const elsewhere of ['/homes/one-more/db.sqlite', '/homes', 'homes/one/db.sqlite'])
    expect(today(elsewhere)).toBe(elsewhere)
  // However the folder was written down when the operation ran.
  for (const was of ['/homes/one/', './one', 'one/'])
    expect(pathInMovedFolder(join(was, 'db.sqlite'), was, '/elsewhere/two')).toBe(
      join('/elsewhere/two', 'db.sqlite'),
    )
})

// `--content-root` may name the installation itself: the runs of the restore are then its own.
test('what a restore recorded below the installation moves with it; a folder elsewhere stays', () => {
  const backup = `/homes/one/database-migrations/${OPERATION}/inputs/backup/old`
  const today = (path: string, root = backup) =>
    recordedPathToday(
      {
        operationId: OPERATION,
        source: { location: { kind: 'backup', root } },
        inputs: { contentRoot: { kind: 'backup', root } },
      } as EpochSwitchJournal['payload'],
      path,
      '/elsewhere/two',
    )
  expect(today(backup)).toBe(backup.replace('/homes/one', '/elsewhere/two'))
  expect(today('/homes/one')).toBe('/elsewhere/two')
  expect(today('/archive')).toBe('/archive')
  // Not laid out by an operation of this machine: nothing says where the installation was.
  expect(today('/homes/one', '/homes/one/backup')).toBe('/homes/one')
})

describe('the old database is opened again as its run opened it', () => {
  test('whoever asks: what the run decided, counted and found is what is asked for', async () => {
    for (const unattended of [true, false]) {
      const { root, source, request, content } = await opened({
        location: onAServer,
        unattended,
      })
      const resolution = unattended ? 'automatic' : undefined
      expect([request.resolution, content.resolution]).toEqual([resolution, resolution])
      expect(request).toMatchObject({
        emptyTables: EMPTY,
        expected: {
          watermark: BINDING.sourceWatermark,
          preUpgradeWatermark: BINDING.preUpgradeWatermark,
          sourceGenerationId: BINDING.sourceGenerationId,
        },
        operationRoot: join(root, `runs/${RUN}/source`),
      })
      expect(content).toMatchObject({
        source,
        root: HOME_CONTENT,
        manifest: {
          kept: `runs/${RUN}/frozen/content-manifest.json`,
          roots: [HOME_CONTENT.root],
        },
      })
      expect(await request.postgresqlArchive!(source)).toBe(ARCHIVE)
      // A source that had to be brought to the last old version first is built from what the run kept of it.
      expect(await request.artifacts!.get('upgraded.sqlite', 'sha256:it')).toBe(
        `runs/${RUN}/upgraded.sqlite sha256:it`,
      )
    }
  })

  test('an archive is asked for only where the old database is on a server', async () => {
    const { location, request } = await opened({ location: onAServer, unattended: true })
    expect(request.location).toEqual(location)
    expect(request.postgresqlArchive).toBeFunction()
    const file = await opened({
      location: (root) => ({
        kind: 'sqlite-file',
        path: join(root, 'db.sqlite'),
        pointerPath: join(root, 'pointer'),
      }),
      unattended: true,
    })
    expect(file.request.postgresqlArchive).toBeUndefined()
  })

  test('an old file is read where it lies, and in the folder of the operation once the upgrade was completed', async () => {
    const at = (path: string) => (root: string) => {
      const file = join(root, path)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, '')
      return { kind: 'sqlite-file', path: join(root, 'home/db.sqlite'), pointerPath: '' } as const
    }
    const before = await opened({ location: at('home/db.sqlite'), unattended: true })
    expect(before.request.location).toMatchObject({ path: join(before.root, 'home/db.sqlite') })
    const after = await opened({ location: at('source/db.sqlite'), unattended: true })
    expect(after.request.location).toMatchObject({ path: join(after.root, 'source/db.sqlite') })
    // Where neither is there, the place that was recorded is the one to name.
    const gone = await opened({ location: at('elsewhere/db.sqlite'), unattended: true })
    expect(gone.request.location).toMatchObject({ path: join(gone.root, 'home/db.sqlite') })
  })

  test('an installation that was moved or copied since is read, with its files, where it lies now', async () => {
    const at = (path: string) => (root: string) => {
      const file = join(root, path)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, '')
      return {
        kind: 'sqlite-file',
        path: join(HOME_CONTENT.root, 'db.sqlite'),
        pointerPath: '',
      } as const
    }
    const today = (root: string) => join(root, 'moved')
    for (const lies of ['moved/db.sqlite', 'source/db.sqlite']) {
      const { root, request, content } = await opened({
        location: at(lies),
        today,
        unattended: true,
      })
      expect(request.location).toMatchObject({ path: join(root, lies) })
      expect(content).toMatchObject({
        root: { ...HOME_CONTENT, root: today(root) },
        manifest: { roots: [today(root)] },
      })
    }
    // A database on a server did not move with the folder.
    const server = await opened({ location: onAServer, today, unattended: true })
    expect(server.request.location).toEqual(server.location)
    expect(server.content.root).toMatchObject({ root: today(server.root) })
  })

  test('a backup is read, with its files, from the copy the operation keeps: the recorded folder may be gone', async () => {
    const recorded = '/an/installation/that/was/moved/inputs/backup/old-epoch-1'
    const { request, content } = await opened({
      location: () => ({
        kind: 'backup',
        sourceKind: 'sqlite-backup',
        artifact: '/old.tar.gz',
        root: recorded,
      }),
      contentRoot: {
        kind: 'backup',
        root: recorded,
        runContentRoot: '/named/by/the/operator',
        runsSupplied: true,
        objects: 'none',
      },
      unattended: false,
    })
    expect(request.location).toMatchObject({ kind: 'backup', root: COPY })
    expect(content).toMatchObject({
      root: { root: COPY, runContentRoot: '/named/by/the/operator' },
      manifest: { roots: [COPY] },
    })
  })

  test('which database it was is read from what the operation kept: the file beside it names the new one now', async () => {
    const file = (root: string) => ({
      kind: 'sqlite-file' as const,
      path: join(root, 'db.sqlite'),
      pointerPath: join(root, 'home/database-generation.json'),
    })
    const kept = async (pointer?: string) => {
      const { root, request } = await opened({ location: file, pointer, unattended: true })
      const { location } = request
      if (location.kind !== 'sqlite-file') throw new Error('the old database was a file')
      expect(location.pointerPath).toBe(join(root, `runs/${RUN}/trace/source-pointer.json`))
      return existsSync(location.pointerPath) ? readFileSync(location.pointerPath, 'utf8') : null
    }
    expect(await kept(POINTER)).toBe(POINTER)
    // An installation that never moved had no such file, and no pointer is what says so.
    expect(await kept()).toBeNull()
  })
})
