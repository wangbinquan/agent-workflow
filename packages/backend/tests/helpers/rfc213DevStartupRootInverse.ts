import ts from 'typescript'

type Change = {
  readonly current: string
  readonly previous: string
  readonly uniqueMarker?: string
  readonly occurrences?: number
}

const preparation: readonly Change[] = [
  {
    current:
      '  const server = Bun.serve({\n' +
      '    // Bun --hot otherwise aliases the HTTP and control listeners when both\n' +
      "    // request an ephemeral port. Keep this application's reload identity distinct.\n" +
      '    id: `agent-workflow-http:${input.bindHost}:${input.bindPort}`,\n' +
      '    port: input.bindPort,\n',
    previous: '  const server = Bun.serve({\n    port: input.bindPort,\n',
  },
  {
    current:
      "          skipIntegrityCheck: process.env.AGENT_WORKFLOW_SKIP_INTEGRITY_CHECK === '1',\n" +
      '          developmentIntegrity: development?.developmentIntegrity,\n' +
      '        },\n',
    previous:
      "          skipIntegrityCheck: process.env.AGENT_WORKFLOW_SKIP_INTEGRITY_CHECK === '1',\n" +
      '        },\n',
  },
]
// The overlay later gained `listenPort` (a reload keeps its port). The approved delta is still the
// one preparation field between `daemonHost` and what follows it; the line after it is part of both
// fragments so that neither is a prefix of the other.
const overlayPreparation: readonly Change[] = [
  {
    current:
      'export interface DevelopmentOverlay {\n  readonly daemonHost: DaemonHostLifecyclePort\n  readonly developmentIntegrity: { validatedDatabase?: string }\n  /** The port the previous source generation listened on; absent for the first one. */\n',
    previous:
      'export interface DevelopmentOverlay {\n  readonly daemonHost: DaemonHostLifecyclePort\n  /** The port the previous source generation listened on; absent for the first one. */\n',
  },
]
// RFC-492: the driver family moved into runtime-management's infrastructure; bootstrap takes the self-check from its
// composition entry in one import. The inverse keeps the same shape: a static import of the registry lookup alone and
// a lazy import inside the lifecycle step. RFC-736: the same import brings the runtimes' capabilities, on both sides.
const RUNTIME_DRIVERS = '@/modules/runtime-management/composition/runtimeDrivers'
const declarationCheck: readonly Change[] = [
  {
    current:
      'import {\n' +
      '  assertRuntimeDeclarations,\n' +
      '  getRuntimeDriver,\n' +
      '  RUNTIME_KINDS,\n' +
      '  runtimeCapabilityFacts,\n' +
      `} from '${RUNTIME_DRIVERS}'\n`,
    previous: `import {\n  getRuntimeDriver,\n  runtimeCapabilityFacts,\n} from '${RUNTIME_DRIVERS}'\n`,
    uniqueMarker: '  assertRuntimeDeclarations,\n',
  },
  {
    occurrences: 1,
    current:
      "    'runtime-declarations': async () => {\n" +
      '      const { notModeled } = assertRuntimeDeclarations(RUNTIME_KINDS.map(getRuntimeDriver))\n',
    previous:
      "    'runtime-declarations': async () => {\n" +
      '      const { assertRuntimeDeclarations, getRuntimeDriver, RUNTIME_KINDS } = await import(\n' +
      `        '${RUNTIME_DRIVERS}'\n` +
      '      )\n' +
      '      const { notModeled } = assertRuntimeDeclarations(RUNTIME_KINDS.map(getRuntimeDriver))\n',
  },
]

function inverseRevision(text: string, changes: readonly Change[]): string {
  const count = (fragment: string) => text.split(fragment).length - 1
  if (changes.some((change) => change.uniqueMarker && count(change.uniqueMarker) > 1))
    throw new Error('dev startup root inverse unreviewed or incomplete revision')
  if (
    changes.every(
      (change) =>
        count(change.current) === 0 && count(change.previous) === (change.occurrences ?? 1),
    )
  )
    return text
  if (
    !changes.every(
      (change) =>
        count(change.current) === (change.occurrences ?? 1) && count(change.previous) === 0,
    )
  )
    throw new Error('dev startup root inverse unreviewed or incomplete revision')
  for (const change of changes) text = text.replaceAll(change.current, change.previous)
  return text
}

// Test-only inverse of the approved development preparation and static self-check
// imports in their RFC-394 owners, including the development overlay. Preserve every other byte, including
// concurrent host/observation edits; a partial or changed binding must fail closed.
export function inverseRfc213DevStartupRoot(source: ts.SourceFile): ts.SourceFile {
  const path = '/' + source.fileName.replaceAll('\\', '/')
  const changes = path.endsWith('/bootstrap/daemonStart.ts')
    ? preparation
    : path.endsWith('/bootstrap/daemonApplication.ts')
      ? declarationCheck
      : path.endsWith('/bootstrap/developmentReload.ts')
        ? overlayPreparation
        : undefined
  if (changes === undefined) return source
  const text = inverseRevision(source.text, changes)
  if (text === source.text) return source
  return ts.createSourceFile(source.fileName, text, ts.ScriptTarget.Latest, true)
}
