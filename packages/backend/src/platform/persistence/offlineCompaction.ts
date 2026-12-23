// The mechanism behind `agent-workflow db compact` (RFC-311 T20): give the free pages of the installed database back.
//
// Deleting many rows (event archive, retention, archived tasks) leaves their pages in the file: `freelist_count ×
// page_size` bytes that only VACUUM returns. VACUUM rewrites the whole database under the write lock, so the caller asks
// for it only while no daemon serves the installation.
import { Database } from 'bun:sqlite'
import { existsSync, statSync } from 'node:fs'
import type { DatabaseConfig } from '@agent-workflow/shared'
import {
  currentSqlitePath,
  resolveDatabaseProviderSelection,
} from '@/platform/persistence/databaseProviderRuntime'
import { databaseProviderTraits } from '@/platform/persistence/providerTraits'
import type { LogicalSchemaContract } from '@/platform/persistence/schemaContract'

export type OfflineCompaction =
  /** Nothing is installed; `path` is where the database would be. */
  | { readonly kind: 'no-database'; readonly path: string }
  /** The live engine reclaims its own space; the sentence it declares for the operator. */
  | { readonly kind: 'not-supported'; readonly explanation: string }
  | {
      readonly kind: 'compacted'
      readonly path: string
      readonly pageSize: number
      readonly freePages: number
      readonly bytesBefore: number
      readonly bytesAfter: number
      readonly elapsedMs: number
    }

export interface InstalledDatabase {
  /** Read once a database is known to exist. */
  readonly config: () => DatabaseConfig
  readonly sqlitePath: string
  readonly generationPointerPath: string
  readonly operationsRoot: string
  readonly contract: LogicalSchemaContract
}

export function compactInstalledDatabase(installed: InstalledDatabase): OfflineCompaction {
  if (!existsSync(installed.generationPointerPath) && !existsSync(installed.sqlitePath))
    return { kind: 'no-database', path: installed.sqlitePath }
  const generation = resolveDatabaseProviderSelection({
    config: installed.config(),
    generationPointerPath: installed.generationPointerPath,
    operationsRoot: installed.operationsRoot,
    contract: installed.contract,
  })
  // RFC-359 AC-10 —— 问「这个引擎能不能离线压缩」，答案（连同说给用户的话）由引擎自己声明。
  // 原来问的是 `storage !== 'embedded-file'`：比品牌名好一档，但仍是两值枚举，
  // 第三个 provider 照样只能落进其中一边，而且那段文案还得由调用方写死「PostgreSQL」。
  const compaction = databaseProviderTraits(generation.payload.provider).offlineCompaction
  if (!compaction.supported)
    return {
      kind: 'not-supported',
      explanation: compaction.explain(generation.payload.generationId),
    }
  const path = currentSqlitePath(installed.generationPointerPath, installed.sqlitePath)
  return existsSync(path) ? vacuum(path) : { kind: 'no-database', path }
}

function vacuum(path: string): OfflineCompaction {
  const bytesBefore = statSync(path).size
  const sqlite = new Database(path)
  try {
    const pageSize = Number(
      (sqlite.query('PRAGMA page_size').get() as { page_size?: number } | null)?.page_size ?? 0,
    )
    const freePages = Number(
      (sqlite.query('PRAGMA freelist_count').get() as { freelist_count?: number } | null)
        ?.freelist_count ?? 0,
    )
    const started = performance.now()
    sqlite.exec('VACUUM')
    const elapsedMs = performance.now() - started
    const bytesAfter = statSync(path).size
    return { kind: 'compacted', path, pageSize, freePages, bytesBefore, bytesAfter, elapsedMs }
  } finally {
    sqlite.close()
  }
}
