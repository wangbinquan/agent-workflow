import { NODE_KIND, type NodeKind } from '@agent-workflow/shared'
import type { NodeExecutor, NodeExecutorMap } from './nodeExecutor'

/** Every node kind has exactly its executor: composition binds the implementations and cannot leave out or add one. */
function assertClosedRegistry(executors: Readonly<NodeExecutorMap>): void {
  const actual = Object.keys(executors).sort()
  const expected = [...NODE_KIND].sort()
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new Error(`node-executor-registry-keys:${actual.join(',')}`)
  }
  for (const kind of NODE_KIND) {
    if (executors[kind].kind !== kind) {
      throw new Error(`node-executor-registry-kind-mismatch:${kind}`)
    }
  }
}

export class ClosedNodeExecutorRegistry {
  private readonly executors: Readonly<NodeExecutorMap>

  constructor(executors: Readonly<NodeExecutorMap>) {
    assertClosedRegistry(executors)
    this.executors = Object.freeze({ ...executors })
  }

  resolve<K extends NodeKind>(kind: K): NodeExecutor<K> {
    return this.executors[kind]
  }
}
