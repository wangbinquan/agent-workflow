// RFC-743 — contracts of the endpoints resource-catalog serves to the page.

import { PluginOperationRequestSchema, PluginReinstallResultSchema } from '../schemas/plugin'
import { defineEndpoint } from './endpoint'

/** RFC-746: install a plugin again from its source, whatever is installed now. */
export const reinstallPluginEndpoint = defineEndpoint({
  method: 'POST',
  path: '/api/plugins/:id/reinstall',
  query: null,
  body: PluginOperationRequestSchema,
  response: PluginReinstallResultSchema,
})
