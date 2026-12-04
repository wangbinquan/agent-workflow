// RFC-398 T9 / §7.2–§7.5, §7.8: v0.20.0, postgresql; strict pre-daemon checks, A1, task/restart/doctor and applicable alias/bridge negative proof.
// Registered 2026-12-04: the first native release past history point 0000 (it is at point 20).
import { setDefaultTimeout } from 'bun:test'
import { registerMatrixCase } from './helpers/releaseUpgrade/matrix'

setDefaultTimeout(240_000)
registerMatrixCase('57-v0_20_0-postgresql')
