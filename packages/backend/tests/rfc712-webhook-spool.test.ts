// RFC-712 (design §2.4 / §5) — the webhook ingress while a provider switch's freeze has closed the application's work
// admission: the read-only preparation still answers 404 / 413 / 429 / 401 / 500 as before; a verified delivery is
// spooled durably and answered `deferred` (200) with nothing written; the spool replays in arrival order through the
// same preparation and recording, removes an entry only once the ingress has recorded an outcome, and keeps the rest.
// Before RFC-712 the ingress was neither counted nor refused by the freeze and wrote the frozen source.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApplicationWork } from '@/platform/background/applicationWork'
import {
  createCodeHostWebhookReceiver,
  WEBHOOK_BODY_MAX_BYTES,
  type CodeHostWebhookOutcome,
  type CodeHostWebhookRequest,
} from '@/modules/integration/application/receiveCodeHostWebhook'
import { SlidingWindowLimiter } from '@/modules/integration/application/webhookRateLimiter'
import type { WebhookIngressPersistence } from '@/modules/integration/application/ports/webhookIngressPersistence'
import type { WebhookDeliveryInsertInput } from '@/modules/integration/application/ports/webhookDeliveryPersistence'
import type {
  SpooledWebhookDelivery,
  WebhookDeliverySpool,
} from '@/modules/integration/application/ports/webhookDeliverySpool'
import { createWebhookSpoolReplay } from '@/modules/integration/application/webhookSpoolReplay'
import {
  createLocalWebhookDeliverySpool,
  WEBHOOK_SPOOL_DIRECTORY,
  WEBHOOK_SPOOL_FAILED_DIRECTORY,
  type WebhookSpoolFileSystem,
} from '@/modules/integration/infrastructure/local/webhookDeliverySpool'
import { memoryWebhookDeliverySpool, workInFlight } from './helpers/applicationWorkFixture'
import { WEBHOOK_SPOOL_QUARANTINE_AFTER, type CodeHostEvent } from '@agent-workflow/shared'
import { createVerifiedWebhookIngress } from '@/modules/integration/application/verifiedWebhookIngress'

const SECRET = 'S3CRET-token'
const PUSH_BODY = JSON.stringify({
  object_kind: 'push',
  ref: 'refs/heads/feature/x',
  after: 'abc123',
  user_username: 'dev-a',
  project: {
    path_with_namespace: 'platform/api',
    git_http_url: 'https://gitlab.example.com/platform/api.git',
    git_ssh_url: 'git@gitlab.example.com:platform/api.git',
  },
})
const HEADERS = {
  'x-gitlab-token': SECRET,
  'x-gitlab-event-uuid': 'uuid-1',
  'x-gitlab-event': 'Push Hook',
}

function delivery(overrides: Partial<SpooledWebhookDelivery> = {}): SpooledWebhookDelivery {
  return {
    version: 1,
    provider: 'gitlab',
    urlToken: 'aw_whk_tok',
    endpointId: 'ep-1',
    headers: HEADERS,
    bodyBase64: Buffer.from(PUSH_BODY).toString('base64'),
    receivedAt: 1,
    ...overrides,
  }
}

describe('RFC-712 local webhook spool', () => {
  test('writes atomically, lists in arrival order, ignores temporaries and keeps unreadable entries', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aw-rfc712-spool-'))
    try {
      const spool = createLocalWebhookDeliverySpool(home)
      expect(await spool.list()).toEqual([])
      const first = await spool.write(delivery({ receivedAt: 1 }))
      const second = await spool.write(delivery({ receivedAt: 2 }))
      const directory = join(home, WEBHOOK_SPOOL_DIRECTORY)
      expect(readdirSync(directory).sort()).toEqual([`${first}.json`, `${second}.json`])
      expect(JSON.parse(readFileSync(join(directory, `${first}.json`), 'utf8'))).toEqual(
        delivery({ receivedAt: 1 }),
      )
      // A crash mid-write leaves only a dot-temporary; a foreign or torn file is reported and set aside, never deleted.
      writeFileSync(join(directory, `.${second}.tmp`), '{"version":1')
      writeFileSync(join(directory, '01ARZ3NDEKTSV4RRFFQ69G5FAV.json'), '{not json')
      expect((await spool.list()).map((entry) => [entry.id, entry.delivery.receivedAt])).toEqual([
        [first, 1],
        [second, 2],
      ])
      await spool.remove(first)
      await spool.remove(first)
      expect((await spool.list()).map((entry) => entry.id)).toEqual([second])
      expect(readdirSync(directory)).not.toContain('01ARZ3NDEKTSV4RRFFQ69G5FAV.json')
      expect(readdirSync(join(directory, WEBHOOK_SPOOL_FAILED_DIRECTORY))).toEqual([
        '01ARZ3NDEKTSV4RRFFQ69G5FAV.json',
      ])
      // RFC-747: it is still said to be there, although nobody can tell whose delivery it was.
      expect(await spool.setAside()).toEqual([
        {
          id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
          file: '01ARZ3NDEKTSV4RRFFQ69G5FAV.json',
          endpointId: null,
        },
      ])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('a write that fails half-way leaves no entry the replay or the ingress can see (design gate M07)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aw-rfc712-spool-'))
    try {
      // The fsync of the file being written fails; everything else is the real file system.
      const failingSync: WebhookSpoolFileSystem = {
        mkdir,
        readdir: async (path) => await readdir(path),
        readFile: async (path) => await readFile(path, 'utf8'),
        rename,
        rm,
        open: (async (path: string, flags?: string, mode?: number) => {
          const handle = await open(path, flags, mode)
          if (flags !== 'wx') return handle
          return new Proxy(handle, {
            get(target, property) {
              if (property === 'sync')
                return async () => {
                  throw Object.assign(new Error('EIO: fsync failed'), { code: 'EIO' })
                }
              const value: unknown = Reflect.get(target, property, target)
              return typeof value === 'function' ? value.bind(target) : value
            },
          })
        }) as WebhookSpoolFileSystem['open'],
      }
      const spool = createLocalWebhookDeliverySpool(home, failingSync)
      await expect(spool.write(delivery())).rejects.toThrow('EIO')
      // Nothing visible, and the failed write's temporary is removed too (implementation gate N-5).
      expect(readdirSync(join(home, WEBHOOK_SPOOL_DIRECTORY))).toEqual([])
      expect(await spool.list()).toEqual([])
      expect(await spool.hasEntries()).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  // RFC-712 implementation gate: the entry id is the arrival order, so it is taken when the write starts. It used to be
  // taken after the directory creation: a delivery spooled while an earlier one's `mkdir` was still settling took the
  // smaller id and replayed first (an MR closed during the freeze and reopened right after the reopen ended closed).
  test('an entry id follows the order its write started in, even when that write settles later (design gate S1)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aw-rfc712-spool-'))
    try {
      const held = Promise.withResolvers<void>()
      let mkdirs = 0
      const holdingMkdir: WebhookSpoolFileSystem = {
        mkdir: (async (path: string, options: { recursive: true; mode: number }) => {
          mkdirs += 1
          if (mkdirs === 1) await held.promise
          return await mkdir(path, options)
        }) as unknown as WebhookSpoolFileSystem['mkdir'],
        open,
        readdir: async (path) => await readdir(path),
        readFile: async (path) => await readFile(path, 'utf8'),
        rename,
        rm,
      }
      const spool = createLocalWebhookDeliverySpool(home, holdingMkdir)
      const first = spool.write(delivery({ receivedAt: 1 }))
      const second = await spool.write(delivery({ receivedAt: 2 }))
      held.resolve()
      const firstId = await first
      expect(firstId < second).toBe(true)
      expect((await spool.list()).map((entry) => entry.delivery.receivedAt)).toEqual([1, 2])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  // RFC-712 implementation gate: a readable JSON entry that is not a spooled delivery (a foreign or older writer) is set
  // aside like an unreadable one. Skipped in place it would keep `hasEntries` true for good and hold every live delivery
  // in the spool.
  test('a well-formed JSON entry that is not a spooled delivery is set aside too', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aw-rfc712-spool-'))
    try {
      const spool = createLocalWebhookDeliverySpool(home)
      const kept = await spool.write(delivery({ receivedAt: 1 }))
      const directory = join(home, WEBHOOK_SPOOL_DIRECTORY)
      const foreign = '01ARZ3NDEKTSV4RRFFQ69G5FAW'
      writeFileSync(
        join(directory, `${foreign}.json`),
        JSON.stringify({ version: 2, provider: 'gitlab' }),
      )
      expect((await spool.list()).map((entry) => entry.id)).toEqual([kept])
      expect(readdirSync(join(directory, WEBHOOK_SPOOL_FAILED_DIRECTORY))).toEqual([
        `${foreign}.json`,
      ])
      await spool.remove(kept)
      expect(await spool.hasEntries()).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('quarantine sets an entry aside under failed/; list and hasEntries no longer see it', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aw-rfc712-spool-'))
    try {
      const spool = createLocalWebhookDeliverySpool(home)
      const directory = join(home, WEBHOOK_SPOOL_DIRECTORY)
      expect(await spool.hasEntries()).toBe(false)
      const first = await spool.write(delivery({ receivedAt: 1 }))
      const second = await spool.write(delivery({ receivedAt: 2 }))
      expect(await spool.hasEntries()).toBe(true)
      expect(await spool.setAside()).toEqual([])
      await spool.quarantine(first)
      await spool.quarantine(first)
      expect((await spool.list()).map((entry) => entry.id)).toEqual([second])
      expect(readdirSync(join(directory, WEBHOOK_SPOOL_FAILED_DIRECTORY))).toEqual([
        `${first}.json`,
      ])
      expect(await spool.setAside()).toEqual([
        { id: first, file: `${first}.json`, endpointId: 'ep-1' },
      ])
      await spool.remove(second)
      // Only complete entries count: a temporary and the failed/ area do not hold live deliveries back.
      writeFileSync(join(directory, `.${second}.tmp`), '{"version":1')
      mkdirSync(join(directory, WEBHOOK_SPOOL_FAILED_DIRECTORY), { recursive: true })
      expect(await spool.hasEntries()).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('two spools over one home (a switch source and candidate) see the same entries', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aw-rfc712-spool-'))
    try {
      const source = createLocalWebhookDeliverySpool(home)
      const candidate = createLocalWebhookDeliverySpool(home)
      const id = await source.write(delivery())
      expect((await candidate.list()).map((entry) => entry.id)).toEqual([id])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

function receiverFixture(
  options: { readonly perEndpointLimit?: number; readonly spool?: WebhookDeliverySpool } = {},
) {
  const inserts: WebhookDeliveryInsertInput[] = []
  const received: unknown[] = []
  const endpoint = {
    id: 'ep-1',
    provider: 'gitlab',
    urlToken: 'aw_whk_tok',
    secretEnc: 'sealed',
    enabled: true,
  }
  const persistence = {
    endpoints: {
      get: async (id: string) => (id === endpoint.id ? endpoint : null),
      getByUrlToken: async (token: string) => (token === endpoint.urlToken ? endpoint : null),
    },
    deliveries: {
      insert: async (input: WebhookDeliveryInsertInput) => {
        inserts.push(input)
        return { kind: 'inserted' as const, deliveryId: `d-${inserts.length}` }
      },
    },
  } as unknown as WebhookIngressPersistence
  const admission = createApplicationWork()
  const spool = memoryWebhookDeliverySpool()
  const limit = options.perEndpointLimit ?? 1_000
  const receiver = createCodeHostWebhookReceiver({
    persistence,
    unseal: () => SECRET,
    verifiedIngress: {
      async receive(input) {
        received.push(input)
        return { deliveryId: 'v-1', status: 'received' }
      },
    },
    limiters: {
      perEndpoint: new SlidingWindowLimiter(limit, 60_000, () => 0),
      unmatched: new SlidingWindowLimiter(1_000, 60_000, () => 0),
    },
    work: admission.work,
    spool: options.spool ?? spool,
    now: () => 42,
  })
  const send = (
    input: {
      readonly urlToken?: string
      readonly headers?: Readonly<Record<string, string>>
      readonly body?: string | null
    } = {},
  ): Promise<CodeHostWebhookOutcome> => {
    const request: CodeHostWebhookRequest = {
      provider: 'gitlab',
      urlToken: input.urlToken ?? 'aw_whk_tok',
      header: (name) => (input.headers ?? (HEADERS as Readonly<Record<string, string>>))[name],
      readBody: async (limitBytes) => {
        expect(limitBytes).toBe(WEBHOOK_BODY_MAX_BYTES)
        if (input.body === null) return null
        const text = input.body ?? PUSH_BODY
        return { bytes: Buffer.from(text, 'utf8'), text }
      },
    }
    return receiver.receive(request)
  }
  return { receiver, send, inserts, received, admission, spool, endpoints: persistence.endpoints }
}

describe('RFC-712 the ingress splits a read-only preparation from the recording', () => {
  test('open: the recording runs through the admission exactly as before', async () => {
    const fx = receiverFixture()
    expect(await fx.send()).toEqual({
      kind: 'accepted',
      receipt: { deliveryId: 'v-1', status: 'received' },
    })
    expect(fx.received).toHaveLength(1)
    expect(fx.spool.entries.size).toBe(0)
  })

  test('closed: a verified delivery is spooled whole and answered deferred, with nothing recorded', async () => {
    const fx = receiverFixture()
    fx.admission.control.close()
    expect(await fx.send()).toEqual({ kind: 'deferred' })
    expect(fx.inserts).toEqual([])
    expect(fx.received).toEqual([])
    expect([...fx.spool.entries.values()]).toEqual([
      {
        version: 1,
        provider: 'gitlab',
        urlToken: 'aw_whk_tok',
        endpointId: 'ep-1',
        headers: HEADERS,
        bodyBase64: Buffer.from(PUSH_BODY).toString('base64'),
        receivedAt: 42,
      },
    ])
  })

  test('closed: a delivery that will be ignored is spooled too; replay records it ignored', async () => {
    const fx = receiverFixture()
    fx.admission.control.close()
    const body = JSON.stringify({ object_kind: 'wiki_page' })
    expect(await fx.send({ body })).toEqual({ kind: 'deferred' })
    fx.admission.control.reopen()
    const [entry] = await fx.spool.list()
    expect(await fx.receiver.replaySpooled(entry!.delivery)).toMatchObject({ kind: 'ignored' })
    expect(fx.inserts.map((insert) => insert.status)).toEqual(['ignored'])
  })

  test('closed: the read-only answers stand — 404, 413, 429 and 401 without its rejected row', async () => {
    const fx = receiverFixture({ perEndpointLimit: 1 })
    fx.admission.control.close()
    expect(await fx.send({ urlToken: 'aw_whk_missing' })).toEqual({ kind: 'not-found' })
    expect(await fx.send({ body: null })).toEqual({ kind: 'payload-too-large' })
    expect(await fx.send({ headers: { ...HEADERS, 'x-gitlab-token': 'wrong' } })).toEqual({
      kind: 'rate-limited',
    })
    expect(fx.inserts).toEqual([])
    expect(fx.spool.entries.size).toBe(0)
  })

  test('closed vs open: a bad signature answers 401; only the open admission records the rejected row', async () => {
    const fx = receiverFixture()
    const bad = { headers: { ...HEADERS, 'x-gitlab-token': 'wrong' } }
    fx.admission.control.close()
    expect(await fx.send(bad)).toEqual({ kind: 'signature-rejected' })
    expect(fx.inserts).toEqual([])
    fx.admission.control.reopen()
    expect(await fx.send(bad)).toEqual({ kind: 'signature-rejected' })
    expect(fx.inserts.map((insert) => [insert.status, insert.statusReason])).toEqual([
      ['rejected', 'invalid-token'],
    ])
  })

  test('replaySpooled skips the rate limiter the delivery already passed on arrival', async () => {
    const fx = receiverFixture({ perEndpointLimit: 1 })
    fx.admission.control.close()
    expect(await fx.send()).toEqual({ kind: 'deferred' })
    fx.admission.control.reopen()
    // The endpoint's one-per-window budget is spent; a replay through `receive` would answer 429 and record nothing.
    expect(await fx.send()).toEqual({ kind: 'rate-limited' })
    const [entry] = await fx.spool.list()
    expect(await fx.receiver.replaySpooled(entry!.delivery)).toMatchObject({ kind: 'accepted' })
  })
})

const pushAfter = (after: string) => JSON.stringify({ ...JSON.parse(PUSH_BODY), after })
const uuid = (id: string) => ({ ...HEADERS, 'x-gitlab-event-uuid': id })
const afterOf = (received: readonly unknown[]) =>
  received.map(
    (input) =>
      (JSON.parse((input as { readonly rawBodyText: string }).rawBodyText) as { after: string })
        .after,
  )

describe('RFC-712 the replay is the only writer while the spool holds deliveries (design gate S1)', () => {
  test('after the reopen a live delivery queues behind the spooled one; the replay records both in arrival order', async () => {
    const fx = receiverFixture()
    fx.admission.control.close()
    expect(await fx.send({ headers: uuid('u-a'), body: pushAfter('aaa') })).toEqual({
      kind: 'deferred',
    })
    fx.admission.control.reopen()
    // Open again, but an earlier delivery waits in the spool: recording this one now would overtake it.
    expect(await fx.send({ headers: uuid('u-b'), body: pushAfter('bbb') })).toEqual({
      kind: 'deferred',
    })
    expect(fx.received).toEqual([])
    const replay = createWebhookSpoolReplay({
      spool: fx.spool,
      endpoints: fx.endpoints,
      receiver: fx.receiver,
      work: fx.admission.work,
    })
    expect(await replay.replay()).toEqual({
      replayed: 2,
      quarantined: 0,
      kept: 0,
      stoppedBy: null,
    })
    expect(afterOf(fx.received)).toEqual(['aaa', 'bbb'])
    // The spool is empty again: a live delivery is recorded straight away.
    expect((await fx.send({ headers: uuid('u-c'), body: pushAfter('ccc') })).kind).toBe('accepted')
    expect(afterOf(fx.received)).toEqual(['aaa', 'bbb', 'ccc'])
  })

  test('an unreadable spool does not turn live deliveries into errors while the admission is open', async () => {
    // Implementation gate N-5: whatever an unreadable spool directory holds cannot be listed for replay either, so
    // recording live overtakes nothing; failing here would answer every verified delivery with a 500.
    const unreadable: WebhookDeliverySpool = {
      ...memoryWebhookDeliverySpool(),
      async hasEntries() {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      },
    }
    const fx = receiverFixture({ spool: unreadable })
    expect((await fx.send({ headers: uuid('u-a'), body: pushAfter('aaa') })).kind).toBe('accepted')
    expect(afterOf(fx.received)).toEqual(['aaa'])
  })

  test('a spool write still in flight holds a live delivery back too', async () => {
    const base = memoryWebhookDeliverySpool()
    const held = Promise.withResolvers<void>()
    let started = 0
    // Ids are taken when a write starts (as the local spool takes its monotonic ULIDs); the first write lands only when
    // released, so it is invisible to `hasEntries` while the second delivery arrives.
    const spool: WebhookDeliverySpool = {
      ...base,
      async write(spooledDelivery) {
        started += 1
        const id = `H${String(started).padStart(25, '0')}`
        if (started === 1) await held.promise
        base.entries.set(id, spooledDelivery)
        return id
      },
    }
    const fx = receiverFixture({ spool })
    fx.admission.control.close()
    const first = fx.send({ headers: uuid('u-a'), body: pushAfter('aaa') })
    for (let turn = 0; turn < 500 && started === 0; turn += 1) await Bun.sleep(1)
    expect(started).toBe(1)
    fx.admission.control.reopen()
    expect(await fx.send({ headers: uuid('u-b'), body: pushAfter('bbb') })).toEqual({
      kind: 'deferred',
    })
    expect(fx.received).toEqual([])
    held.resolve()
    expect(await first).toEqual({ kind: 'deferred' })
    const replay = createWebhookSpoolReplay({
      spool,
      endpoints: fx.endpoints,
      receiver: fx.receiver,
      work: fx.admission.work,
    })
    expect(await replay.replay()).toEqual({
      replayed: 2,
      quarantined: 0,
      kept: 0,
      stoppedBy: null,
    })
    expect(afterOf(fx.received)).toEqual(['aaa', 'bbb'])
  })
})

describe('RFC-712 spool replay pass', () => {
  function replayFixture(outcomes: ReadonlyArray<CodeHostWebhookOutcome | Error>) {
    const spool = memoryWebhookDeliverySpool()
    const admission = createApplicationWork()
    const replayed: number[] = []
    let index = 0
    const replay = createWebhookSpoolReplay({
      spool,
      endpoints: { get: async () => null },
      work: admission.work,
      receiver: {
        async replaySpooled(spooled) {
          replayed.push(spooled.receivedAt)
          const outcome = outcomes[index++]!
          if (outcome instanceof Error) throw outcome
          return outcome
        },
      },
    })
    return { spool, admission, replayed, replay }
  }

  test('replays in arrival order and removes every recorded outcome', async () => {
    const fx = replayFixture([
      { kind: 'accepted', receipt: { deliveryId: 'a', status: 'received' } },
      { kind: 'accepted', receipt: { deliveryId: 'a', status: 'duplicate', attemptCount: 2 } },
      { kind: 'ignored', deliveryId: 'b' },
      { kind: 'signature-rejected' },
      { kind: 'invalid-json' },
      { kind: 'not-found' },
    ])
    for (let at = 1; at <= 6; at += 1) await fx.spool.write(delivery({ receivedAt: at }))
    expect(await fx.replay.replay()).toEqual({
      replayed: 6,
      quarantined: 0,
      kept: 0,
      stoppedBy: null,
    })
    expect(fx.replayed).toEqual([1, 2, 3, 4, 5, 6])
    expect(fx.spool.entries.size).toBe(0)
  })

  test('an outcome that recorded nothing keeps the entry and stops the pass (order is kept)', async () => {
    for (const kind of ['rate-limited', 'internal-error', 'deferred'] as const) {
      const fx = replayFixture([{ kind }])
      await fx.spool.write(delivery({ receivedAt: 1 }))
      await fx.spool.write(delivery({ receivedAt: 2 }))
      expect(await fx.replay.replay()).toEqual({
        replayed: 0,
        quarantined: 0,
        kept: 2,
        stoppedBy: 'not-recorded',
      })
      expect(fx.replayed).toEqual([1])
      expect(fx.spool.entries.size).toBe(2)
    }
  })

  test('a thrown recording keeps the entry for the next pass', async () => {
    const fx = replayFixture([
      new Error('database unavailable'),
      { kind: 'accepted', receipt: { deliveryId: 'a', status: 'received' } },
    ])
    await fx.spool.write(delivery({ receivedAt: 1 }))
    expect(await fx.replay.replay()).toEqual({
      replayed: 0,
      quarantined: 0,
      kept: 1,
      stoppedBy: 'failed',
    })
    expect(await fx.replay.replay()).toEqual({
      replayed: 1,
      quarantined: 0,
      kept: 0,
      stoppedBy: null,
    })
  })

  test('a closed admission stops the pass before replaying anything', async () => {
    const fx = replayFixture([])
    await fx.spool.write(delivery())
    fx.admission.control.close()
    expect(await fx.replay.replay()).toEqual({
      replayed: 0,
      quarantined: 0,
      kept: 1,
      stoppedBy: 'closed',
    })
    expect(fx.replayed).toEqual([])
  })

  test(`an entry that cannot be recorded in ${WEBHOOK_SPOOL_QUARANTINE_AFTER} consecutive passes is set aside; the pass goes on`, async () => {
    const failing = Array.from({ length: WEBHOOK_SPOOL_QUARANTINE_AFTER }, () => ({
      kind: 'internal-error' as const,
    }))
    const fx = replayFixture([
      ...failing,
      { kind: 'accepted', receipt: { deliveryId: 'b', status: 'received' } },
    ])
    await fx.spool.write(delivery({ receivedAt: 1 }))
    await fx.spool.write(delivery({ receivedAt: 2 }))
    for (let pass = 1; pass < WEBHOOK_SPOOL_QUARANTINE_AFTER; pass += 1)
      expect(await fx.replay.replay()).toEqual({
        replayed: 0,
        quarantined: 0,
        kept: 2,
        stoppedBy: 'not-recorded',
      })
    expect(await fx.replay.replay()).toEqual({
      replayed: 1,
      quarantined: 1,
      kept: 0,
      stoppedBy: null,
    })
    expect(fx.replayed).toEqual([...failing.map(() => 1), 2])
    expect([...fx.spool.quarantined.values()].map((entry) => entry.receivedAt)).toEqual([1])
    expect(fx.spool.entries.size).toBe(0)
  })

  test('thrown recordings count the same way; a recorded outcome clears the count', async () => {
    const fx = replayFixture([
      ...Array.from(
        { length: WEBHOOK_SPOOL_QUARANTINE_AFTER - 1 },
        () => new Error('database unavailable'),
      ),
      { kind: 'accepted', receipt: { deliveryId: 'a', status: 'received' } },
    ])
    await fx.spool.write(delivery({ receivedAt: 1 }))
    for (let pass = 1; pass < WEBHOOK_SPOOL_QUARANTINE_AFTER; pass += 1)
      expect((await fx.replay.replay()).stoppedBy).toBe('failed')
    expect(await fx.replay.replay()).toEqual({
      replayed: 1,
      quarantined: 0,
      kept: 0,
      stoppedBy: null,
    })
    expect(fx.spool.quarantined.size).toBe(0)
  })

  // RFC-712 implementation gate: the closed-admission stop (`admitted: false`) is the path a real pass takes while a
  // freeze drains or before a session reopens; `replaySpooled` itself never answers `deferred`.
  test('passes stopped by a closed admission never set an entry aside', async () => {
    const fx = replayFixture([
      { kind: 'accepted', receipt: { deliveryId: 'a', status: 'received' } },
    ])
    await fx.spool.write(delivery({ receivedAt: 1 }))
    fx.admission.control.close()
    for (let pass = 0; pass < WEBHOOK_SPOOL_QUARANTINE_AFTER + 2; pass += 1)
      expect(await fx.replay.replay()).toEqual({
        replayed: 0,
        quarantined: 0,
        kept: 1,
        stoppedBy: 'closed',
      })
    fx.admission.control.reopen()
    expect(await fx.replay.replay()).toEqual({
      replayed: 1,
      quarantined: 0,
      kept: 0,
      stoppedBy: null,
    })
    expect(fx.spool.quarantined.size).toBe(0)
  })

  test('a recording deferred by a closed admission never sets an entry aside', async () => {
    const passes = WEBHOOK_SPOOL_QUARANTINE_AFTER + 2
    const fx = replayFixture(Array.from({ length: passes }, () => ({ kind: 'deferred' as const })))
    await fx.spool.write(delivery({ receivedAt: 1 }))
    for (let pass = 0; pass < passes; pass += 1)
      expect(await fx.replay.replay()).toEqual({
        replayed: 0,
        quarantined: 0,
        kept: 1,
        stoppedBy: 'not-recorded',
      })
    expect(fx.spool.quarantined.size).toBe(0)
  })

  test('a deployment without a direct ingress has nothing to replay', async () => {
    const spool = memoryWebhookDeliverySpool()
    const replay = createWebhookSpoolReplay({
      spool,
      endpoints: { get: async () => null },
      receiver: null,
      work: createApplicationWork().work,
    })
    expect(await replay.replay()).toEqual({ replayed: 0, quarantined: 0, kept: 0, stoppedBy: null })
  })
})

// RFC-712 implementation gate (design gate S4): the recording's detached effects — the event notifications, the
// observer nudge and the endpoint's last-delivery touch — run as admitted work, so a drain counts them and a closed
// admission skips them. Before only source locks named them, and a rename (`void Promise.resolve().then(...)`) slipped
// past those.
describe("RFC-712 the recording's detached effects are admitted work", () => {
  const mrEvent: CodeHostEvent = {
    provider: 'gitlab',
    eventType: 'mr_opened',
    eventUuid: 'u-mr',
    repoPath: 'group/repo',
    repoHttpUrl: 'https://git.example/group/repo.git',
    repoSshUrl: 'git@git.example:group/repo.git',
    apiBaseUrl: 'https://git.example/api/v4',
    branch: 'branch',
    targetBranch: 'main',
    mrIid: '7',
    mrTitle: 'Change',
    projectId: '1',
    author: { username: 'alice' },
    raw: {},
  }

  function ingressFixture(options: { readonly closeAfterObserve?: boolean } = {}) {
    const admission = createApplicationWork()
    const held = Promise.withResolvers<void>()
    const effects: string[] = []
    let observed = 0
    const ingress = createVerifiedWebhookIngress({
      work: admission.work,
      persistence: {
        accept: async () => ({
          kind: 'inserted',
          deliveryId: 'd-1',
          effectId: null,
          controlAccepted: false,
          streamRevision: null,
        }),
      },
      audit: {
        mark: async () => {},
        touchEndpointLastDelivery: async () => {
          effects.push('touch')
          await held.promise
        },
      },
      events: {
        // One notification row per observation (an MR delivery publishes more than one observation).
        observe: async () => {
          if (options.closeAfterObserve === true) admission.control.close()
          observed += 1
          return { deliveryCount: 1, deliveryIds: [`n-${observed}`] }
        },
        notify: async () => {
          effects.push('notify')
          await held.promise
        },
        nudge: async () => {
          effects.push('nudge')
          await held.promise
        },
      },
      wakeTerminalControl: () => {},
      now: () => 1,
    })
    const receive = () =>
      ingress.receive({
        endpointId: 'ep-1',
        event: mrEvent,
        rawBodyBytes: Buffer.from('{}'),
        rawBodyText: '{}',
        eventHeader: 'Merge Request Hook',
        objectKind: 'merge_request',
      })
    return { admission, held, effects, receive, observed: () => observed }
  }

  test('open: the notification, the nudge and the last-delivery touch are counted until they settle', async () => {
    const fx = ingressFixture()
    expect(await fx.receive()).toEqual({ deliveryId: 'd-1', status: 'received' })
    const notifications = fx.observed()
    expect(notifications).toBeGreaterThanOrEqual(1)
    expect([...fx.effects].sort()).toEqual([
      ...Array.from({ length: notifications }, () => 'notify'),
      'nudge',
      'touch',
    ])
    // Every notification and the nudge are `event-notify` work; the touch is `webhook-ingress` work.
    expect(await workInFlight(fx.admission.control)).toEqual({
      'event-notify': notifications + 1,
      'webhook-ingress': 1,
    })
    fx.held.resolve()
    expect(await fx.admission.control.drain(Date.now() + 1_000)).toEqual({ drained: true })
  })

  test('closed after the recording: none of them runs', async () => {
    const fx = ingressFixture({ closeAfterObserve: true })
    expect(await fx.receive()).toEqual({ deliveryId: 'd-1', status: 'received' })
    await Bun.sleep(5)
    expect(fx.effects).toEqual([])
    expect(await workInFlight(fx.admission.control)).toEqual({})
    fx.held.resolve()
  })
})
