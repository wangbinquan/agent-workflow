// RFC-743 — contracts of the endpoints workspace-insight serves to the page.

import { defineEndpoint } from './endpoint'

/** RFC-731: stop the running narrative; nothing running answers the same. */
export const cancelChangeNarrativeEndpoint = defineEndpoint({
  method: 'POST',
  path: '/api/tasks/:id/change-narrative/cancel',
  query: null,
  body: null,
  response: null,
})
