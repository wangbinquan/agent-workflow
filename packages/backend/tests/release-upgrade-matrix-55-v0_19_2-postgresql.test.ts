// RFC-749: a home of v0.19.2 on postgresql is refused by every command a person tries, and neither its files nor its database change.
import { setDefaultTimeout } from 'bun:test'
import { registerMatrixCase } from './helpers/releaseUpgrade/matrix'

setDefaultTimeout(240_000)
registerMatrixCase('55-v0_19_2-postgresql')
