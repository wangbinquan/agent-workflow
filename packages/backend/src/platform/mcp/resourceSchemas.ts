// RFC-247 impl-gate — the field contract behind `resource_write`.
//
// `resource_write`'s own description tells callers to run `describe_resource`
// for "a kind's field schema". Before this, that call returned method/path/
// permission metadata and nothing else — so a model following the instruction
// arrived somewhere that could not answer the question, and its only remaining
// move was to guess a body and read the 422.
//
// The schemas are the SAME zod objects the routes validate with, converted on
// demand. Nothing is transcribed: add a field to `CreateAgentSchema` and it
// appears here, which is the whole reason a generated contract beats a written
// one (the RFC's AC-22 argument, applied to bodies instead of endpoints).
// RFC-672: each kind's owner hands its schemas in with the kind
// (`McpResourceKindDef.bodySchemas` / `querySchema`); this file only converts.
//
// ## Why `update` sometimes differs sharply from `create`
//
// Several kinds fence their writes on a revision read back from a prior GET
// (`expectedUpdatedAt`, `expectedVersion`, `expectedToken`). Those fields live
// in the REQUEST schemas, not the content schemas, so the request variants are
// what get exposed — otherwise the generated contract would omit exactly the
// fields whose absence makes every update fail.

import type { ZodType } from 'zod'
import { toInputJsonSchema } from '@/platform/operations/zodJsonSchema'

/**
 * A kind's create / update request schemas. Deliberately partial: a kind with no
 * entry reports no schema rather than a wrong one (a kind whose create is a batch
 * import and that has no update documents neither).
 */
export interface McpResourceBodySchemas {
  readonly create?: ZodType
  readonly update?: ZodType
}

export interface ResourceBodySchemas {
  readonly create?: unknown
  readonly update?: unknown
}

/**
 * RFC-327 —— 一个 kind 的 **list 查询参数**契约。`resource_read` 现在能透传 query,
 * 但「透传什么」在此之前无处可查:模型只能猜一个参数名再读 422。与 body 一样,
 * 这里转换的就是路由自己校验用的那个 zod 对象,不是手抄的一份。
 */
export function querySchemaFor(schema: ZodType | undefined): unknown | undefined {
  return schema === undefined ? undefined : toInputJsonSchema(schema)
}

/**
 * JSON Schema for a kind's create/update bodies, or an empty object when the
 * kind has none to report.
 *
 * `reused: 'inline'` inlines everything. A model reading this has no way to
 * resolve a `$ref` against a document it was handed as a tool result, so a
 * ref-laden schema would be technically complete and practically unusable.
 */
export function bodySchemasFor(schemas: McpResourceBodySchemas | undefined): ResourceBodySchemas {
  if (schemas === undefined) return {}
  const out: { create?: unknown; update?: unknown } = {}
  if (schemas.create !== undefined) {
    out.create = toInputJsonSchema(schemas.create)
  }
  if (schemas.update !== undefined) {
    out.update = toInputJsonSchema(schemas.update)
  }
  return out
}
