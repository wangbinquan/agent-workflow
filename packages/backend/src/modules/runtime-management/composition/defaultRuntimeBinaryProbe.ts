import { createDefaultRuntimeHostCheck } from '../application/hostRuntimeCheck'
import { createDefaultRuntimeBinaryProbe } from '../infrastructure/local/defaultRuntimeBinaryProbe'
// RFC-487: bootstrap binds the default-binary probe (native doctor port).
export { createDefaultRuntimeBinaryProbe as composeDefaultRuntimeBinaryProbe } from '../infrastructure/local/defaultRuntimeBinaryProbe'

/** RFC-739: the same probe as one of the standalone host's checks before it starts. */
export function composeDefaultRuntimeHostCheck() {
  return createDefaultRuntimeHostCheck(createDefaultRuntimeBinaryProbe())
}
