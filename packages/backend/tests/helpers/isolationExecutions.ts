import type { IsolationExecutions } from '@/modules/source-control/public/types'

/** No process outlives the service here: every run starts its own workspace and may remove it. */
export const noOpenIsolationExecutions: IsolationExecutions = {
  openScene: async () => null,
  inUse: async () => false,
  clear: async () => true,
  end: async () => true,
}
