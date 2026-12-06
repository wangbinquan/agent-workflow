// RFC-359 W4-B5 —— RFC-310 PR-9 的 CutoverStore：一份实现，两个 provider 共用。
//
// 状态落 maintenance_state（key 'rfc310-cutover-state'）：该表按 RFC-311 约定存「维护性水位与一次性闸门」，
// cutover phase 属后者；历史 link 由 RFC-395 转入只读归档。
//
// RFC-665（RFC-294 S17 第 9 批）：表归 system-operations；读写经 `DevelopmentMaintenanceState` 端口（bootstrap 交入
// system-operations 的 store），语句不变。键、JSON 编码与缺行 / 坏行回 INITIAL 的语义留在这里。

import { parseCutoverState, type CutoverState } from '../domain/cutover'
import type { CutoverStore } from '../application/ports/cutoverStore'
import type { DevelopmentMaintenanceState } from '../application/ports/maintenanceState'

export const CUTOVER_STATE_KEY = 'rfc310-cutover-state'

export function createCutoverStore(state: DevelopmentMaintenanceState): CutoverStore {
  return {
    async readState(): Promise<CutoverState> {
      return parseCutoverState(await state.readState(CUTOVER_STATE_KEY))
    },
    async writeState(next, now) {
      await state.writeState(CUTOVER_STATE_KEY, JSON.stringify(next), now)
    },
  }
}
