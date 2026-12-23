/** What both HTTP gates of a provider switch answer while they are closed. Only the message says which gate it was. */
export function databaseMaintenanceResponse(message: string): Response {
  return new Response(JSON.stringify({ ok: false, code: 'database-maintenance', message }), {
    status: 503,
    headers: { 'Content-Type': 'application/json' },
  })
}
