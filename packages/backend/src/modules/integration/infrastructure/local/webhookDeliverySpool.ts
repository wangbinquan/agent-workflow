// RFC-712 (design §2.4) — the local file spool behind `WebhookDeliverySpool`: `{appHome}/webhook-spool/<ulid>.json`.
//
// A write is atomic (a reader sees no file or the whole delivery): a temporary dot-file in the same directory, fsync,
// rename, then the directory fsync so the rename survives a crash. Names are monotonic ULIDs, so the name order is the
// arrival order within this spool; the source and candidate applications of one switch never spool concurrently for
// the same window (the candidate starts answering only after the handover).
import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { monotonicFactory } from 'ulid'
import { createLogger } from '@/platform/logging/logger'
import type {
  SpooledWebhookDelivery,
  WebhookDeliverySpool,
  WebhookDeliverySpoolEntry,
} from '../../application/ports/webhookDeliverySpool'

const log = createLogger('webhook-spool')

/** The spool directory name under the application home. */
export const WEBHOOK_SPOOL_DIRECTORY = 'webhook-spool'
/** Where unreadable entries, and entries the replay could not record in several passes, are set aside (kept, not replayed). */
export const WEBHOOK_SPOOL_FAILED_DIRECTORY = 'failed'

/**
 * The file operations the spool uses. A test seam: a write that fails half-way (an fsync error, a crash) must leave no
 * entry the replay or `hasEntries` can see — only the dot-temporary, which neither reads.
 */
export interface WebhookSpoolFileSystem {
  readonly mkdir: typeof mkdir
  readonly open: typeof open
  readonly readdir: (path: string) => Promise<string[]>
  readonly readFile: (path: string, encoding: 'utf8') => Promise<string>
  readonly rename: typeof rename
  readonly rm: typeof rm
}

const NODE_FILE_SYSTEM: WebhookSpoolFileSystem = Object.freeze({
  mkdir,
  open,
  readdir: async (path: string) => await readdir(path),
  readFile: async (path: string, encoding: 'utf8') => await readFile(path, encoding),
  rename,
  rm,
})

const ENTRY_NAME = /^([0-9A-HJKMNP-TV-Z]{26})\.json$/

function isSpooledDelivery(value: unknown): value is SpooledWebhookDelivery {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    record.version === 1 &&
    typeof record.provider === 'string' &&
    typeof record.urlToken === 'string' &&
    typeof record.endpointId === 'string' &&
    typeof record.bodyBase64 === 'string' &&
    typeof record.receivedAt === 'number' &&
    typeof record.headers === 'object' &&
    record.headers !== null &&
    Object.values(record.headers as Record<string, unknown>).every(
      (header) => typeof header === 'string',
    )
  )
}

export function createLocalWebhookDeliverySpool(
  appHome: string,
  fs: WebhookSpoolFileSystem = NODE_FILE_SYSTEM,
): WebhookDeliverySpool {
  const directory = join(appHome, WEBHOOK_SPOOL_DIRECTORY)
  const nextId = monotonicFactory()

  const syncDirectory = async (): Promise<void> => {
    const handle = await fs.open(directory, 'r')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  }

  const quarantine = async (id: string): Promise<void> => {
    const failed = join(directory, WEBHOOK_SPOOL_FAILED_DIRECTORY)
    await fs.mkdir(failed, { recursive: true, mode: 0o700 })
    try {
      await fs.rename(join(directory, `${id}.json`), join(failed, `${id}.json`))
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') return
      throw error
    }
    await syncDirectory()
  }

  return Object.freeze({
    async write(delivery: SpooledWebhookDelivery): Promise<string> {
      // The id is the arrival order, so it is taken before the first await: a write that started earlier must sort
      // first even when its directory creation settles after a later write's (design gate S1).
      const id = nextId()
      await fs.mkdir(directory, { recursive: true, mode: 0o700 })
      const temporary = join(directory, `.${id}.tmp`)
      const handle = await fs.open(temporary, 'wx', 0o600)
      try {
        try {
          await handle.writeFile(JSON.stringify(delivery))
          await handle.sync()
        } finally {
          await handle.close()
        }
        await fs.rename(temporary, join(directory, `${id}.json`))
      } catch (error) {
        // A failed write leaves no temporary behind (best effort; `list` and `hasEntries` ignore one anyway).
        await fs.rm(temporary, { force: true }).catch(() => undefined)
        throw error
      }
      await syncDirectory()
      return id
    },

    async list(): Promise<readonly WebhookDeliverySpoolEntry[]> {
      let names: string[]
      try {
        names = await fs.readdir(directory)
      } catch (error) {
        if ((error as { code?: unknown }).code === 'ENOENT') return []
        throw error
      }
      const entries: WebhookDeliverySpoolEntry[] = []
      for (const name of names.sort()) {
        const id = ENTRY_NAME.exec(name)?.[1]
        if (id === undefined) continue
        let delivery: unknown
        try {
          delivery = JSON.parse(await fs.readFile(join(directory, name), 'utf8'))
        } catch (error) {
          if ((error as { code?: unknown }).code === 'ENOENT') continue
          log.warn('unreadable spooled webhook delivery set aside', { id, error: String(error) })
          await quarantine(id)
          continue
        }
        if (!isSpooledDelivery(delivery)) {
          log.warn('malformed spooled webhook delivery set aside', { id })
          await quarantine(id)
          continue
        }
        entries.push(Object.freeze({ id, delivery }))
      }
      return entries
    },

    async remove(id: string): Promise<void> {
      await fs.rm(join(directory, `${id}.json`), { force: true })
    },

    async hasEntries(): Promise<boolean> {
      let names: string[]
      try {
        names = await fs.readdir(directory)
      } catch (error) {
        if ((error as { code?: unknown }).code === 'ENOENT') return false
        throw error
      }
      return names.some((name) => ENTRY_NAME.test(name))
    },

    quarantine,
  })
}
