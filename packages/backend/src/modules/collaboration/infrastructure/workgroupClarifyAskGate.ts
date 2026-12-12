// RFC-359 W1-T7e —— 「这个工作组 asker 此刻能否向人反问」的**一份**判定，两个引擎共用。
//
// RFC-207 §1.3 / §3.7.2：唯一的判定点——派发侧把它同时喂给协议块（是否邀请反问）与
// `clarifyEnabled`（是否接受反问），信封侧取反；判两次就会出现「提示邀请了一个 runner 随后
// 拒绝的问题」，白白烧掉协议重试预算。此前该判定只有 SQLite 的 legacy 实现
// （`resource-catalog/infrastructure/legacy/workgroup/lifecycle.ts#resolveWgClarifyAllowed`），
// PostgreSQL 走的中立回合驱动把它简化成「有人类成员且预算 > 0」（不查已问次数、不查 stop）。
// 反问轮与节点 directive 都归 collaboration 所有，判定也落在这里。
//
// RFC-693 (RFC-294 S15 batch 11): the rule is application's (`application/clarify/workgroupClarify.ts`,
// `isWorkgroupClarifyAskAllowed`), its reads the round read port's (`clarify/roundStore.ts`: the directive `get` and the
// self rounds' askers, HEAD fccd590's two statements). This file keeps the gate's binding factory, whose signature the
// daemon, the public participants entry and the P0-12 mutation keep.

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { isWorkgroupClarifyAskAllowed } from '../application/clarify/workgroupClarify'
import type {
  WorkgroupClarifyAskGate,
  WorkgroupClarifyAskInput,
} from '../application/ports/clarifyRounds'
import { createClarifyRoundReads } from './clarify/roundStore'
import type { TaskExecutionParticipantBindings } from './taskExecutionParticipantBindings'

export function createWorkgroupClarifyAskGate(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): WorkgroupClarifyAskGate {
  return Object.freeze({
    allowed: (input: WorkgroupClarifyAskInput) =>
      isWorkgroupClarifyAskAllowed(
        createClarifyRoundReads({ db, taskExecutionParticipants }),
        input,
      ),
  })
}
