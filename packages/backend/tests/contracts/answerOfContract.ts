// RFC-743 §3.5 — is what an endpoint sent the answer its contract declares?

import type { EndpointContract } from '@agent-workflow/shared/api/endpoint'

/**
 * What is wrong with `text`, the body of a successful answer; `null` when it is the declared one.
 *
 * That the schema accepts it is not enough: `z.object` drops the fields it does not know, so an optional field sent under
 * another name (`next_cursor` for `nextCursor`) is accepted. The parsed answer has to equal the JSON that was sent.
 */
export function contractAnswerProblem(contract: EndpointContract, text: string): string | null {
  if (contract.response === null)
    return text === '' ? null : `the contract declares no answer, the body is ${text}`
  if (text === '') return 'the contract declares an answer, the body is empty'
  let sent: unknown
  try {
    sent = JSON.parse(text)
  } catch {
    return `the body is not JSON: ${text}`
  }
  const parsed = contract.response.safeParse(sent)
  if (!parsed.success)
    return `the body does not match the contract: ${JSON.stringify(parsed.error.issues, null, 2)}`
  if (Bun.deepEquals(parsed.data, sent)) return null
  return (
    'the body has fields the contract does not (or values it reads as others); ' +
    `sent: ${text}, read by the contract: ${JSON.stringify(parsed.data)}`
  )
}
