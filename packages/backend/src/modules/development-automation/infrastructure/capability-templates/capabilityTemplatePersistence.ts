// RFC-359 W4-B5 —— 能力模板持久化：一份实现，两个 provider 共用。名字撞库经引擎能力矩阵归类。

import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { asc, eq } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { engineOf } from '@/platform/persistence/databaseTransaction'
import { ConflictError } from '@/platform/errors/domainErrors'
import type {
  CapabilityTemplatePersistence,
  CapabilityTemplateRecord,
} from '../../application/ports/capability-templates/capabilityTemplatePersistence'

function record(
  row: PersistenceTables['capabilityTemplates']['$inferSelect'],
): CapabilityTemplateRecord {
  return row
}

export function createCapabilityTemplatePersistence(
  db: PersistenceDb,
): CapabilityTemplatePersistence {
  const uniqueGuard = (error: unknown, name: string): never => {
    if (engineOf(db).classifyError(error) === 'unique-violation') {
      throw new ConflictError(
        'capability-template-name-taken',
        `you already have one named '${name}'`,
      )
    }
    throw error
  }
  return {
    async list() {
      const { capabilityTemplates } = tablesOf(db)
      const rows = await db
        .select()
        .from(capabilityTemplates)
        .orderBy(asc(capabilityTemplates.name), asc(capabilityTemplates.id))
      return rows.map(record)
    },
    async load(id) {
      const { capabilityTemplates } = tablesOf(db)
      const rows = await db
        .select()
        .from(capabilityTemplates)
        .where(eq(capabilityTemplates.id, id))
        .limit(1)
      return rows[0] === undefined ? null : record(rows[0])
    },
    async ownerNameExists(input) {
      const { capabilityTemplates } = tablesOf(db)
      const rows = await db
        .select({ id: capabilityTemplates.id, ownerUserId: capabilityTemplates.ownerUserId })
        .from(capabilityTemplates)
        .where(eq(capabilityTemplates.name, input.name))
      return rows.some((row) => row.ownerUserId === input.ownerUserId && row.id !== input.excludeId)
    },
    async insert(row) {
      try {
        const { capabilityTemplates } = tablesOf(db)
        await insertOne(db, capabilityTemplates, row)
      } catch (error) {
        uniqueGuard(error, row.name)
      }
    },
    async replace(row) {
      try {
        const { capabilityTemplates } = tablesOf(db)
        await db.update(capabilityTemplates).set(row).where(eq(capabilityTemplates.id, row.id))
      } catch (error) {
        uniqueGuard(error, row.name)
      }
    },
    async delete(id) {
      const { capabilityTemplates } = tablesOf(db)
      await db.delete(capabilityTemplates).where(eq(capabilityTemplates.id, id))
    },
  }
}
