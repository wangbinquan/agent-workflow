// RFC-310/RFC-344 — HTTP projection for development configuration operations.
//
// The owning module supplies the application operations. This adapter keeps
// only URL/body projection, transport status and the generic ACL transport.

import type { AclResourceType } from '@agent-workflow/shared'
import type { Hono, Context } from 'hono'
import type { Actor } from '../../application/ports/actor'
import { requestPrincipalOf } from '@/platform/http/requestPrincipal'
import type { DirectAuthorityBinding } from '@/modules/identity-access/public/participants'
import type {
  DevelopmentConfigOperations,
  DevelopmentConfigResourceKind,
  DevelopmentConfigResourceOperations,
} from '../../application/configOperations'
import {
  createDevelopmentConfigResourceDescriptors,
  createDevelopmentConfigSupplementalDescriptors,
  developmentConfigReviseInputSchema,
  developmentEmployeePlaybookInputSchema,
} from '../../application/configOperations'
import { decodeOrInvalid, registerOperationRoute } from '@/platform/http/operationRoute'
import { NotFoundError } from '@/platform/errors/domainErrors'
import { safeJsonOrEmpty } from '@/platform/http/requestParsing'

interface ResourceHttpBinding {
  readonly kind: DevelopmentConfigResourceKind
  readonly base: string
  readonly aclType: AclResourceType
  readonly notFoundCode: string
}

export interface DevelopmentConfigAclRouteBinding {
  mount(input: {
    readonly app: Hono
    readonly type: AclResourceType
    readonly base: string
    readonly notFoundCode: string
    readonly load: (id: string) => Promise<{
      readonly id: string
      readonly ownerUserId: string | null
      readonly visibility: 'private' | 'public'
    } | null>
  }): void
}

const RESOURCE_BINDINGS: ReadonlyArray<ResourceHttpBinding> = Object.freeze([
  {
    kind: 'action-template',
    base: '/api/code/action-templates',
    aclType: 'action_template',
    notFoundCode: 'action-templates-not-found',
  },
  {
    kind: 'verification-profile',
    base: '/api/code/verification-profiles',
    aclType: 'verification_profile',
    notFoundCode: 'verification-profiles-not-found',
  },
  {
    kind: 'digital-employee',
    base: '/api/code/digital-employees',
    aclType: 'digital_employee',
    notFoundCode: 'digital-employees-not-found',
  },
  {
    kind: 'automation-policy',
    base: '/api/code/automation-policies',
    aclType: 'automation_policy',
    notFoundCode: 'automation-policies-not-found',
  },
  {
    kind: 'development-adapter',
    base: '/api/integrations/development-adapters',
    aclType: 'development_adapter',
    notFoundCode: 'adapter-definitions-not-found',
  },
])

function mountConfigResource(
  app: Hono,
  aclRoutes: DevelopmentConfigAclRouteBinding,
  binding: ResourceHttpBinding,
  operations: DevelopmentConfigResourceOperations,
  contexts: DirectAuthorityBinding,
): void {
  const descriptors = createDevelopmentConfigResourceDescriptors(operations)
  const context = (c: Context) =>
    contexts.authenticatedAuthorityForLegacyProjection(requestPrincipalOf<Actor>(c))
  registerOperationRoute(app, {
    descriptor: descriptors.list,
    method: 'GET',
    path: binding.base,
    tokenAccess: 'allow',
    decode: () => ({}),
    context,
    encode: (c, output) => c.json({ items: output }),
  })
  registerOperationRoute(app, {
    descriptor: descriptors.create,
    method: 'POST',
    path: binding.base,
    tokenAccess: 'allow',
    decode: async (c) => safeJsonOrEmpty(c.req.raw),
    context,
    encode: (c, output) => c.json(output, 201),
  })
  registerOperationRoute(app, {
    descriptor: descriptors.get,
    method: 'GET',
    path: `${binding.base}/:id`,
    tokenAccess: 'allow',
    decode: (c) => ({ id: c.req.param('id') }),
    context,
    encode: (c, output) => {
      if (output === null) throw new NotFoundError(binding.notFoundCode, 'not found')
      return c.json(output)
    },
  })
  registerOperationRoute(app, {
    descriptor: descriptors.revise,
    method: 'PUT',
    path: `${binding.base}/:id`,
    tokenAccess: 'allow',
    decode: async (c) => ({
      id: c.req.param('id'),
      ...decodeOrInvalid(
        descriptors.revise.id,
        developmentConfigReviseInputSchema,
        await safeJsonOrEmpty(c.req.raw),
      ),
    }),
    context,
    encode: (c) => c.json({ ok: true }),
  })
  registerOperationRoute(app, {
    descriptor: descriptors.publish,
    method: 'POST',
    path: `${binding.base}/:id/publish`,
    tokenAccess: 'allow',
    decode: (c) => ({ id: c.req.param('id') }),
    context,
    encode: (c, output) => c.json(output),
  })
  registerOperationRoute(app, {
    descriptor: descriptors.archive,
    method: 'POST',
    path: `${binding.base}/:id/archive`,
    tokenAccess: 'allow',
    decode: (c) => ({ id: c.req.param('id') }),
    context,
    encode: (c) => c.json({ ok: true }),
  })
  aclRoutes.mount({
    app,
    type: binding.aclType,
    base: binding.base,
    load: (id) => operations.loadAclRow(id),
    notFoundCode: binding.notFoundCode,
  })
}

export function mountDevelopmentConfigRoutes(
  app: Hono,
  aclRoutes: DevelopmentConfigAclRouteBinding,
  operations: DevelopmentConfigOperations,
  contexts: DirectAuthorityBinding,
): void {
  for (const binding of RESOURCE_BINDINGS) {
    mountConfigResource(app, aclRoutes, binding, operations.resources[binding.kind], contexts)
  }
  const descriptors = createDevelopmentConfigSupplementalDescriptors(operations)
  const context = (c: Context) =>
    contexts.authenticatedAuthorityForLegacyProjection(requestPrincipalOf<Actor>(c))
  registerOperationRoute(app, {
    descriptor: descriptors.readEmployeePlaybook,
    method: 'GET',
    path: '/api/code/digital-employees/:id/playbook',
    tokenAccess: 'allow',
    decode: (c) => ({ id: c.req.param('id') }),
    context,
    encode: (c, output) => c.json(output),
  })
  registerOperationRoute(app, {
    descriptor: descriptors.reviseEmployeePlaybook,
    method: 'PUT',
    path: '/api/code/digital-employees/:id/playbook',
    tokenAccess: 'allow',
    decode: async (c) => ({
      id: c.req.param('id'),
      ...decodeOrInvalid(
        descriptors.reviseEmployeePlaybook.id,
        developmentEmployeePlaybookInputSchema,
        await safeJsonOrEmpty(c.req.raw),
      ),
    }),
    context,
    encode: (c, output) => c.json(output),
  })
  registerOperationRoute(app, {
    descriptor: descriptors.validateEmployeePlaybook,
    method: 'POST',
    path: '/api/code/digital-employees/:id/playbook/validate',
    tokenAccess: 'allow',
    decode: (c) => ({ id: c.req.param('id') }),
    context,
    encode: (c, output) => c.json(output),
  })
  registerOperationRoute(app, {
    descriptor: descriptors.readSetupJourney,
    method: 'GET',
    path: '/api/code/setup-journey',
    tokenAccess: 'allow',
    decode: (c) => ({ employeeId: c.req.query('employee') }),
    context,
    encode: (c, output) => c.json(output),
  })
  registerOperationRoute(app, {
    descriptor: descriptors.listAssignments,
    method: 'GET',
    path: '/api/code/repository-assignments',
    tokenAccess: 'allow',
    decode: () => ({}),
    context,
    encode: (c, output) => c.json({ items: output }),
  })
  registerOperationRoute(app, {
    descriptor: descriptors.upsertAssignment,
    method: 'PUT',
    path: '/api/code/repository-assignments',
    tokenAccess: 'allow',
    decode: async (c) => safeJsonOrEmpty(c.req.raw),
    context,
    encode: (c, output) => c.json(output),
  })
  registerOperationRoute(app, {
    descriptor: descriptors.deleteAssignment,
    method: 'DELETE',
    path: '/api/code/repository-assignments/:scopeKind',
    tokenAccess: 'allow',
    decode: (c) => ({
      scopeKind: c.req.param('scopeKind'),
      scopeRef: c.req.query('scopeRef') ?? null,
    }),
    context,
    encode: (c) => c.json({ ok: true }),
  })
  registerOperationRoute(app, {
    descriptor: descriptors.previewPolicy,
    method: 'POST',
    path: '/api/code/automation-policies/preview-decision',
    tokenAccess: 'allow',
    decode: async (c) => safeJsonOrEmpty(c.req.raw),
    context,
    encode: (c, output) => c.json(output),
  })
  registerOperationRoute(app, {
    descriptor: descriptors.previewSelection,
    method: 'POST',
    path: '/api/code/digital-employees/preview-selection',
    tokenAccess: 'allow',
    decode: async (c) => safeJsonOrEmpty(c.req.raw),
    context,
    encode: (c, output) => c.json(output),
  })
}
