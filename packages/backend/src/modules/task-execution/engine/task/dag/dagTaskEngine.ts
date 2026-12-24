import type {
  DagScopeDriverPort,
  TaskEngine,
  TaskEngineContext,
} from '../../../application/ports/taskEngine'
import type { TaskEngineOutcome } from '../../../domain/taskEngine'

export class DagTaskEngine implements TaskEngine {
  readonly kind = 'dag' as const

  constructor(private readonly scope: DagScopeDriverPort) {}

  async drive(context: TaskEngineContext): Promise<TaskEngineOutcome> {
    return await this.scope.driveTopLevel(context)
  }
}
