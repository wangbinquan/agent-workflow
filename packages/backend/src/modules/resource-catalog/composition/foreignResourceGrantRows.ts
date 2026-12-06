// RFC-660 (RFC-294 S17 batch 7): the grant rows of resources another context owns, re-exported for bootstrap only —
// integration's scheduled-task persistence and development tool connection store take them as their own ports.
export { createForeignResourceGrantRows } from '../infrastructure/foreignResourceGrantRows'
