// RFC-735 — what the first account, signing in and a changed password need of the password hash; the algorithm and its cost are
// the adapter's (`infrastructure/passwords.ts`).
export interface PasswordHashing {
  readonly hash: (plaintext: string) => Promise<string>
  readonly verify: (plaintext: string, hash: string) => Promise<boolean>
  /** Always false, and as slow as a real check: an unknown name must not answer faster than a wrong password. */
  readonly verifyDummy: (plaintext: string) => Promise<false>
}
