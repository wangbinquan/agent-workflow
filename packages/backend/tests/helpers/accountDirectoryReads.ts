// Who an account is, for tests that build another module with its real account reads.
// RFC-735: they take it from here, so moving the file inside its module changes this one import and not theirs.
export { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'
