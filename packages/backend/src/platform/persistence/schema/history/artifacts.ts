// RFC-395 II-b R2: append-only contract, plans and optional generated PostgreSQL catalog artifacts, usable by A without target-table imports.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { canonicalSchemaJson, digestSchemaContract } from '../canonical'
import type { SchemaRegistry } from '../registry'
import { compileContract } from '../contract'
import {
  assertNoHistoryWriteInProgress,
  diskHistoryFiles,
  historyFileNames,
  writeHistoryFiles,
  type HistoryFile,
} from './artifactFiles'
import { createHistoryVersion } from './compiler'
import { verifyPostgresqlCatalogArtifact, type PostgresqlCatalogArtifact } from './catalog'
import { HISTORY_META_TABLES, type MetaTableDeclaration } from './meta'
import { deriveSchemaEdge, sameSchemaValue } from './edgeDiff'
import {
  SCHEMA_EDGE_KINDS,
  SchemaHistoryError,
  type HistoryPlanArtifact,
  type HistoryVersion,
  type SchemaEdge,
  type SchemaEdgeKind,
} from './types'

function assertDigest(value: { readonly digest: string }, label: string): void {
  const { digest, ...payload } = value
  if (digestSchemaContract(payload) !== digest)
    throw new SchemaHistoryError('digest-mismatch', label)
}
export function verifyHistoryVersion(version: HistoryVersion): void {
  assertDigest(version.contract, 'contract artifact')
  assertDigest(version.contract.contract, 'compiled contract')
  assertDigest(version.sqlite, 'SQLite plan')
  assertDigest(version.postgresql, 'PostgreSQL plan')
  if (version.postgresqlCatalog)
    verifyPostgresqlCatalogArtifact(version.postgresqlCatalog, version.postgresql)
  if (version.contract.contract.schemaEpoch !== 2)
    throw new SchemaHistoryError('schema-epoch', 'compiled history contract must belong to epoch 2')
  for (const provider of ['sqlite', 'postgresql'] as const) {
    const plan = version[provider]
    if (
      plan.formatVersion !== 1 ||
      plan.schemaEpoch !== 2 ||
      plan.provider !== provider ||
      plan.version !== version.contract.version ||
      plan.contractDigest !== version.contract.contract.digest
    )
      throw new SchemaHistoryError('plan-identity', provider)
  }
  if (
    version.contract.formatVersion !== 1 ||
    version.contract.schemaEpoch !== 2 ||
    !Number.isSafeInteger(version.contract.version) ||
    version.contract.version < 0
  )
    throw new SchemaHistoryError('contract-version', 'unsupported history format/epoch/version')
}
export function verifySchemaHistory(
  versions: readonly HistoryVersion[],
  registry?: SchemaRegistry,
): void {
  if (!versions.length) throw new SchemaHistoryError('empty', 'generate the epoch-2 baseline first')
  for (const [index, version] of versions.entries()) {
    verifyHistoryVersion(version)
    const previous = versions[index - 1]
    if (
      version.contract.version !== index ||
      version.contract.previousDigest !== (previous?.contract.digest ?? null)
    )
      throw new SchemaHistoryError(
        'chain',
        `version ${index} is missing or has a different predecessor`,
      )
    if (previous) {
      const edge = version.contract.edge
      if (
        !edge ||
        !sameSchemaValue(
          edge,
          deriveSchemaEdge(edge.kind, previous.contract.contract, version.contract.contract, edge),
        )
      )
        throw new SchemaHistoryError('edge-diff-mismatch', String(index))
    } else if (version.contract.edge !== null)
      throw new SchemaHistoryError('baseline-edge', 'baseline must not carry an edge')
  }
  if (registry) {
    const last = versions.at(-1)!
    if (last.contract.contract.digest !== compileContract(registry).digest)
      throw new SchemaHistoryError(
        'registry-head-mismatch',
        'last artifact contract digest differs from registry compile digest',
      )
    const expected = createHistoryVersion({ registry, slug: last.contract.slug })
    for (const provider of ['sqlite', 'postgresql'] as const)
      if (!sameSchemaValue(last[provider].head, expected[provider].head))
        throw new SchemaHistoryError('registry-plan-mismatch', provider)
  }
}
export function historyArtifactStem(version: HistoryVersion): string {
  return `${String(version.contract.version).padStart(4, '0')}_${version.contract.slug}`
}
export function schemaHistoryFiles(directory: string): Readonly<Record<string, string>> {
  return Object.fromEntries(
    historyFileNames(directory).map((file) => [file, join(directory, file)]),
  )
}
export function postgresqlCatalogArtifactName(version: HistoryVersion, major: number): string {
  return `${historyArtifactStem(version)}.postgresql-${major}-catalog.json`
}
function readJsonArtifact(path: string): unknown {
  const raw = readFileSync(path)
  const text =
    raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b
      ? gunzipSync(raw).toString('utf8')
      : raw.toString('utf8')
  return JSON.parse(text) as unknown
}
export function readHistoryPostgresqlCatalogs(
  files: Readonly<Record<string, string>>,
  version: HistoryVersion,
  metaTables?: readonly MetaTableDeclaration[],
): readonly PostgresqlCatalogArtifact[] {
  const prefix = `${historyArtifactStem(version)}.postgresql-`
  return Object.keys(files)
    .filter((name) => name.startsWith(prefix) && /\.postgresql-\d+-catalog\.json$/.test(name))
    .sort()
    .map((name) => {
      const artifact = readJsonArtifact(files[name]!) as PostgresqlCatalogArtifact
      verifyPostgresqlCatalogArtifact(artifact, version.postgresql, metaTables)
      if (name !== postgresqlCatalogArtifactName(version, artifact.postgresqlMajor))
        throw new SchemaHistoryError('artifact-name', name)
      return artifact
    })
}
/**
 * The catalog of one version and server major. A release carries four for every version it ever had, and whoever checks a
 * database asks for one: reading them all kept the daemon standing for seconds in the middle of a move to PostgreSQL, longer
 * with every version. The caller verifies what it is given (`HistoryCatalogCache` does).
 */
export function readPostgresqlCatalogOf(
  files: Readonly<Record<string, string>>,
  plan: HistoryPlanArtifact,
  postgresqlMajor?: number,
): PostgresqlCatalogArtifact {
  const version = `${String(plan.version).padStart(4, '0')}_`
  const names = Object.keys(files).filter((name) => {
    const major = /\.postgresql-(\d+)-catalog\.json$/.exec(name)?.[1]
    return (
      name.startsWith(version) &&
      major !== undefined &&
      (postgresqlMajor === undefined || Number(major) === postgresqlMajor)
    )
  })
  const artifact =
    names.length === 1
      ? (readJsonArtifact(files[names[0]!]!) as PostgresqlCatalogArtifact)
      : undefined
  if (artifact?.planDigest !== plan.digest)
    throw new SchemaHistoryError(
      'catalog-artifact-missing',
      `${plan.digest}:${postgresqlMajor ?? 'unspecified-major'}`,
    )
  return artifact
}
function validateSchemaHistoryFileNames(files: Readonly<Record<string, string>>): {
  readonly names: readonly string[]
  readonly contracts: readonly string[]
} {
  const names = Object.keys(files).sort()
  const contracts = names.filter((file) => /^\d{4,}_[a-z0-9_-]+\.contract\.json$/.test(file))
  const expectedFiles = new Set(
    contracts.flatMap((file) => {
      const stem = file.slice(0, -'.contract.json'.length)
      return ['contract', 'sqlite-plan', 'postgresql-plan'].map(
        (suffix) => `${stem}.${suffix}.json`,
      )
    }),
  )
  for (const name of names) {
    const match = /^(\d{4,}_[a-z0-9_-]+)\.postgresql-\d+-catalog\.json$/.exec(name)
    if (match && expectedFiles.has(`${match[1]}.contract.json`)) expectedFiles.add(name)
  }
  if (names.some((file) => !expectedFiles.has(file)))
    throw new SchemaHistoryError('artifact-set', 'unexpected history artifact')
  return { names, contracts }
}
function selectVersionPostgresqlCatalog(
  files: Readonly<Record<string, string>>,
  version: HistoryVersion,
  postgresqlMajor?: number,
  metaTables?: readonly MetaTableDeclaration[],
): PostgresqlCatalogArtifact | undefined {
  const stem = historyArtifactStem(version)
  if (postgresqlMajor !== undefined) {
    const name = postgresqlCatalogArtifactName(version, postgresqlMajor)
    const path = files[name]
    if (!path) throw new SchemaHistoryError('catalog-postgresql-major', String(postgresqlMajor))
    const artifact = readJsonArtifact(path) as PostgresqlCatalogArtifact
    verifyPostgresqlCatalogArtifact(artifact, version.postgresql, metaTables)
    if (name !== postgresqlCatalogArtifactName(version, artifact.postgresqlMajor))
      throw new SchemaHistoryError('artifact-name', name)
    return artifact
  }
  const prefix = `${stem}.postgresql-`
  const catalogNames = Object.keys(files)
    .filter((name) => name.startsWith(prefix) && /\.postgresql-\d+-catalog\.json$/.test(name))
    .sort()
  if (catalogNames.length !== 1) return undefined
  const onlyName = catalogNames[0]!
  const artifact = readJsonArtifact(files[onlyName]!) as PostgresqlCatalogArtifact
  verifyPostgresqlCatalogArtifact(artifact, version.postgresql, metaTables)
  if (onlyName !== postgresqlCatalogArtifactName(version, artifact.postgresqlMajor))
    throw new SchemaHistoryError('artifact-name', onlyName)
  return artifact
}
function readVersionArtifacts(
  files: Readonly<Record<string, string>>,
  contractFile: string,
  postgresqlMajor?: number,
  metaTables?: readonly MetaTableDeclaration[],
): HistoryVersion {
  const stem = contractFile.slice(0, -'.contract.json'.length)
  const read = (suffix: string): unknown => {
    const path = files[`${stem}.${suffix}.json`]
    if (!path) throw new SchemaHistoryError('artifact-missing', `${stem}.${suffix}`)
    return readJsonArtifact(path)
  }
  const version = {
    contract: read('contract'),
    sqlite: read('sqlite-plan'),
    postgresql: read('postgresql-plan'),
  } as HistoryVersion
  if (historyArtifactStem(version) !== stem)
    throw new SchemaHistoryError('artifact-name', contractFile)
  const catalog = selectVersionPostgresqlCatalog(files, version, postgresqlMajor, metaTables)
  return catalog ? { ...version, postgresqlCatalog: catalog } : version
}
function deepFreeze<T>(value: T): T {
  const freeze = (current: unknown): void => {
    if (current === null || typeof current !== 'object') return
    for (const child of Object.values(current)) freeze(child)
    Object.freeze(current)
  }
  freeze(value)
  return value
}
/** RFC-629: read and verify only the latest head version without loading historical versions or unused catalogs. */
export function readSchemaHeadFile(
  files: Readonly<Record<string, string>>,
  postgresqlMajor?: number,
  metaTables?: readonly MetaTableDeclaration[],
): HistoryVersion {
  const { contracts } = validateSchemaHistoryFileNames(files)
  const latest = contracts.at(-1)
  if (!latest) throw new SchemaHistoryError('empty', 'generate the epoch-2 baseline first')
  const head = readVersionArtifacts(files, latest, postgresqlMajor, metaTables)
  verifyHistoryVersion(head)
  return deepFreeze(head)
}
/** The same reader serves disk and Bun's embedded file map; it never compiles a registry. */
export function readSchemaHistoryFiles(
  files: Readonly<Record<string, string>>,
  postgresqlMajor?: number,
  metaTables?: readonly MetaTableDeclaration[],
): readonly HistoryVersion[] {
  const { contracts } = validateSchemaHistoryFileNames(files)
  const versions = contracts.map((file) =>
    readVersionArtifacts(files, file, postgresqlMajor, metaTables),
  )
  if (versions.length) verifySchemaHistory(versions)
  return deepFreeze(versions)
}
export function readSchemaHistory(
  directory: string,
  postgresqlMajor?: number,
): readonly HistoryVersion[] {
  return readSchemaHistoryFiles(schemaHistoryFiles(directory), postgresqlMajor)
}
/** The files of one version, in the order they enter the directory: a version cut short shows as `artifact-missing`. */
export function historyVersionFiles(version: HistoryVersion): readonly HistoryFile[] {
  const stem = historyArtifactStem(version)
  const catalog = version.postgresqlCatalog
  return [
    { name: `${stem}.contract.json`, text: canonicalSchemaJson(version.contract) },
    { name: `${stem}.sqlite-plan.json`, text: canonicalSchemaJson(version.sqlite) },
    { name: `${stem}.postgresql-plan.json`, text: canonicalSchemaJson(version.postgresql) },
    ...(catalog
      ? [
          {
            name: postgresqlCatalogArtifactName(version, catalog.postgresqlMajor),
            text: canonicalSchemaJson(catalog),
          },
        ]
      : []),
  ]
}
/** `files` is the listing `version` was derived from: the write is refused when the directory holds others by then. */
export function writeHistoryArtifacts(
  directory: string,
  version: HistoryVersion,
  files: Readonly<Record<string, string>> = schemaHistoryFiles(directory),
): readonly string[] {
  verifySchemaHistory([...readSchemaHistoryFiles(files), version])
  return writeHistoryFiles(
    directory,
    Object.keys(files),
    historyVersionFiles(version),
    diskHistoryFiles,
  )
}
export function generateHistoryBaseline(
  directory: string,
  registry: SchemaRegistry,
  slug = 'baseline',
): readonly string[] {
  // Before reading: a run that was killed can leave a history that no longer reads.
  assertNoHistoryWriteInProgress(directory)
  const files = schemaHistoryFiles(directory)
  if (readSchemaHistoryFiles(files).length)
    throw new SchemaHistoryError('baseline-exists', directory)
  return writeHistoryArtifacts(directory, createHistoryVersion({ registry, slug }), files)
}
export function appendSchemaHistory(input: {
  readonly directory: string
  readonly registry: SchemaRegistry
  readonly kind: SchemaEdgeKind
  readonly slug: string
  readonly explicitEdge?: SchemaEdge
}): readonly string[] {
  assertNoHistoryWriteInProgress(input.directory)
  const files = schemaHistoryFiles(input.directory)
  const previous = readSchemaHistoryFiles(files).at(-1)
  if (!previous) throw new SchemaHistoryError('baseline-missing', 'run --baseline first')
  const edge = deriveSchemaEdge(
    input.kind,
    previous.contract.contract,
    compileContract(input.registry),
    input.explicitEdge,
  )
  return writeHistoryArtifacts(
    input.directory,
    createHistoryVersion({ registry: input.registry, slug: input.slug, previous, edge }),
    files,
  )
}
export const SCHEMA_HISTORY_USAGE =
  '--baseline <slug> | --append <edgeKind> <slug> | --append-batch <slugPrefix> [--dry-run] | --check'
export function runSchemaHistoryCommand(
  argv: readonly string[],
  input: {
    readonly registry: SchemaRegistry
    readonly directory: string
    readonly explicitEdge?: SchemaEdge
    readonly metaTables?: readonly MetaTableDeclaration[]
  },
): readonly string[] {
  if (argv[0] === '--check' && argv.length === 1) {
    const files = schemaHistoryFiles(input.directory)
    const versions = readSchemaHistoryFiles(files)
    verifySchemaHistory(versions, input.registry)
    for (const version of versions) readHistoryPostgresqlCatalogs(files, version, input.metaTables)
    return []
  }
  if (argv[0] === '--baseline' && argv.length === 2)
    return generateHistoryBaseline(input.directory, input.registry, argv[1]!)
  if (
    argv[0] === '--append' &&
    argv.length === 3 &&
    SCHEMA_EDGE_KINDS.includes(argv[1] as SchemaEdgeKind)
  )
    return appendSchemaHistory({ ...input, kind: argv[1] as SchemaEdgeKind, slug: argv[2]! })
  throw new SchemaHistoryError('usage', SCHEMA_HISTORY_USAGE)
}

export function readPostgresqlCatalogArtifact(
  directory: string,
  version: HistoryVersion,
  metaTables: readonly MetaTableDeclaration[] = HISTORY_META_TABLES,
  postgresqlMajor?: number,
): PostgresqlCatalogArtifact {
  const artifacts = readHistoryPostgresqlCatalogs(
    schemaHistoryFiles(directory),
    version,
    metaTables,
  )
  const artifact =
    postgresqlMajor === undefined
      ? artifacts.length === 1
        ? artifacts[0]
        : undefined
      : artifacts.find((entry) => entry.postgresqlMajor === postgresqlMajor)
  if (!artifact)
    throw new SchemaHistoryError(
      'catalog-artifact-missing',
      `${historyArtifactStem(version)}:${postgresqlMajor ?? 'unspecified-major'}`,
    )
  return artifact
}
/** Generator/check context only: the supplied compiler applies the head on a scratch engine. */
export async function generatePostgresqlCatalogArtifacts(input: {
  readonly directory: string
  readonly check: boolean
  readonly compile: (plan: HistoryVersion['postgresql']) => Promise<PostgresqlCatalogArtifact>
  readonly metaTables?: readonly MetaTableDeclaration[]
}): Promise<readonly string[]> {
  const paths: string[] = []
  for (const version of readSchemaHistory(input.directory)) {
    const artifact = await input.compile(version.postgresql)
    verifyPostgresqlCatalogArtifact(
      artifact,
      version.postgresql,
      input.metaTables ?? HISTORY_META_TABLES,
    )
    const path = join(
      input.directory,
      postgresqlCatalogArtifactName(version, artifact.postgresqlMajor),
    )
    if (input.check || existsSync(path)) {
      const stored = readPostgresqlCatalogArtifact(
        input.directory,
        version,
        input.metaTables,
        artifact.postgresqlMajor,
      )
      if (!sameSchemaValue(stored, artifact))
        throw new SchemaHistoryError('catalog-artifact-mismatch', path)
    } else {
      writeFileSync(path, canonicalSchemaJson(artifact), { flag: 'wx' })
      paths.push(path)
    }
  }
  return paths
}
