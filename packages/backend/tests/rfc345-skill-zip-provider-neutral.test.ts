import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { decodeZip as decodeSkillZipArchive } from '../src/modules/resource-catalog/domain/zipArchive'

const SOURCE_ROOT = resolve(import.meta.dir, '../src/modules/resource-catalog')

function source(relativePath: string): string {
  return readFileSync(resolve(SOURCE_ROOT, relativePath), 'utf8')
}

describe('RFC-345 Skill ZIP provider-neutral participant', () => {
  test('archive decoding stays provider-neutral and preserves normalized bytes', () => {
    const archive = zipSync({
      'demo/SKILL.md': strToU8('---\nname: demo\ndescription: Demo\n---\nBody\n'),
      'demo/reference/info.txt': strToU8('support file'),
    })
    const entries = decodeSkillZipArchive(archive)

    expect(entries.map((entry) => entry.path)).toEqual(['demo/SKILL.md', 'demo/reference/info.txt'])
    expect(new TextDecoder().decode(entries[1]?.bytes())).toBe('support file')
  })

  test('application owns base64 decoding and exposes no provider client', () => {
    const application = source('application/skills/skillZipImport.ts')
    const ports = source('application/skills/ports.ts')

    expect(application).toContain('createSkillZipImportParticipant')
    expect(application).toContain("Buffer.from(submission.content, 'base64')")
    expect(application).not.toMatch(
      /DbClient|PostgresqlDatabaseClient|@\/platform\/persistence\/sqlite\/|drizzle-orm/,
    )
    expect(ports).not.toMatch(
      /DbClient|PostgresqlDatabaseClient|@\/platform\/persistence\/sqlite\/|drizzle-orm/,
    )
  })

  // RFC-359 W4-D23c：ZIP 导入不再有 provider 孪生；RFC-738 起它是 application 的两个用例（预览、提交），只经端口
  // 读行与下令写入，两个数据库共用。此前 PostgreSQL 那份 546 行原生实现已退役。
  test('ZIP import is two use cases over the shared ports, with no provider-native twin', () => {
    for (const step of ['skillZipPreview.ts', 'skillZipCommit.ts']) {
      const useCase = source(`application/skills/${step}`)
      expect(useCase, step).toContain("import { decodeZip } from '../../domain/zipArchive'")
      expect(useCase, step).not.toMatch(
        /\bDbClient\b|PersistenceDb|PostgresqlDatabaseClient|drizzle-orm|as unknown/,
      )
    }

    for (const retired of ['postgresqlSkillZipImport.ts', 'postgresqlSkillRepository.ts']) {
      expect(
        existsSync(resolve(SOURCE_ROOT, 'infrastructure', retired)),
        `${retired} must stay retired`,
      ).toBe(false)
    }
  })
})
