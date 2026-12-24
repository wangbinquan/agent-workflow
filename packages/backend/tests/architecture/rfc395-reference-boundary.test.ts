// RFC-395 F: ordered relations and parser-owned indexes replace JSON reference storage.
// Keep all former writer/delete boundaries and negative controls.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dir, '../../src')
const catalog = 'modules/resource-catalog/infrastructure/'
/**
 * RFC-401 A1: the six agent writers hand their rows to the one Agent mutation participant
 * (`agentMutationParticipant.ts`), which alone drives the ordered write program. The seeds use its
 * trusted seed insert. `tests/architecture/rfc401-resource-write-participants.test.ts` locks the rest.
 */
const agentParticipant = 'agentMutationParticipant.ts'
const agentWriters = [
  'agentRepository.ts',
  'digitalEmployeeAgentTemplateCatalog.ts',
  'demoResourceCatalogSeed.ts',
  'fusionResourceSeed.ts',
  'aggregateAdapters/intentApplyResourcePorts.ts',
  'aggregateAdapters/resourcePackageMutationArms.ts',
]
/**
 * RFC-401 A3: the workflow writers hand their rows to the one Workflow mutation participant
 * (`workflowMutationParticipant.ts`), which alone drives the definition + dependency-index write program; the seeds use
 * its trusted seed writes. RFC-401 T6 (proposal G5) deleted the test-only legacy writers (`legacy/workflow.ts`), so the
 * participant is the program's only caller.
 */
const workflowParticipant = 'workflowMutationParticipant.ts'
const workflowWriters = [
  'workflowRepository.ts',
  'demoResourceCatalogSeed.ts',
  'fusionResourceSeed.ts',
  'aggregateAdapters/intentApplyResourcePorts.ts',
  'aggregateAdapters/resourcePackageMutationArms.ts',
]
const workflowReads = 'workflowPersistence.ts'
const lookups = [
  'mcpRepository.ts',
  'pluginRepository.ts',
  'agentPersistenceSemantics.ts',
  'workflowPersistenceSemantics.ts',
  'skills/skillWriteStore.ts',
  // RFC-401 T5：删除前的事务内复查住在唯一的 skill 写入参与者里。
  'skills/skillMutationParticipant.ts',
]
function bypasses(source: string, kind: 'agent' | 'workflow' | 'lookup'): boolean {
  if (kind === 'lookup')
    return /\blike\s*\(\s*agents\.|JSON\.parse\(row\.(?:dependsOn|definition)\)/.test(source)
  if (kind === 'workflow')
    return /\.(?:insert|update)\(workflows\)|insertOne\([^,]+,\s*workflows/.test(source)
  return (
    /\.insert\(agents\)|insertOne\([^,]+,\s*agents|updateAgentPersistenceValues\(/.test(source) ||
    /\.update\(agents\)\s*\.set\(\{[^}]*\b(?:skills|dependsOn|mcp|plugins)\s*:/.test(source)
  )
}
/** RFC-401 A1: the ordinary update reads, fences, validates and writes inside one serializable transaction. */
function updatesThroughParticipant(source: string): boolean {
  const start = source.indexOf('async update(authority, id, submitted, fence)')
  if (start < 0) return false
  const body = source.slice(start, source.indexOf('async delete(', start))
  const transaction = body.indexOf('runResourceCatalogTransaction(')
  return transaction >= 0 && body.indexOf('mutations(transaction).update(') > transaction
}
function read(path: string): string {
  return readFileSync(resolve(root, path), 'utf8')
}

describe('RFC-395 F target reference boundaries', () => {
  test('all six agent writers and workflow writers delegate their original transaction', () => {
    expect(new Set([...agentWriters, ...workflowWriters, ...lookups]).size).toBeGreaterThanOrEqual(
      12,
    )
    for (const file of agentWriters) {
      const source = read(catalog + file)
      expect(source, file).toMatch(/\b(?:createAgentMutationParticipant|insertSeedAgent)\(/)
      expect(source, file).not.toContain('createAgentReferenceWriteParticipant(')
      expect(bypasses(source, 'agent'), file).toBe(false)
    }
    const participant = read(catalog + agentParticipant)
    expect(participant).toContain('createAgentReferenceWriteParticipant(')
    expect(bypasses(participant, 'agent')).toBe(false)
    for (const file of workflowWriters) {
      const source = read(catalog + file)
      expect(source, file).toMatch(
        /\b(?:createWorkflowMutationParticipant|insertSeedWorkflow|repairSeedWorkflow)\(/,
      )
      expect(source, file).not.toContain('createWorkflowDefinitionWriteParticipant(')
      expect(bypasses(source, 'workflow'), file).toBe(false)
    }
    const participantSource = read(catalog + workflowParticipant)
    expect(participantSource).toContain('createWorkflowDefinitionWriteParticipant(')
    expect(bypasses(participantSource, 'workflow')).toBe(false)
    const reads = read(catalog + workflowReads)
    expect(reads).not.toContain('createWorkflowDefinitionWriteParticipant(')
    expect(bypasses(reads, 'workflow')).toBe(false)
    expect(updatesThroughParticipant(read(catalog + 'agentRepository.ts'))).toBe(true)
    expect(read(catalog + 'fusionResourceSeed.ts')).toContain('runResourceCatalogTransaction(')
    const fusion = read('modules/knowledge-evolution/infrastructure/fusionRepository.ts')
    expect(fusion).toContain(
      'input.resourceSeed.seed(seed, { repair: repairFusionWorkflowDefinition })',
    )
    expect(fusion).not.toMatch(
      /\.(?:insert|update)\((?:agents|workflows)\)|insertOne\([^,]+,\s*(?:agents|workflows)/,
    )
  })
  test('reverse scans stay in the relation adapters and both delete phases keep their lookup', () => {
    for (const file of lookups) expect(bypasses(read(catalog + file), 'lookup'), file).toBe(false)
    for (const [file, factory, mutation] of [
      ['mcpRepository.ts', 'createAgentMcpReferenceLookup', 'mutation'],
      ['pluginRepository.ts', 'createAgentPluginReferenceLookup', 'deletion'],
    ] as const) {
      const source = read(catalog + file)
      expect(source).toContain(`${factory}(transaction).find(${mutation}.id)`)
      expect(source.match(new RegExp(`${factory}\\(`, 'g'))).toHaveLength(2)
    }
    // RFC-738: a skill's look-up before the lock is the deletion's own step in the application, through the port.
    expect(read('modules/resource-catalog/application/skills/skillWrites.ts')).toContain(
      'await references.find(skill.id)',
    )
    expect(read('modules/resource-catalog/composition/skillOperations.ts')).toContain(
      'references: createAgentSkillReferenceLookup(input.db)',
    )
    expect(read(catalog + 'skills/skillMutationParticipant.ts')).toContain(
      'await createAgentSkillReferenceLookup(tx).find(input.skillId)',
    )
    expect(
      read('modules/resource-catalog/application/agents/agentDependencyValidation.ts'),
    ).not.toContain('JSON.parse')
  })
  test('runtime readers and writers use target relations and the shared parser index', () => {
    const reader = read(catalog + 'agentPersistence.ts')
    const writer = read(catalog + 'agentReferenceWrite.ts')
    for (const table of [
      'agentSkillRefs',
      'agentMcpRefs',
      'agentPluginRefs',
      'agentDependencies',
    ]) {
      expect(reader).toContain(table)
      expect(writer).toContain(`transaction.insert(${table})`)
      expect(writer).toContain(`transaction.delete(${table})`)
    }
    expect(reader).toContain('orderBy(asc(agentSkillRefs.ordinal))')
    expect(reader).not.toMatch(/row\.(?:skills|dependsOn|mcp|plugins)\b/)
    const lookup = read(catalog + 'referenceLookup.ts')
    expect(lookup).not.toMatch(
      /\blike\s*\(|\bLIKE\b|JSON\.parse|decodeWorkflowReferenceDocument|matchesStoredAgentReference/,
    )
    expect(lookup).toContain('exists(')
    expect(lookup).toContain('eq(index.revision, workflows.version)')
    expect(lookup).toContain("kind === 'agent' ? 'id' : 'name'")
    const workflow = read(catalog + 'workflowDefinitionWrite.ts')
    expect(workflow).toContain('workflowDependencyIndexEntries(')
    expect(workflow).toMatch(/transaction\s*\.delete\(workflowDependencyIndex\)/)
    expect(workflow).toMatch(/transaction\s*\.insert\(workflowDependencyIndex\)/)
    expect(read(catalog + 'migration/workflowDocument.ts')).toContain(
      'workflowDependencyIndexEntries(',
    )
    const publicSource = read('modules/resource-catalog/public/participants.ts')
    const boot = publicSource.slice(
      publicSource.indexOf('export interface SkillCatalogBootParticipant'),
      publicSource.indexOf('export interface DemoResourceCatalogSeedMarkerContext'),
    )
    expect(boot).toContain('recoverOperations()')
    expect(boot).not.toMatch(/runIdentityMigrationBarrier|backfillLegacyVersions/)
  })
  test('negative controls catch each retired boundary and accept participant calls', () => {
    expect(
      updatesThroughParticipant(
        'async update(authority, id, submitted, fence) { return runResourceCatalogTransaction(db, (transaction) => mutations(transaction).update(owner, input)) } async delete(',
      ),
    ).toBe(true)
    expect(
      updatesThroughParticipant(
        'async update(authority, id, submitted, fence) { prepareAgentReferenceUpdate(input); runResourceCatalogTransaction(db); } async delete(',
      ),
    ).toBe(false)
    expect(bypasses('await tx.insert(agents).values(values)', 'agent')).toBe(true)
    expect(bypasses('await tx.update(agents).set({ skills: raw })', 'agent')).toBe(true)
    expect(bypasses('await tx.update(agents).set({ name: newName })', 'agent')).toBe(false)
    expect(bypasses('await tx.update(workflows).set({ definition })', 'workflow')).toBe(true)
    expect(bypasses('like(agents.mcp, pattern)', 'lookup')).toBe(true)
    expect(bypasses('JSON.parse(row.dependsOn)', 'lookup')).toBe(true)
    expect(bypasses('await createAgentReferenceWriteParticipant(tx).insert(input)', 'agent')).toBe(
      false,
    )
    expect(
      bypasses('await createWorkflowDefinitionWriteParticipant(tx).update(input)', 'workflow'),
    ).toBe(false)
  })
})
