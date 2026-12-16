import type { TaskDriveRequest } from '../application/ports/taskExecutionTopology'
import type { TaskScriptRunFamily } from '../application/ports/taskScriptRunFamily'
import { createLocalTaskScriptRunFamily } from '../infrastructure/local/taskScriptRunFamily'
import type { ScriptDepsBuilds } from '../infrastructure/local/scriptDepsEnv'

// RFC-711 (RFC-294 S20): the standalone profile builds the host's in-flight dependency builds once.
export { createScriptDepsBuilds } from '../infrastructure/local/scriptDepsEnv'
export type { ScriptDepsBuilds } from '../infrastructure/local/scriptDepsEnv'

/** Bootstrap invokes this factory again for each effective drive, including
 * children. Normal composition never selects this native pairing implicitly.
 * RFC-711: every family of the host shares the profile's in-flight dependency builds. */
export function composeLocalTaskScriptRunFamily(
  scriptDepsBuilds: ScriptDepsBuilds,
  request?: Pick<TaskDriveRequest, 'appHome'>,
): TaskScriptRunFamily {
  return createLocalTaskScriptRunFamily(scriptDepsBuilds, request?.appHome)
}
