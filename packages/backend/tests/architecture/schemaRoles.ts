// RFC-395 I-a: consumer censuses share declaration roles, independent of DSL syntax.

/** Schema declarations and their exits (`composition/schema.ts`) do not consume persisted rows. */
export function isSchemaDeclarationFile(path: string): boolean {
  const relative = path.replace(/^packages\/backend\/src\//, '')
  if (/^(?:modules|platform)\/[^/]+\/infrastructure\/persistence\/schema\.ts$/.test(relative))
    return true
  if (/^(?:modules|platform)\/[^/]+\/composition\/schema\.ts$/.test(relative)) return true
  if (
    new Set([
      'bootstrap/persistenceSchema.ts',
      'platform/persistence/schemaContract.ts',
      'platform/persistence/schema/contractTypes.ts',
      'platform/persistence/migration/legacy/v2Contract.ts',
      'platform/persistence/migration/epoch1/definitions.ts',
      'platform/persistence/migration/epoch1/roster.ts',
    ]).has(relative)
  )
    return true
  return false
}
