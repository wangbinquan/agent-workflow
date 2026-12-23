/** body_json is independently capped below the HTTP ingress limit. */
export const DELIVERY_BODY_MAX_CHARS = 256 * 1024

export function truncateDeliveryBody(body: string): string {
  return body.length > DELIVERY_BODY_MAX_CHARS ? body.slice(0, DELIVERY_BODY_MAX_CHARS) : body
}
