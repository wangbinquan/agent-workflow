// RFC-739 §12.1: the versioned control URL (U6) as a hosted switch speaks it. What must outlive the job is with the platform:
// the operation's artifacts, the confirmation that the source is frozen, the activation and its reversal, an old backup.
// CrewStation reads these paths, bodies and request keys, and answers with digests that are checked before anything is used.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHostedSwitchPlatform } from '@/modules/system-operations/infrastructure/crewstation/epochSwitchControl'
import { sha256Hex } from '@/platform/contracts/hash'
import { bytesDigest } from '@/platform/persistence/migration/conversion/digest'

const OPERATION = 'dbm_e2_platform_control'
const PATH = `/v1/operations/${OPERATION}`
const BYTES = Buffer.from('what the switch keeps')
const DIGEST = bytesDigest(BYTES)
const ENCODED = BYTES.toString('base64')

/** What arrived at the platform, and what it answers with next. */
let arrived: unknown[] = []
let answer: unknown = null
const platform = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    const query = Object.fromEntries(url.searchParams)
    arrived.push(
      request.method === 'GET'
        ? ['GET', url.pathname, query]
        : ['POST', url.pathname, await request.json()],
    )
    return Response.json(answer)
  },
})
afterAll(() => platform.stop(true))

const home = mkdtempSync(join(tmpdir(), 'aw-rfc739-switch-platform-'))
afterAll(() => rmSync(home, { recursive: true, force: true }))
beforeEach(() => {
  arrived = []
})
afterEach(() => {
  answer = null
})

const control = (env: Readonly<Record<string, string>> = {}) =>
  createHostedSwitchPlatform({
    CS_DATABASE_MIGRATION_CONTROL_URL: platform.url.toString(),
    ...env,
  })(OPERATION)

describe('RFC-739 — the platform of a hosted switch', () => {
  test('without a control URL nothing is started', () => {
    expect(() => createHostedSwitchPlatform({})).toThrow(
      'CS_DATABASE_MIGRATION_CONTROL_URL is required; the CrewStation migration control adapter must be integrated before a hosted epoch switch',
    )
  })

  test('keeps an artifact under a key that names its content, and confirms what it wrote', async () => {
    const name = 'activation-receipt.json'
    answer = { digest: DIGEST, bytes: BYTES.byteLength }
    expect(await control().artifacts.writeOnce(OPERATION, name, BYTES)).toMatchObject({
      path: `${PATH}/artifacts/${name}`,
      digest: DIGEST,
    })
    expect(arrived).toEqual([
      [
        'POST',
        `${PATH}/artifacts`,
        {
          operationId: OPERATION,
          name,
          digest: DIGEST,
          bytes: ENCODED,
          requestKey: `${OPERATION}:${name}:${DIGEST}`,
        },
      ],
    ])
    for (const receipt of [
      { digest: bytesDigest(Buffer.from('something else')), bytes: BYTES.byteLength },
      { digest: DIGEST, bytes: BYTES.byteLength - 1 },
    ]) {
      answer = receipt
      await expect(control().artifacts.writeOnce(OPERATION, name, BYTES)).rejects.toThrow(
        'hosted-artifact-receipt-mismatch',
      )
    }
  })

  test('hands an artifact back whole, or says that it has none', async () => {
    const { artifacts } = control()
    expect(await artifacts.read(OPERATION, 'plan/one.json')).toBeNull()
    expect(arrived).toEqual([
      ['GET', `${PATH}/artifacts`, { operationId: OPERATION, name: 'plan/one.json' }],
    ])
    answer = { bytes: ENCODED, digest: DIGEST }
    expect(Buffer.from((await artifacts.read(OPERATION, 'plan/one.json'))!)).toEqual(BYTES)
    answer = { bytes: Buffer.from('damaged on the way').toString('base64'), digest: DIGEST }
    await expect(artifacts.read(OPERATION, 'plan/one.json')).rejects.toThrow(
      'hosted-artifact-content-mismatch',
    )
  })

  test('hands out an old backup as a file in the folder it is asked for, after comparing it', async () => {
    const destination = join(home, 'operation', 'backup')
    answer = { bytes: ENCODED, digest: bytesDigest(Buffer.from('another backup')) }
    await expect(control().downloadBackup('backup://epoch-1', destination)).rejects.toThrow(
      'hosted-restore-artifact-mismatch',
    )
    expect(existsSync(destination)).toBe(false)
    answer = { bytes: ENCODED, digest: DIGEST }
    const file = await control().downloadBackup('backup://epoch-1', destination)
    expect(file).toBe(join(destination, 'source-backup.tar.gz'))
    expect(readFileSync(file)).toEqual(BYTES)
    expect(arrived.at(-1)).toEqual(['GET', `${PATH}/backup`, { reference: 'backup://epoch-1' }])
  })

  test('confirms a freeze, or does not', async () => {
    const acknowledgement = {
      operationId: OPERATION,
      reference: 'freeze-1',
      sourceGenerationId: 'dbg_hosted_source',
      writersStopped: true,
    }
    for (const verified of [true, false]) {
      answer = { verified }
      expect(await control().verifyFreeze(acknowledgement)).toBe(verified)
      expect(arrived.at(-1)).toEqual(['POST', `${PATH}/freeze/verify`, acknowledgement])
    }
  })

  test('is told of a prepared target, shows where the installation points, and is asked to go back', async () => {
    const prepared = {
      operationId: OPERATION,
      generationId: 'dbg_hosted_target',
      receiptDigest: DIGEST,
      location: { kind: 'postgresql-target' as const, profileRef: 'crewstation:target' },
    }
    const { control: activation } = control()
    await activation.prepared(prepared)
    answer = { pointsAt: 'target', pointerDigest: null }
    expect(await activation.observe(OPERATION)).toEqual({ pointsAt: 'target', pointerDigest: null })
    await activation.rollback()
    expect(arrived).toEqual([
      ['POST', `${PATH}/prepared`, { ...prepared, requestKey: `${OPERATION}:${DIGEST}` }],
      ['GET', `${PATH}/activation`, { operationId: OPERATION }],
      ['POST', `${PATH}/rollback`, { requestKey: `${OPERATION}:rollback` }],
    ])
  })

  test("reads an object with the token of the job: at the platform's own address, else at the control URL", async () => {
    const sha256 = sha256Hex(BYTES)
    const asked: unknown[] = []
    const objects = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        asked.push([new URL(request.url).pathname, request.headers.get('authorization')])
        return new Response(BYTES, { headers: { 'x-cs-object-sha256': sha256 } })
      },
    })
    try {
      const base = objects.url.toString()
      for (const [variable, address] of [
        ['CS_PLATFORM_API_URL', `${base}platform`],
        ['CS_DATABASE_MIGRATION_CONTROL_URL', `${base}control`],
      ] as const) {
        const reader = control({
          [variable]: address,
          CS_PLATFORM_API_TOKEN: 'token-of-the-job',
        }).objects
        const stream = await reader.open({ id: 'obj_1', sha256, size: BYTES.byteLength })
        expect(Buffer.from(await new Response(stream).arrayBuffer())).toEqual(BYTES)
      }
    } finally {
      await objects.stop(true)
    }
    expect(asked).toEqual([
      ['/platform/obj_1/content', 'Bearer token-of-the-job'],
      ['/control/obj_1/content', 'Bearer token-of-the-job'],
    ])
    expect(arrived).toEqual([])
  })

  test('says whether the installation ever ran on SQLite', () => {
    const name = 'CS_DATABASE_MIGRATION_SOURCE_BORN_ON_POSTGRESQL'
    expect(control().sourceBornOnPostgresql).toBe(false)
    expect(control({ [name]: 'true' }).sourceBornOnPostgresql).toBe(false)
    expect(control({ [name]: '1' }).sourceBornOnPostgresql).toBe(true)
  })
})
