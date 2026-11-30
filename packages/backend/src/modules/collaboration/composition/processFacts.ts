// RFC-616 §3.2: the review and clarify gate facts collaboration offers to process metrics.
export { createProcessGateFacts } from '../infrastructure/processGateFacts'
// RFC-633 §2.3 / D7: the session's "facts changed" sink, attached to its own database for the
// collaboration write sites that append no committed event (clarify transitions, drafts and
// follow-ups, review repair, members).
export { attachCollaborationFactChanges } from '../infrastructure/collaborationFactChanges'
