// RFC-395 II-b R2 — the v2 generation pointer as a document: its shape, its digest and how its text is read. Reading and
// replacing the file is `generationPointerV2.ts`.
import { z } from 'zod'
import { digestSchemaContract } from './schema/canonical'
import { unhandledDatabaseProvider, type DatabaseProvider } from './databaseProviders'

function databaseLocationKind(provider: DatabaseProvider): 'sqlite-file' | 'postgresql-target' {
  switch (provider) {
    case 'sqlite':
      return 'sqlite-file'
    case 'postgresql':
      return 'postgresql-target'
    default:
      return unhandledDatabaseProvider(provider)
  }
}

const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/)
const generationId = z.string().regex(/^dbg_[A-Za-z0-9_-]{8,128}$/)
export const GenerationPointerV2PayloadSchema = z
  .object({
    version: z.literal(2),
    schemaEpoch: z.number().int().positive(),
    generationId,
    provider: z.enum(['sqlite', 'postgresql']),
    role: z.enum(['installed', 'converted', 'restored']),
    database: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('sqlite-file'), relativePath: z.string().min(1) }).strict(),
      z.object({ kind: z.literal('postgresql-target'), profileRef: z.string().min(1) }).strict(),
    ]),
    contractDigest: digest,
    planDigest: digest,
    operationId: z
      .string()
      .regex(/^dbm_[A-Za-z0-9_-]{8,128}$/)
      .nullable(),
    manifestDigest: digest.nullable(),
    activatedAt: z.number().int().nonnegative(),
    previous: z.object({ generationId, pointerDigest: digest }).strict().nullable(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.role !== 'installed' && value.operationId === null)
      context.addIssue({
        code: 'custom',
        path: ['operationId'],
        message: 'converted/restored generation requires operationId',
      })
    if (databaseLocationKind(value.provider) !== value.database.kind)
      context.addIssue({
        code: 'custom',
        path: ['database'],
        message: 'database location must match provider',
      })
  })
const documentSchema = z.object({ payload: GenerationPointerV2PayloadSchema, digest }).strict()
export type GenerationPointerV2Payload = z.infer<typeof GenerationPointerV2PayloadSchema>
export type GenerationPointerV2 = z.infer<typeof documentSchema>

export function parseGenerationPointerV2(text: string): GenerationPointerV2 {
  const document = documentSchema.parse(JSON.parse(text) as unknown)
  if (digestSchemaContract(document.payload) !== document.digest)
    throw new Error('generation-pointer-digest-mismatch')
  return document
}
