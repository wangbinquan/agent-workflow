// ALLOWLIST RATCHET — RFC-144: node_runs.merge_state 直写禁令。
//
// flag-audit §4.4（RFC-G2）：merge_state 此前 19 处 `db.update(nodeRuns)
// .set({ mergeState })` 裸直写、零 CAS 零转移守卫（对比 status 列的四层防护）。
// RFC-144 把全部写点收进两个内核：merge_state 迁移的事件 CAS
// （`mergeStateLifecyclePersistence.ts`）与铸行 supersede 闭包的集合式守卫写
// （`nodeRunMintParticipant.ts`，WHERE 即转移守卫）——RFC-359 后两者都是 provider 中立的一份。
// RFC-369：铸造事务里的集合写已删除（旧代作废改由读侧推导，被取代的行在迁移 CAS 里收成
// abandoned），唯一剩下的写手是迁移的事件 CAS。
//
// 谁在直写 `merge_state`，由 `architecture/rfc629-shared-program-guards.test.ts` 按类型认表后与 `MERGE_STATE_WRITES` 逐文件核对
//（RFC-739：原来这里按 `.update(nodeRuns)` 的字面找，表换个名字就看不见）。本文件留下只有内核的文字才说得出的三件：
//
//   1. 清单上的每一处都带着 `rfc144-allow-direct-merge-state-write` 标记；
//   2. 稀疏行的插入在第一次迁移里做，先读、再插、插不成就报冲突——mint 恒生 merge_state=NULL 是状态机的入口不变量
//      （begin-isolation 的合法 from 只有 NULL）；
//   3. 铸行记录工厂 `buildNodeRunMintRecord`（task-execution application；RFC-468 删去了 `services/nodeRunMint.ts`
//      里转调它的 `buildMintNodeRunValues`）不得出现 mergeState 字段——同一不变量的工厂侧源码锁。

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { MERGE_STATE_WRITES } from './helpers/directWrites'

const BACKEND_SRC = resolve(import.meta.dir, '..', 'src')

describe('RFC-144: a merge state changes in its own kernel', () => {
  test('every registered write carries the rfc144 marker comment', () => {
    for (const [file, expected] of Object.entries(MERGE_STATE_WRITES)) {
      const kernel = readFileSync(join(BACKEND_SRC, ...file.split('/')), 'utf8')
      const markers = kernel.match(/rfc144-allow-direct-merge-state-write/g) ?? []
      expect({ file, markers: markers.length }).toEqual({ file, markers: expected })
    }
  })

  test('the row that holds it is made by the first transition, never by the mint', () => {
    // Sparse runtime state is created by the same compare-and-write protocol,
    // never by mint. Its task/run locks precede read and conflict-normalized insert.
    const protocol = readFileSync(
      join(BACKEND_SRC, 'modules/task-execution/infrastructure/nodeRunWriteProtocol.ts'),
      'utf8',
    )
    expect(protocol).toContain('if (from !== null)')
    expect(protocol).toContain('.onConflictDoNothing({ target: runtime.nodeRunId })')
    expect(protocol).toContain('if (inserted.length !== 1)')
  })

  test('buildNodeRunMintRecord carries no mergeState field (mint-NULL 入口不变量的工厂侧锁)', () => {
    const mint = readFileSync(
      join(BACKEND_SRC, 'modules', 'task-execution', 'application', 'buildNodeRunMintRecord.ts'),
      'utf8',
    )
    expect(mint).toContain('export function buildNodeRunMintRecord(')
    expect(mint).not.toMatch(/^(?!\s*(?:\/\/|\*|\/\*)).*\bmergeState\s*:/m)
  })
})
