import type { SchemaExpression } from '@/platform/persistence/schema/expressions'

/** Short forms for the check and index expressions of synthetic schemas. */
export const expr = {
  column: (name: string): SchemaExpression => ({ kind: 'column', name }),
  value: (value: string | number | boolean | null): SchemaExpression => ({
    kind: 'literal',
    value,
  }),
  binary: (
    op: Extract<SchemaExpression, { kind: 'binary' }>['op'],
    left: SchemaExpression,
    right: SchemaExpression,
  ): SchemaExpression => ({ kind: 'binary', op, left, right }),
}
