// The authority of a request and the contexts made from it, for tests that call a use case of another module.
// RFC-735: they take it from here, so moving the file inside its module changes this one import and not theirs.
export {
  AuthorityClaimRegistry,
  DirectAuthorityRuntime,
  DirectOperationContextFactory,
  subjectRefOf,
  trustedContextMetadata,
} from '@/modules/identity-access/application/operationContext'
