import type { TaskEngine } from '../../application/ports/taskEngine'
import { TASK_ENGINE_KINDS, type TaskEngineKind } from '../../domain/taskEngine'

function assertClosedRegistry(engines: Readonly<Record<TaskEngineKind, TaskEngine>>): void {
  const actual = Object.keys(engines).sort()
  const expected = [...TASK_ENGINE_KINDS].sort()
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new Error(`task-engine-registry-keys:${actual.join(',')}`)
  }
  for (const kind of TASK_ENGINE_KINDS) {
    if (engines[kind].kind !== kind) throw new Error(`task-engine-registry-kind-mismatch:${kind}`)
  }
}

export class ClosedTaskEngineRegistry {
  constructor(private readonly engines: Readonly<Record<TaskEngineKind, TaskEngine>>) {
    assertClosedRegistry(engines)
  }

  resolve(kind: TaskEngineKind): TaskEngine {
    return this.engines[kind]
  }
}
