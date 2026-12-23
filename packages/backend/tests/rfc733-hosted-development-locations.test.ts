// RFC-733 (RFC-294 W9-D) — the hosted development adapters read and name task-volume files through Source Control's
// location participant. Before, hosted assembly handed each of them a `locate` and a `reference` closure, and the evidence
// adapter told a volume file from an uploaded host file by the spelling of the reference. The evidence composition's file
// operations had no test at all: a wrong owner, a volume path read on the host, or a refusal lost on the way would have
// passed. The expectations below are what the closures did (recorded by driving both versions over the same references).
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { composeCrewStationDevelopmentEvidence } from '@/modules/development-automation/infrastructure/crewstation/crewstationEvidence'
import { createCrewStationVerificationCommandEffectsFactory } from '@/modules/development-automation/infrastructure/crewstation/crewstationVerification'
import { composeCrewStationDevelopmentWorkspaces } from '@/modules/development-automation/infrastructure/crewstation/crewstationWorkspace'
import { createHostedWorkspaceLocations } from '@/modules/source-control/infrastructure/crewstation/workspaceLocations'
import { sha256Hex } from '@/platform/contracts/hash'
import { createHostedObjectPublications } from '@/platform/content/infrastructure/hostedObjectPublications'
import type { WorkspaceHelper } from '@/platform/crewstation/workspaceProtocol'
import { describeEachProvider } from './helpers/eachProvider'
import { objectFixture } from './helpers/rfc370Objects'

const budget = { maxFiles: 5, maxFileBytes: 1024, maxTotalBytes: 4096 }
const locations = createHostedWorkspaceLocations()

/** References no volume and no upload staging file can have, with the refusal each one gets. */
const NOT_IN_A_VOLUME = [
  ['/host/file.txt', 'hosted-workspace-reference-required'],
  ['relative/file.txt', 'hosted-workspace-reference-required'],
  ['', 'hosted-workspace-reference-required'],
  ['cs-workspace:case', 'hosted-workspace-reference-invalid'],
  ['cs-workspace:case/../file.txt', 'hosted-workspace-reference-invalid'],
  ['cs-workspace:/file.txt', 'hosted-workspace-reference-invalid'],
] as const

describeEachProvider(
  'RFC-733 hosted development evidence through the location participant',
  (harness) => {
    const fixture = () => {
      const root = mkdtempSync(join(tmpdir(), 'aw-rfc733-evidence-'))
      const { objects } = objectFixture()
      const commands: unknown[] = []
      const opened: string[] = []
      const written = new Map<string, string>()
      const helper: WorkspaceHelper = {
        async call<T>(owner: string, operation: string, value: unknown): Promise<T> {
          commands.push([owner, operation, value])
          const { method, path } = value as { method: string; path: string }
          return (
            method === 'inspect'
              ? { size: 6, sha256: sha256Hex(Buffer.from('volume')) }
              : [{ relativePath: 'n/report.txt', reference: `${path}/n/report.txt`, size: 6 }]
          ) as T
        },
      }
      const { evidenceArtifacts } = composeCrewStationDevelopmentEvidence({
        db: harness.db,
        objects,
        publications: createHostedObjectPublications({
          db: harness.db,
          fence: {
            current: () => ({ epoch: 1, leaseId: 'lease', instanceId: 'instance' }),
            assertHeld: async () => undefined,
          },
          objects,
        }).publications,
        helper,
        locations,
        openFile: async (reference) => {
          opened.push(reference)
          return new Blob(['volume']).stream()
        },
        writeFile: async (reference, stream) => {
          written.set(reference, await new Response(stream).text())
        },
      })
      return { root, commands, opened, written, evidence: evidenceArtifacts }
    }

    test('a volume reference is inspected, opened and scanned in the volume it names', async () => {
      const f = fixture()
      try {
        const blob = await f.evidence.putBlobFromFile('cs-workspace:case%3A1/tmp/out.txt')
        expect(await f.evidence.contents.readText(blob.sha256)).toBe('volume')
        expect(f.commands).toEqual([
          ['case:1', 'evidence-files', { method: 'inspect', path: '/work/tmp/out.txt' }],
        ])
        expect(f.opened).toEqual(['cs-workspace:case%3A1/tmp/out.txt'])
        f.commands.length = 0
        const bundle = await f.evidence.importStagedTree('cs-workspace:case%3A1/staged', budget)
        expect(bundle.entries.map((entry) => entry.relativePath)).toEqual(['n/report.txt'])
        // The scan answers with volume paths; each file is addressed again as a reference into the same volume.
        expect(f.commands).toEqual([
          ['case:1', 'evidence-files', { method: 'scan', path: '/work/staged', budget }],
          ['case:1', 'evidence-files', { method: 'inspect', path: '/work/staged/n/report.txt' }],
        ])
      } finally {
        rmSync(f.root, { recursive: true, force: true })
      }
    })

    test('an absolute host path is an upload staging file; anything else is refused before a command runs', async () => {
      const f = fixture()
      try {
        mkdirSync(join(f.root, 'tree', 'n'), { recursive: true })
        writeFileSync(join(f.root, 'tree', 'n', 'upload.txt'), 'host')
        const blob = await f.evidence.putBlobFromFile(join(f.root, 'tree', 'n', 'upload.txt'))
        expect(await f.evidence.contents.readText(blob.sha256)).toBe('host')
        const bundle = await f.evidence.importStagedTree(join(f.root, 'tree'), budget)
        expect(bundle.entries).toEqual([{ relativePath: 'n/upload.txt', ...blob }])
        for (const [reference, refusal] of [
          ['', 'hosted-evidence-source-reference-required'],
          ['relative/file.txt', 'hosted-evidence-source-reference-required'],
          ['cs-workspace:case', 'hosted-workspace-reference-invalid'],
          ['cs-workspace:case/../file.txt', 'hosted-workspace-reference-invalid'],
        ] as const) {
          await expect(f.evidence.putBlobFromFile(reference)).rejects.toThrow(refusal)
          await expect(f.evidence.importStagedTree(reference, budget)).rejects.toThrow(refusal)
        }
        expect(f.commands).toEqual([])
        expect(f.opened).toEqual([])
      } finally {
        rmSync(f.root, { recursive: true, force: true })
      }
    })

    test('a bundle is written below its target, in the volume or on the host', async () => {
      const f = fixture()
      try {
        mkdirSync(join(f.root, 'tree', 'n'), { recursive: true })
        writeFileSync(join(f.root, 'tree', 'n', 'upload.txt'), 'host')
        const { bundleId } = await f.evidence.importStagedTree(join(f.root, 'tree'), budget)
        await f.evidence.materializeBundle(bundleId, 'cs-workspace:case%3A1/evidence')
        await f.evidence.materializeBundle(bundleId, 'cs-workspace:case%3A1/')
        await f.evidence.materializeBundle(bundleId, '/host/evidence')
        expect([...f.written]).toEqual([
          ['cs-workspace:case%3A1/evidence/n/upload.txt', 'host'],
          ['cs-workspace:case%3A1/n/upload.txt', 'host'],
          ['/host/evidence/n/upload.txt', 'host'],
        ])
        await expect(f.evidence.materializeBundle(bundleId, 'cs-workspace:case')).rejects.toThrow(
          'hosted-workspace-reference-invalid',
        )
      } finally {
        rmSync(f.root, { recursive: true, force: true })
      }
    })
  },
)

test('a verification or workspace command runs only for a reference into a volume', async () => {
  const commands: unknown[] = []
  const helper: WorkspaceHelper = {
    async call<T>(owner: string, operation: string, value: unknown): Promise<T> {
      commands.push([owner, operation, value])
      return undefined as T
    },
  }
  const verification = createCrewStationVerificationCommandEffectsFactory({
    helper,
    locations,
    retainWorkspace: () => undefined,
  })
  const { automationWorkspaceEffects: contents, repositoryBaselines } =
    composeCrewStationDevelopmentWorkspaces({
      helper,
      locations,
      readFile: async () => new Uint8Array(),
      applicationRootReference: locations.reference('development:shared', '/work'),
    })
  expect(contents.applicationRootReference).toBe('cs-workspace:development%3Ashared/')
  const files = await contents.acquire()
  const baselines = await repositoryBaselines.acquire()
  for (const [reference, refusal] of NOT_IN_A_VOLUME) {
    await expect(verification.environment!(reference)).rejects.toThrow(refusal)
    expect(() => contents.resolve(reference, 'x')).toThrow(refusal)
    expect(() => contents.parent(reference)).toThrow(refusal)
    await expect((async () => files.exists(reference))()).rejects.toThrow(refusal)
    await expect((async () => baselines.readHead(reference))()).rejects.toThrow(refusal)
  }
  expect(commands).toEqual([])
  await verification.environment!('cs-workspace:case%3A1/ws')
  expect(contents.resolve('cs-workspace:case%3A1/ws', 'a', '..', 'b')).toBe(
    'cs-workspace:case%3A1/ws/b',
  )
  expect(contents.parent('cs-workspace:case%3A1/ws/b')).toBe('cs-workspace:case%3A1/ws')
  expect(commands).toEqual([
    ['case:1', 'verification-command', { method: 'environment', path: '/work/ws' }],
  ])
})
