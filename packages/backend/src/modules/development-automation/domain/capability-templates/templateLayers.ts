// RFC-304 §2.5 — the two template layers, and what each is allowed to carry.
//
// The split is a PERMISSION model wearing the clothes of a data model:
//
//   department (framework) — scripts + hooks. These run as the daemon, with the
//                            daemon's whole credential surface, so writing one
//                            additionally requires `scripts:author` (C2).
//   group      (binding)   — which agent fills which AI slot, prompts, params.
//                            No scripts, no hooks. That absence is what lets a
//                            group lead own their binding without being handed
//                            the daemon.
//
// The separate binding layer is gone (RFC-309 kept one template that carries both),
// so what is left here is the rule for writing the scripts-and-hooks part.
//
// Parameter resolution used to live here as well, as a second implementation
// alongside `traceCapabilityParams` in @agent-workflow/shared. It has been
// deleted rather than kept in sync: this one was never called, so the two could
// disagree indefinitely without anything failing, and the surviving one knows
// more (the whole param TABLE, not just a list of key names). Provenance — the
// "which value won and from where" that support questions turn on — moved
// across with it.

/** Whether an actor may write a framework: resource write access AND scripts:author. */
export function canWriteFramework(input: {
  hasResourceWrite: boolean
  hasScriptsAuthor: boolean
}): boolean {
  // Both, not either. Resource write alone would let a binding owner who was
  // granted the framework reach the daemon's surface; `scripts:author` alone
  // would bypass the resource ACL entirely.
  return input.hasResourceWrite && input.hasScriptsAuthor
}
