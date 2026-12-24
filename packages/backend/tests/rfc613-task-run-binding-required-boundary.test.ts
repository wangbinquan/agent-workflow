// RFC-613 — provider 运行期的驱动绑定必填（RFC-294 S12）。
//
// 行为：给了完整绑定时原样交回入参；绑定不完整时报错。绑定必填由编译期保证，组合层没有控制流由 rfc515-composition-assembly-only 管。
import { describe, expect, test } from 'bun:test'
import { bindProviderTaskRunParticipantsInput } from '@/modules/task-execution/composition/localTaskRunSelection'
import type { TaskRunDriveBinding } from '@/modules/task-execution/application/ports/taskRunSelection'

describe('RFC-613 —— provider 运行期的驱动绑定必填', () => {
  test('给了完整绑定时原样交回入参，不完整时报错', () => {
    const binding: TaskRunDriveBinding = { bind: () => Promise.reject(new Error('unused')) }
    const input = { taskRunBinding: binding, marker: 1 }
    expect(bindProviderTaskRunParticipantsInput(input)).toBe(input)
    expect(() =>
      bindProviderTaskRunParticipantsInput({
        taskRunBinding: {} as unknown as TaskRunDriveBinding,
      }),
    ).toThrow('Task provider requires a complete run binding')
  })
})
