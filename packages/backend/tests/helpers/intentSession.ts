// RFC-735 — a session that holds the user's message and no generation turn. Production always reserves the first turn
// together with the session; a case that starts its turns itself, or needs no turn at all, begins from here.
import {
  createIntentSessionAndReserveTurn,
  type IntentSessionRow,
} from '@/modules/intent/application/session'
import type { IntentPersistence } from '@/modules/intent/application/ports/intentPersistence'

type CreateArgs = Parameters<typeof createIntentSessionAndReserveTurn>

export async function createIntentSession(
  persistence: IntentPersistence,
  authorization: CreateArgs[1],
  actor: CreateArgs[2],
  input: CreateArgs[3],
): Promise<{ session: IntentSessionRow; turnId: string }> {
  const withoutTurn = (session: IntentSessionRow): IntentSessionRow => ({
    ...session,
    inFlightTurnId: null,
    turnSeq: 1,
  })
  const store: Pick<IntentPersistence, 'createSessionWithAuthorizedResources'> = {
    createSessionWithAuthorizedResources: (created) =>
      persistence.createSessionWithAuthorizedResources({
        session: withoutTurn(created.session),
        userTurn: created.userTurn,
        authorization: created.authorization,
        resources: created.resources,
      }),
  }
  const { session, turnId } = await createIntentSessionAndReserveTurn(
    store as IntentPersistence,
    authorization,
    actor,
    input,
  )
  return { session: withoutTurn(session), turnId }
}
