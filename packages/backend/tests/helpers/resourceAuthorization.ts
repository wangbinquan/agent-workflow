// The access questions of the resource catalog, asked of a database the way its own adapters ask them.
import type { ResourceAuthorizationApplication } from '../../src/modules/resource-catalog/application/resourceAuthorization'
import { resourceAuthorizationFor } from '../../src/modules/resource-catalog/infrastructure/databaseResourceAuthorization'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

type Question<Name extends keyof ResourceAuthorizationApplication> = Parameters<
  ResourceAuthorizationApplication[Name]
>

export const canViewResource = (db: PersistenceDb, ...asked: Question<'canViewResource'>) =>
  resourceAuthorizationFor(db).canViewResource(...asked)
export const discloseRefs = (db: PersistenceDb, ...asked: Question<'discloseRefs'>) =>
  resourceAuthorizationFor(db).discloseRefs(...asked)
export const filterVisibleRows = <Row extends Question<'filterVisibleRows'>[2][number]>(
  db: PersistenceDb,
  actor: Question<'filterVisibleRows'>[0],
  type: Question<'filterVisibleRows'>[1],
  rows: readonly Row[],
) => resourceAuthorizationFor(db).filterVisibleRows(actor, type, rows)
export const requireResourceEdit = (db: PersistenceDb, ...asked: Question<'requireResourceEdit'>) =>
  resourceAuthorizationFor(db).requireResourceEdit(...asked)
export const requireResourceGovern = (
  db: PersistenceDb,
  ...asked: Question<'requireResourceGovern'>
) => resourceAuthorizationFor(db).requireResourceGovern(...asked)
