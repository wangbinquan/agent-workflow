// RFC-749: the converter of the previous format, which no installation reaches any more, still converts every row as the mapping says.
import { setDefaultTimeout } from 'bun:test'
import { registerConverterCase } from './helpers/releaseUpgrade/converter'

setDefaultTimeout(240_000)
registerConverterCase('postgresql')
