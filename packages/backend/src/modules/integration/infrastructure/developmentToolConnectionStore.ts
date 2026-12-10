import type { DevelopmentAdapterStore } from '../application/developmentAdapterCommands'
import type {
  DevelopmentToolConnectionStore,
  DevelopmentToolGrantees,
} from '../application/ports/developmentToolConnectionStore'

/**
 * RFC-359 AC-1（plan §5ft）—— **两个 provider 唯一的一份**工具连接读取。
 *
 * 此前这里是一对孪生，两份函数体逐行对应，差别只有两处：
 *   · SQLite 那份用 bun:sqlite 的**同步** `.get()` / `.all()`，PG 那份 `await`；
 *   · PG 那份多一个 `.limit(1)`。
 *
 * 两处都不命中 §5fq 的三条「差异源于引擎本身」——不是独有原语、不是独有资源形态、
 * 也不是驱动强加的线上差异，只是**当初一份是照着同步 API 写的**。
 *
 * 同步那份写法的代价是真的：在 PostgreSQL 客户端上 `.get()` 返回 Promise，
 * `row === undefined` 于是**恒为 false**，投影会拿到一个 Promise 而不是行——错得无声无息。
 * 合一取「`await` + `.limit(1)` + 取第 0 行」这一半：它在两个引擎上都成立，
 * 而同步那半只在一个引擎上成立。
 *
 * RFC-680 (RFC-294 S17 batch 13): the three adapter reads were the same statements as the definition store's `getById`,
 * `list` and `getRevision`; development automation owns the two tables, so this store no longer reads them and maps onto
 * the definitions port instead (no IO of its own). The grantees stay Resource Catalog's read (RFC-660).
 */
export function createDevelopmentToolConnectionStore(
  /** RFC-680: development automation's definition rows (the composition builds them from the bootstrap factory). */
  definitions: Pick<DevelopmentAdapterStore, 'getById' | 'list' | 'getRevision'>,
  /** RFC-660: Resource Catalog's grant read (bootstrap binds it on the same handle). */
  grantees: DevelopmentToolGrantees,
): DevelopmentToolConnectionStore {
  return {
    async identity(id) {
      return await definitions.getById(id)
    },
    async identities() {
      return await definitions.list()
    },
    async revision(id, revision) {
      return await definitions.getRevision(id, revision)
    },
    async grantedUserIds(id) {
      return new Set(await grantees.granteeUserIds('development_adapter', id))
    },
  }
}
