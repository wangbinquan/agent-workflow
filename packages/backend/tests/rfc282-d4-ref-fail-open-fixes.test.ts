// RFC-282 D4 — two fail-open seams in the reference-check surface, closed:
//
//   1. the name-domain check had no grandfathering — the D15 "only NEW
//      references are ACL-checked" contract relied on every caller remembering
//      to diff by hand; one forgotten diff silently re-checked grandfathered
//      names (bricking saves after a grant revocation). Today the workflow write
//      participant (`workflowMutationParticipant.ts`) compares with the stored
//      definition itself, and these cases save through it (RFC-735: the resolver
//      they used to call had no production caller left).
//   2. a reference group's `domain` defaulted to 'id' — a caller passing NAME
//      tokens that forgot the tag silently took the id path and PASSED (ids
//      never match display names ⇒ zero rows ⇒ no missing). Now required; this
//      file pins the source shape so a future "convenience default" cannot return.

import type { WorkflowDefinition } from '@agent-workflow/shared'
import { workflowFixture } from './helpers/model'
import { createWorkflow, updateWorkflow } from './helpers/model/resourceWrites'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ulid } from 'ulid'
import { buildActor, type Actor } from './helpers/auth/actor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'

const SRC = resolve(import.meta.dir, '..', 'src')

function actorOf(id: string): Actor {
  return buildActor({
    user: { id, username: `u-${id.slice(-6)}`, displayName: 'U', role: 'user', status: 'active' },
    source: 'session',
  })
}

function calling(names: readonly string[]): WorkflowDefinition {
  return {
    $schema_version: 4,
    inputs: [],
    nodes: names.map((workflowName, index) => ({
      id: `call-${index + 1}`,
      kind: 'call-workflow',
      workflowName,
    })),
    edges: [],
  } as WorkflowDefinition
}

const refused = (name: string) => ({
  code: 'acl-missing-refs',
  details: { missing: [{ type: 'workflow', name }] },
})

describeEachProvider('RFC-282 D4 — a save checks only the names it adds', (harness) => {
  let db: PersistenceDb
  const ownerId = ulid()
  const editorId = ulid()

  beforeEach(async () => {
    db = harness.db
    for (const id of [ownerId, editorId]) {
      const { users } = tablesOf(db)
      await insertOne(db, users, {
        id,
        username: `u-${id.slice(-6)}`,
        displayName: 'U',
        role: 'user',
        status: 'active',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
    }
    for (const name of ['secret-a', 'secret-b']) {
      await workflowFixture(db, {
        id: ulid(),
        name,
        description: '',
        definition: JSON.stringify({ $schema_version: 2, inputs: [], nodes: [], edges: [] }),
        version: 1,
        ownerUserId: ownerId,
        visibility: 'private',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
    }
  })

  /** The editor's own workflow, stored while it already called `secret-a`. */
  async function storedCaller(): Promise<string> {
    const id = ulid()
    await workflowFixture(db, {
      id,
      name: 'caller',
      description: '',
      definition: JSON.stringify(calling(['secret-a'])),
      version: 1,
      ownerUserId: editorId,
      visibility: 'private',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    return id
  }

  const save = (id: string, names: readonly string[]) =>
    updateWorkflow(
      db,
      id,
      {
        expectedVersion: 1,
        clientMutationId: ulid(),
        snapshot: { name: 'caller', description: 'edited', definition: calling(names) },
      },
      { kind: 'actor', actor: actorOf(editorId) },
    )

  test('a new workflow calling an invisible name is refused (baseline)', async () => {
    await expect(
      createWorkflow(
        db,
        { name: 'caller', description: '', definition: calling(['secret-a']) },
        { actor: actorOf(editorId) },
      ),
    ).rejects.toMatchObject(refused('secret-a'))
  })

  test('a stored name is not re-checked; genuinely new names still are', async () => {
    const id = await storedCaller()
    await expect(save(id, ['secret-a', 'secret-b', 'dangling-never-exists'])).rejects.toMatchObject(
      refused('secret-b'),
    )
  })

  test('an edit that adds no name goes through (a revoked grant cannot brick a save)', async () => {
    const id = await storedCaller()
    expect((await save(id, ['secret-a'])).outcome).toBe('committed')
  })
})

describe('RFC-282 D4 — a reference group must say whether it holds ids or names', () => {
  test('the source shape has no optional domain and no ?? fallback', () => {
    for (const path of [
      // the group the draft check hands to its port, and the port's implementation
      'modules/resource-catalog/application/workflows/ports.ts',
      'modules/resource-catalog/infrastructure/workflowValidation.ts',
      // the groups a save checks
      'modules/resource-catalog/infrastructure/workflowMutationParticipant.ts',
    ]) {
      const text = readFileSync(resolve(SRC, path), 'utf8')
      expect([path, text.includes("domain: 'id' | 'name'")]).toEqual([path, true])
      expect([path, text.includes("domain?: 'id' | 'name'")]).toEqual([path, false])
      expect([path, /\bdomain \?\?/.test(text)]).toEqual([path, false])
    }
  })
})
