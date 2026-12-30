// RFC-748: the round that repairs a failed verification, from the button to the delivered commit. The runtime, the
// design, the workspace with real Git, the check scripts and the records are the product's; only the tool is a function
// of the test. These cases catch a tool that does not know what failed, a repair that delivers only itself, half
// written files that nobody can tell from the failure, and a workspace in which no later round can start.
import { afterEach, expect, test } from 'bun:test'
import { linkSync, mkdtempSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import {
  canonicalJson,
  ScriptNodeSchema,
  WorkflowDefinitionSchema,
  type GraphVerificationFailure,
} from '@agent-workflow/shared'
import { graphExecutionContractRegistrations } from '@/modules/development-automation/application/graph-development/toolContracts'
import { composeExecutionContract } from '@/modules/execution-contract/composition'
import { EXECUTION_CONTRACT_SCRIPT_INPUT_PORT } from '@/modules/execution-contract/public/types'
import {
  actorOfDirectAuthority,
  admitDaemonIdentity,
} from '@/modules/identity-access/infrastructure/local/localCredentialAdmission'
import type { RootTaskLaunchRequest } from '@/modules/task-execution/application/launch/rootTaskLaunch'
import {
  DIGITAL_EMPLOYEE_PROMPT_KEY,
  DIGITAL_EMPLOYEE_RESULT_PORT,
} from '@/modules/task-execution/domain/digitalEmployeeHost'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { digitalEmployeeExecution } from './helpers/digitalEmployeeExecution'
import { describeEachProvider } from './helpers/eachProvider'
import {
  crash,
  designAsItIs,
  designWith,
  git,
  graphJourney,
  LABELS,
  RIGHT_RULE,
  step,
  turns,
  wholeReport,
  WRONG_RULE,
  type GraphJourney,
  type ImplementationResult,
  type JourneyOptions,
  type Tool,
  type ToolCall,
  type ToolEnd,
} from './helpers/graphEmployeeJourney'
import { composeTestIdentityAccess } from './helpers/identityAccessRuntime'
import { useScopedSpy } from './helpers/scopedSpy'

const spies = useScopedSpy()
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const JOURNEY_MS = 120_000

// ---------------------------------------------------------------- what the tool does
/** The first round: one file changed, one deleted, one renamed, and the rule answers the wrong word. */
const wrongRule =
  (name = '第一轮'): Tool =>
  (call) => {
    call.write('src/booking.js', WRONG_RULE)
    call.remove('src/legacy.js')
    call.remove('src/names.js')
    call.write('src/labels.js', LABELS)
    return { report: wholeReport(name) }
  }
const rightRule =
  (name: string, change?: Partial<ImplementationResult>): Tool =>
  (call) => {
    call.write('src/booking.js', RIGHT_RULE)
    return { report: wholeReport(name, change) }
  }
/** Half of a change, and then the tool is gone. */
const halfWork = (call: ToolCall): ToolEnd => {
  call.write('src/half.js', 'half written\n')
  call.remove('src/labels.js')
  return crash()
}
const seen = (call: ToolCall) => ({ files: call.files(), rule: call.read('src/booking.js') })

const WHOLE_CHANGE = {
  added: ['src/labels.js'],
  modified: ['src/booking.js'],
  deleted: ['src/legacy.js', 'src/names.js'],
}
const FAILED_CANDIDATE = {
  files: ['checks/names.js', 'checks/unit.js', 'src/booking.js', 'src/labels.js'],
  rule: WRONG_RULE,
}
const WITH_HALF_WORK = {
  files: ['checks/names.js', 'checks/unit.js', 'src/booking.js', 'src/half.js'],
  rule: WRONG_RULE,
}
const UNIT_FAILED: GraphVerificationFailure = {
  key: 'step-failed:checks@1:unit',
  kind: 'step-failed',
  summary: 'checks@1 步骤 unit 退出码 7',
  profile: 'checks@1',
  step: 'unit',
  exitCode: 7,
}
const STILL_ASKED_FOR = { code: 'graph-repair-already-requested' }
const text = (call: ToolCall, path: string) => call.failure.get(path)?.toString()
const json = (call: ToolCall, path: string) => JSON.parse(text(call, path)!)
const folderOf = (call: ToolCall) => `${call.input.materials.materialDirectory}/verification`
const DELIVERY = '交付说明写全部改动：它会成为提交说明与合并请求的标题和说明。'
const CONTINUE = '在现有改动上继续，不要从头重写；'
const directions = (folder: string, start = CONTINUE, delivery = DELIVERY) =>
  [
    `这是一次修复：上一次整次验证没有通过。先读 \`${folder}/failure.json\`，再看其中列出的文件，找出原因。日志里的绝对路径来自校验用的副本，对应当前工作区里的同名相对路径。${start}不要放宽需求，不要删除或跳过测试。`,
    `平台只采用本轮的报告：追溯和测试引用要写全部改动，不能只写这次修复。以前各轮的报告在 \`${folder}/earlier/\`，仍然正确的部分照抄；每一份缺了什么，\`failure.json\` 里写着。完成后平台会重新执行整次验证。${delivery}`,
  ].join('\n')

/** What each kind of tool is given for a round: the text in front of its work, and the work itself. */
async function launched(
  db: PersistenceDb,
  kind: 'agent' | 'workflow' | 'program',
  call: ToolCall,
  j: GraphJourney,
) {
  const identity = composeTestIdentityAccess(db)
  const admitted = await admitDaemonIdentity(identity)
  if (!admitted) throw new Error('fixture daemon identity unavailable')
  const actor = actorOfDirectAuthority(admitted)
  const notUsed = (member: string) => async (): Promise<never> => {
    throw new Error(`${member} is not used by a launch`)
  }
  const boundary = new Error('the launch is captured here')
  let captured: RootTaskLaunchRequest | undefined
  const execution = digitalEmployeeExecution(db, {
    resolveActor: async () => actor,
    resourceAuthorityFor: () => ({
      actor,
      authority: identity.directAuthority.authorityForLegacyProjection(actor),
      resources: {
        loadAuthorized: notUsed('resources.loadAuthorized'),
        freezeCallClosure: notUsed('resources.freezeCallClosure'),
      },
    }),
    launch: {
      async launch(request) {
        captured = request
        throw boundary
      },
    },
    tasks: { get: async () => null, cancel: notUsed('tasks.cancel') },
    readModels: { executionOutcome: { find: notUsed('executionOutcome.find') } },
    resourceUsage: { read: notUsed('resourceUsage.read') },
    agents: {
      get: async (id) => ({
        id,
        name: 'the tool',
        updatedAt: 1,
        outputs: [DIGITAL_EMPLOYEE_RESULT_PORT],
      }),
    },
    workflows: {
      get: async (id) => ({
        id,
        name: 'the tool',
        version: 1,
        definition: WorkflowDefinitionSchema.parse({ $schema_version: 7 }),
      }),
    },
    executionMetadata: { load: notUsed('executionMetadata.load') },
    humanReview: { inspect: notUsed('humanReview.inspect') },
    programs: {
      read: async () => ({
        kind: 'ok',
        source: 'console.log("the tool")',
        parameterValuesJson: '{}',
      }),
    },
    workspace: { ...j.graph.workspace, validate: notUsed('workspace.validate') },
    executionContracts: composeExecutionContract({
      registrations: graphExecutionContractRegistrations,
      resources: { inspect: notUsed('resources.inspect') },
      programFixtures: { run: notUsed('programFixtures.run') },
    }),
  })
  const implementation = {
    agent: { kind, agentRef: { id: 'the-tool', revision: 1 } },
    workflow: { kind, workflowRef: { id: 'the-tool', revision: 1 } },
    program: {
      kind,
      runtimeKind: 'node',
      executableArtifactRef: 'program:the-tool',
      executableDigest: 'f'.repeat(64),
      parameterValuesRef: null,
      runtimeProfileRef: { id: 'the-runtime', revision: 1 },
    },
  }[kind]
  await expect(
    execution.launch({
      plan: {
        ...call.plan,
        implementationKind: kind,
        implementationJson: JSON.stringify(implementation),
      },
      taskId: `launched-as-${kind}`,
    }),
  ).rejects.toBe(boundary)
  if (!captured) throw new Error('nothing was launched')
  if (kind === 'program') {
    const script = captured.subject.workflowSnapshot.nodes.find((node) => node.kind === 'script')
    return {
      instructions: ScriptNodeSchema.parse(script).env?.DIGITAL_EMPLOYEE_MATERIAL_INSTRUCTIONS,
      input: JSON.parse(String(captured.task.inputs[EXECUTION_CONTRACT_SCRIPT_INPUT_PORT])),
    }
  }
  const prompt = String(captured.task.inputs[DIGITAL_EMPLOYEE_PROMPT_KEY])
  const marker = '\n\nINPUT_JSON\n'
  return {
    instructions: prompt.slice(0, call.instructions!.length),
    input: JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length)),
  }
}

describeEachProvider('RFC-748 the round that repairs a failed verification', (harness) => {
  async function journey(options: Omit<JourneyOptions, 'root'>) {
    const root = mkdtempSync(join(tmpdir(), 'rfc748-round-'))
    roots.push(root)
    return await graphJourney(harness.db, { root, ...options })
  }
  /** The first implementation ended and its candidate failed: the task waits for the person. */
  async function stopped(options: Omit<JourneyOptions, 'root' | 'implement'>, ...later: Tool[]) {
    const j = await journey({ implement: turns(wrongRule(), ...later), ...options })
    await j.request()
    expect(await j.settle()).toMatchObject({
      state: 'blocked',
      blockReason: '候选校验未通过：checks@1 步骤 unit 退出码 7。',
    })
    return j
  }
  const passed = async (j: GraphJourney) => {
    expect(await j.settle()).toMatchObject({
      state: 'active',
      currentWorkItemRef: 'deliver-result',
    })
    expect(await j.repair()).toBeNull()
  }
  const implementations = (j: GraphJourney) => j.callsOf('implement-change')
  /** A record as an earlier version of the product left it. */
  async function rewriteRecord(
    j: GraphJourney,
    id: string,
    edit: (payload: Record<string, unknown>) => Record<string, unknown>,
  ) {
    const record = (await j.store.record(j.designId, id))!
    await j.store.updateRecord(
      {
        ...record,
        version: record.version + 1,
        payloadJson: canonicalJson(edit(JSON.parse(record.payloadJson))),
      },
      record.version,
    )
  }

  test(
    'the tool gets the failure with its logs and reports, changes one file, and the whole change is delivered',
    async () => {
      let atStart: ReturnType<typeof seen> | null = null
      const j = await stopped(
        { retries: { defaultNodeRetries: 0, sessionRestartBudget: 1 } },
        halfWork,
        (call) => {
          atStart = seen(call)
          return rightRule('第二轮')(call)
        },
      )
      const [failed] = await j.verifications()
      expect(failed!.candidate!.changed).toEqual(WHOLE_CHANGE)
      expect(await j.repair()).toEqual({
        state: 'available',
        verificationId: failed!.id,
        basisId: j.approved.basisId,
        reviewReceiptId: j.approved.reviewReceiptId,
        failures: [UNIT_FAILED],
        forPeople: [],
        notRun: [{ profile: 'checks@1', step: 'names' }],
        omitted: [],
        repairs: { rounds: 0, lastChangedNothing: false },
        unfinishedRound: false,
        published: false,
        limits: false,
      })

      await j.startRepair()
      await passed(j)
      const [first, crashed, retried] = implementations(j)
      expect(implementations(j)).toHaveLength(3)
      // Nobody asked the first round to repair anything.
      expect([first!.instructions, first!.failure.size]).toEqual([null, 0])
      expect(first!.input.materials).not.toHaveProperty('verificationFailure')

      expect([...crashed!.failure.keys()]).toEqual([
        'earlier/1.json',
        'execution-1.json',
        'failure.json',
        'logs/1.txt',
        'reports/1',
      ])
      const unitFailed = { ...UNIT_FAILED, evidenceFiles: ['logs/1.txt', 'reports/1'] }
      expect(json(crashed!, 'failure.json')).toEqual({
        verificationId: failed!.id,
        verifiedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
        candidateTreeOid: failed!.candidate!.treeOid,
        superseded: false,
        workspaceChanged: false,
        failures: [unitFailed],
        forPeople: [],
        acceptanceComments: [],
        notRun: [{ profile: 'checks@1', step: 'names' }],
        changedPaths: WHOLE_CHANGE,
        report: 'earlier/1.json',
        earlierVerifications: [],
        files: [
          { file: 'execution-1.json', profile: 'checks@1' },
          { file: 'logs/1.txt', profile: 'checks@1', step: 'unit' },
          { file: 'reports/1', profile: 'checks@1', step: 'unit', path: 'reports/unit.xml' },
        ],
        omitted: [],
      })
      expect(text(crashed!, 'logs/1.txt')).toBe('booking-test: expected booked, got free\n')
      expect(text(crashed!, 'reports/1')).toBe('<testcase name="booking-test">free</testcase>')
      expect(json(crashed!, 'execution-1.json').receipt.steps).toMatchObject([
        { stepId: 'unit', ok: false, exitCode: 7 },
      ])
      expect(json(crashed!, 'earlier/1.json')).toEqual(wholeReport('第一轮').result)
      expect(crashed!.input.materials.verificationFailure).toEqual({
        verificationId: failed!.id,
        failures: [unitFailed],
        forPeople: [],
        omitted: [],
        rounds: 0,
      })
      expect(crashed!.instructions).toBe(directions(folderOf(crashed!)))

      // The second attempt starts from the candidate that failed, with what the first round deleted still gone, and
      // reads exactly what the first attempt read.
      expect([retried!.attempt.ordinal, retried!.attempt.mode]).toEqual([1, 'fresh-scene'])
      expect(atStart as unknown).toEqual(FAILED_CANDIDATE)
      expect(retried!.instructions).toBe(crashed!.instructions)
      expect(retried!.input).toEqual(crashed!.input)
      expect([...retried!.failure]).toEqual([...crashed!.failure])

      const [repaired] = await j.verifications()
      expect(repaired!.candidate!.changed).toEqual(WHOLE_CHANGE)
      expect(repaired!.implementationRoundRef).toBe(retried!.plan.roundRef)
      await j.drive(j.next('publish-mr'))
      const delivery = (await j.store.links(j.designId))
        .filter((link) => link.id.startsWith('delivery:'))
        .map((link) => JSON.parse(link.payloadJson))
      expect(delivery).toHaveLength(1)
      expect(delivery[0].deliveryContent).toEqual({
        commitMessage: 'feat: 第二轮',
        title: '第二轮 的标题',
        description: '第二轮 的说明',
      })
      const { commitSha } = delivery[0].result
      expect(git(j.repositoryPath, 'show', '-s', '--format=%s', commitSha)).toBe('aw: feat: 第二轮')
      expect(git(j.repositoryPath, 'ls-tree', '-r', '--name-only', commitSha).split('\n')).toEqual(
        FAILED_CANDIDATE.files,
      )
      expect(git(j.repositoryPath, 'show', `${commitSha}:src/booking.js`)).toBe(RIGHT_RULE.trim())
    },
    JOURNEY_MS,
  )

  test(
    'a report about the repair alone fails by the name of what it lacks, and the next round gets every earlier report',
    async () => {
      const onlyTheRepair = {
        traceProposals: wholeReport('第二轮').result.traceProposals.slice(0, 1),
        testRefs: wholeReport('第二轮').result.testRefs.slice(0, 1),
      }
      const j = await stopped({}, rightRule('第二轮', onlyTheRepair), (call) => ({
        report: wholeReport('第三轮', {
          deliveryContent: json(call, 'earlier/1.json').deliveryContent,
        }),
      }))
      const [firstFailure] = await j.verifications()
      await j.startRepair()
      const missing = [
        {
          kind: 'test-reference-missing',
          summary:
            '没有一条对得上的追溯点名测试 checks/names.js#names-test（只写在 testRefs 里不算），checks@1 没有运行',
        },
        {
          kind: 'requirement-untraced',
          summary: '需求没有有效的代码追溯：界面名称（names）',
        },
      ]
      expect(await j.settle()).toMatchObject({
        state: 'blocked',
        blockReason: `候选校验未通过：${missing.map((failure) => failure.summary).join('；')}。`,
      })
      expect(await j.repair()).toMatchObject({
        state: 'available',
        failures: missing,
        repairs: { rounds: 1, lastChangedNothing: false },
      })
      await j.startRepair()
      await passed(j)

      const third = implementations(j)[2]!
      const failure = json(third, 'failure.json')
      expect(failure.failures).toMatchObject(missing)
      // Newest first: the report that lacks something, then the one that had it all.
      expect(json(third, 'earlier/1.json')).toEqual(wholeReport('第二轮', onlyTheRepair).result)
      expect(json(third, 'earlier/2.json')).toEqual(wholeReport('第一轮').result)
      expect(failure.report).toBe('earlier/1.json')
      expect(failure.earlierVerifications).toEqual([
        {
          verificationId: firstFailure!.id,
          verifiedAt: expect.any(String),
          failures: [UNIT_FAILED],
          changedFiles: true,
          report: 'earlier/2.json',
        },
      ])
      expect(third.input.materials.verificationFailure.rounds).toBe(1)
    },
    JOURNEY_MS,
  )

  test(
    'after a repair that crashed, another repair starts from the candidate that failed',
    async () => {
      let atStart: ReturnType<typeof seen> | null = null
      const j = await stopped({}, halfWork, (call) => {
        atStart = seen(call)
        return rightRule('第三轮')(call)
      })
      await j.startRepair()
      expect(await j.settle()).toMatchObject({
        state: 'blocked',
        blockReason: 'execution-failed: the tool crashed',
      })
      expect(await j.repair()).toMatchObject({
        state: 'available',
        failures: [UNIT_FAILED],
        repairs: { rounds: 0 },
        unfinishedRound: true,
      })
      await j.startRepair()
      await passed(j)
      expect(atStart as unknown).toEqual(FAILED_CANDIDATE)
      expect(json(implementations(j)[2]!, 'failure.json')).toMatchObject({
        superseded: false,
        workspaceChanged: false,
      })
    },
    JOURNEY_MS,
  )

  test(
    'going on after a repair that crashed keeps its changes, its failure and its request',
    async () => {
      let atStart: ReturnType<typeof seen> | null = null
      const j = await stopped({}, halfWork, (call) => {
        atStart = seen(call)
        call.remove('src/half.js')
        call.write('src/labels.js', LABELS)
        return rightRule('第三轮')(call)
      })
      const { eventId } = await j.startRepair()
      expect((await j.settle()).state).toBe('blocked')
      // It would be told that the half of a change did not pass, and that would replace the failure on the page.
      await expect(j.verifyAgain()).rejects.toMatchObject(STILL_ASKED_FOR)
      expect(await j.repair()).toMatchObject({ state: 'available', failures: [UNIT_FAILED] })
      await j.resume()
      await passed(j)
      expect(atStart as unknown).toEqual(WITH_HALF_WORK)
      const [, crashed, continued] = implementations(j)
      // The log describes the candidate that failed, and the workspace is no longer exactly that.
      expect(json(continued!, 'failure.json')).toEqual({
        ...json(crashed!, 'failure.json'),
        workspaceChanged: true,
      })
      expect(continued!.instructions).toBe(directions(folderOf(continued!)))
      const request = (await j.store.records(j.designId)).find(
        (record) =>
          record.kind === 'implementation' && JSON.parse(record.payloadJson).eventId === eventId,
      )!
      const report = (await j.store.links(j.designId)).find(
        (link) => link.id === `implementation:${continued!.plan.roundRef}`,
      )!
      expect(JSON.parse(report.payloadJson)).toMatchObject({
        requestId: request.id.slice('implementation:'.length),
        repair: { verificationId: (await j.verifications()).at(-1)!.id },
      })
    },
    JOURNEY_MS,
  )

  const links = test.skipIf(process.platform === 'win32')
  for (const [ending, end] of [
    ['reported its work', () => ({ report: wholeReport('第二轮') })],
    ['gave no usable report', () => ({ report: { summary: '没有结果' } })],
    ['crashed', () => crash()],
    ['ran out of time', () => crash('the task ran out of time')],
  ] as const)
    for (const way of ['another repair', 'going on'] as const)
      links(
        `a tool that left a symbolic link and ${ending} does not stop ${way}`,
        async () => {
          let atStart: ReturnType<typeof seen> | null = null
          const j = await stopped(
            {},
            (call) => {
              call.link('src/shortcut.js', 'booking.js')
              call.write('src/half.js', 'half written\n')
              return end()
            },
            (call) => {
              atStart = seen(call)
              return rightRule('第三轮')(call)
            },
          )
          await j.startRepair()
          expect((await j.settle()).state).toBe('blocked')
          if (way === 'going on') await j.resume()
          else await j.startRepair()
          await passed(j)
          // What that round changed goes with the link.
          expect(atStart as unknown).toEqual(FAILED_CANDIDATE)
          expect(json(implementations(j)[2]!, 'failure.json')).toMatchObject({
            workspaceChanged: false,
          })
        },
        JOURNEY_MS,
      )

  for (const { leaves, leave } of [
    {
      leaves: 'a hard link',
      leave: (folder: string) => linkSync(join(folder, 'half.js'), join(folder, 'extra')),
    },
    {
      leaves: 'a file too large for a result',
      leave: (folder: string) => {
        writeFileSync(join(folder, 'extra'), '')
        truncateSync(join(folder, 'extra'), 129 * 1024 * 1024)
      },
    },
  ])
    test(
      `going on after a round that crashed and left ${leaves} keeps its work: the next one can start with it`,
      async () => {
        let atStart: ReturnType<typeof seen> | null = null
        const j = await stopped(
          {},
          (call) => {
            const end = halfWork(call)
            leave(join(call.workspacePath, 'src'))
            return end
          },
          (call) => {
            atStart = seen(call)
            for (const path of ['src/half.js', 'src/extra']) call.remove(path)
            call.write('src/labels.js', LABELS)
            return rightRule('第三轮')(call)
          },
        )
        await j.startRepair()
        expect((await j.settle()).state).toBe('blocked')
        await j.resume()
        await passed(j)
        expect(atStart as unknown).toEqual({
          ...WITH_HALF_WORK,
          files: [...WITH_HALF_WORK.files, 'src/extra'].sort(),
        })
      },
      JOURNEY_MS,
    )

  test(
    'going on keeps the work of a round that crashed when the round after it could not start',
    async () => {
      let atStart: ReturnType<typeof seen> | null = null
      const j = await stopped({}, halfWork, (call) => {
        atStart = seen(call)
        call.remove('src/half.js')
        call.write('src/labels.js', LABELS)
        return rightRule('第三轮')(call)
      })
      await j.startRepair()
      expect((await j.settle()).state).toBe('blocked')
      // The platform has written the input of this round by then, where the crashed one may not write.
      j.faults.checkpoint = new Error('no space left on device')
      await j.resume()
      expect(await j.settle()).toMatchObject({
        state: 'blocked',
        blockReason: 'reaction-dispatch: no space left on device',
      })
      // The files of the crashed round are still there.
      await expect(j.verifyAgain()).rejects.toMatchObject(STILL_ASKED_FOR)
      j.faults.checkpoint = null
      await j.resume()
      await passed(j)
      expect(atStart as unknown).toEqual(WITH_HALF_WORK)
    },
    JOURNEY_MS,
  )

  test(
    'a repair that could not even start has written nothing: the candidate can be verified again, and the repair asked for once more',
    async () => {
      const j = await stopped({}, rightRule('第二轮'))
      j.faults.checkpoint = new Error('no space left on device')
      await j.startRepair()
      expect(await j.settle()).toMatchObject({
        state: 'blocked',
        blockReason: 'reaction-dispatch: no space left on device',
      })
      j.faults.checkpoint = null
      await j.verifyAgain()
      expect(await j.settle()).toMatchObject({
        state: 'blocked',
        blockReason: '候选校验未通过：checks@1 步骤 unit 退出码 7。',
      })
      const [again, before] = await j.verifications()
      expect(again!.candidate!.treeOid).toBe(before!.candidate!.treeOid)
      await j.startRepair()
      await passed(j)
    },
    JOURNEY_MS,
  )

  // The time limit is most likely reached while the report is written.
  test(
    'the first implementation wrote everything and ran out of time: going on finds nothing left to change, and its files become the candidate',
    async () => {
      const j = await journey({
        implement: turns(
          (call) => {
            wrongRule()(call)
            rightRule('第一轮')(call)
            return crash('the task ran out of time')
          },
          () => ({ report: wholeReport('第二轮') }),
        ),
      })
      await j.request()
      expect(await j.settle()).toMatchObject({
        state: 'blocked',
        blockReason: 'execution-failed: the task ran out of time',
      })
      await j.resume()
      await passed(j)
      const [verification] = await j.verifications()
      expect(verification!.candidate!.changed).toEqual(WHOLE_CHANGE)
    },
    JOURNEY_MS,
  )

  const clarified = { what: 'a clarification', ask: (j: GraphJourney) => j.clarify() }
  const reviewed = {
    what: 'another review of the same basis',
    ask: (j: GraphJourney) => j.reviewAgain(),
  }
  const copying: Tool = ({ input }) => ({
    report: { summary: '设计', result: { document: input.materials.document, candidates: [] } },
  })
  for (const { what, ask, design } of [
    { ...clarified, design: designAsItIs },
    {
      ...clarified,
      what: 'a clarification whose tool copies who confirmed the checks',
      design: copying,
    },
    { ...reviewed, design: designAsItIs },
  ])
    test(
      `after ${what} the task waits, the repair is still offered, and it starts from the candidate that failed`,
      async () => {
        let atStart: ReturnType<typeof seen> | null = null
        const j = await stopped({ care: { 'design-and-clarify': design } }, (call) => {
          atStart = seen(call)
          return rightRule('第二轮')(call)
        })
        const { id } = (await j.verifications())[0]!
        await ask(j)
        expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        expect(await j.repair()).toMatchObject({
          state: 'available',
          verificationId: id,
          failures: [UNIT_FAILED],
        })
        await j.startRepair()
        await passed(j)
        expect(atStart as unknown).toEqual(FAILED_CANDIDATE)
        expect(json(implementations(j)[1]!, 'failure.json')).toMatchObject({
          superseded: false,
          workspaceChanged: false,
        })
      },
      JOURNEY_MS,
    )

  // What either of them changes in the design, or a "no", would come after a repair that had already begun.
  for (const { what, ask } of [clarified, reviewed])
    test(
      `a task that waits offers and accepts no repair during ${what}, and offers it again afterwards`,
      async () => {
        const j = await stopped({})
        const { id } = (await j.verifications())[0]!
        await j.clarify()
        expect((await j.drive()).state).toBe('waiting')
        expect((await j.repair())?.state).toBe('available')
        await ask(j)
        for (const at of ['accepted', 'its step has begun']) {
          if (at !== 'accepted') await j.drive((row) => row.activeRoundId !== null)
          expect([at, (await j.caseRow()).state, (await j.repair())?.state]).toEqual([
            at,
            'waiting',
            'busy',
          ])
          await expect(j.request({ repair: { verificationId: id } })).rejects.toMatchObject({
            code: 'graph-repair-busy',
          })
        }
        expect((await j.drive()).state).toBe('waiting')
        expect((await j.repair())?.state).toBe('available')
      },
      JOURNEY_MS,
    )

  test(
    'a clarification that changes a requirement takes the repair away: its check has to be confirmed again, the other not',
    async () => {
      const design = designWith((document) => {
        const requirement = document.elements.find((element) => element.id === 'booking')
        if (requirement) requirement.description = '同一时段最多两笔'
      })
      const j = await stopped({ care: { 'design-and-clarify': turns(designAsItIs, design) } })
      const confirmations = async () =>
        (await j.graph.commands.document(j.designId)).obligations.map((item) => [
          item.id,
          item.confirmation,
        ])
      const before = await confirmations()
      expect(before).toEqual([
        ['unique', expect.any(Object)],
        ['chinese', expect.any(Object)],
      ])
      await j.clarify()
      expect((await j.drive()).state).toBe('waiting')
      expect(await confirmations()).toEqual([['unique', undefined], before[1]!])
      expect((await j.repair())?.state).toBe('unapproved')
      const { id } = (await j.verifications())[0]!
      await expect(j.request({ repair: { verificationId: id } })).rejects.toMatchObject({
        code: 'graph-basis-stale',
      })
    },
    JOURNEY_MS,
  )

  test(
    'work that stopped before the first verification goes on with its request, however often it stops',
    async () => {
      const starts: ReturnType<typeof seen>[] = []
      const watched =
        (tool: Tool): Tool =>
        (call) => {
          starts.push(seen(call))
          return tool(call)
        }
      const j = await journey({
        implement: turns(
          (call) => {
            call.write('src/half.js', 'half written\n')
            return crash()
          },
          watched((call) => {
            call.write('src/more.js', 'more\n')
            return crash()
          }),
          watched((call) => {
            call.remove('src/half.js')
            call.remove('src/more.js')
            wrongRule()(call)
            return rightRule('第三轮')(call)
          }),
        ),
      })
      await j.request()
      expect((await j.settle()).state).toBe('blocked')
      expect(await j.repair()).toBeNull()
      await j.resume()
      expect((await j.settle()).state).toBe('blocked')
      await j.resume()
      await passed(j)
      // Each round finds what the ones before it left.
      expect(starts.map((start) => start.files.filter((path) => /half|more/.test(path)))).toEqual([
        ['src/half.js'],
        ['src/half.js', 'src/more.js'],
      ])
      const [first, second, third] = implementations(j)
      for (const call of [second!, third!]) {
        expect(call.input.materials.request).toEqual(first!.input.materials.request)
        expect([call.instructions, call.failure.size]).toEqual([null, 0])
      }
    },
    JOURNEY_MS,
  )

  links(
    'a link that the very first round left does not stop the work from going on',
    async () => {
      const starts: string[][] = []
      const j = await journey({
        implement: turns(
          (call) => {
            call.link('node_modules/.bin/tool', '../tool.js')
            return crash()
          },
          (call) => {
            starts.push(call.files())
            wrongRule()(call)
            return rightRule('第二轮')(call)
          },
        ),
      })
      await j.request()
      expect((await j.settle()).state).toBe('blocked')
      await j.resume()
      await passed(j)
      expect(starts).toEqual([
        ['checks/names.js', 'checks/unit.js', 'src/booking.js', 'src/legacy.js', 'src/names.js'],
      ])
    },
    JOURNEY_MS,
  )

  test(
    'a repair that failed before its tool started goes on as that repair, not as the work before it',
    async () => {
      const j = await stopped({}, rightRule('第二轮'))
      const prepare = spies.spy(j.graph.workspace, 'prepare').mockImplementation(async () => {
        throw new Error('the workspace cannot be reached')
      })
      await j.startRepair()
      expect(await j.settle()).toMatchObject({
        state: 'blocked',
        blockReason: 'reaction-dispatch: the workspace cannot be reached',
      })
      prepare.mockRestore()
      // Nothing was written, so there is nothing to drop.
      expect(await j.repair()).toMatchObject({ state: 'available', unfinishedRound: false })
      await j.resume()
      await passed(j)
      const [, repair] = implementations(j)
      expect(json(repair!, 'failure.json')).toMatchObject({
        failures: [{ kind: 'step-failed' }],
        workspaceChanged: false,
      })
    },
    JOURNEY_MS,
  )

  for (const change of [
    {
      name: 'the design changed',
      reason: '相关设计已变化，请重新预览并审核',
      async arrange(j: GraphJourney) {
        const document = await j.graph.commands.document(j.designId)
        document.elements[0]!.description = '同一时段最多两笔'
        await j.graph.commands.change(j.designId, {
          requestId: 'changed-meanwhile',
          expectedRevision: document.revision,
          document,
        })
      },
    },
    {
      name: 'the approval was taken back',
      reason: '批准回执不可读取或已撤回',
      async arrange(j: GraphJourney) {
        j.approvals.withdrawn = true
      },
    },
  ])
    test(
      `work that stopped does not go on after ${change.name}, and says so`,
      async () => {
        const j = await journey({ implement: turns(() => crash()) })
        await j.request()
        expect((await j.settle()).state).toBe('blocked')
        await change.arrange(j)
        await j.resume()
        expect(await j.settle()).toMatchObject({
          state: 'blocked',
          blockReason: `reaction-dispatch: ${change.reason}`,
        })
        expect(implementations(j)).toHaveLength(1)
      },
      JOURNEY_MS,
    )

  test(
    'a finished repair whose verification crashed is verified, not thrown away',
    async () => {
      const j = await stopped({}, (call) => {
        j.faults.verification = new Error('the program that runs the checks cannot be reached')
        return rightRule('第二轮')(call)
      })
      const { id } = (await j.verifications())[0]!
      await j.startRepair()
      const row = await j.settle()
      expect([row.state, row.currentWorkItemRef]).toEqual(['blocked', 'verify-change'])
      expect(row.blockReason).toContain('the program that runs the checks cannot be reached')
      expect(await j.repair()).toMatchObject({ state: 'unverified', verificationId: id })
      await expect(j.request({ repair: { verificationId: id } })).rejects.toMatchObject({
        code: 'graph-repair-verification-outdated',
      })
      j.faults.verification = null
      await j.resume()
      await passed(j)
      expect(implementations(j)).toHaveLength(2)
    },
    JOURNEY_MS,
  )

  test(
    'an acceptance that a person judged as failed goes to the tool at once, without the person',
    async () => {
      const PERSON = 'person-of-the-acceptance'
      const j = await journey({
        manualCheck: true,
        implement: turns(
          (call) => {
            wrongRule()(call)
            return rightRule('第一轮')(call)
          },
          (call) => {
            call.write(
              'src/labels.js',
              "export const labels = { booking: '预约', cancel: '取消' }\n",
            )
            return { report: wholeReport('第二轮') }
          },
        ),
      })
      await j.request()
      expect(await j.settle()).toMatchObject({
        state: 'blocked',
        blockReason: '候选校验未通过：还没有人工验收：名称读起来自然。',
      })
      expect(await j.repair()).toMatchObject({ state: 'nothing-to-repair', failures: [] })
      const judge = async (result: 'passed' | 'failed', comment: string) => {
        const [verification] = await j.verifications()
        await j.graph.accept(
          j.designId,
          {
            requestId: j.requestId('acceptance'),
            basisId: j.approved.basisId,
            candidateTreeOid: verification!.candidate!.treeOid,
            obligationIds: ['wording'],
            result,
            comment,
          },
          PERSON,
        )
      }
      await judge('failed', '缺少“取消”的名称')
      const verifications = (await j.verifications()).length
      expect(await j.repair()).toMatchObject({
        state: 'available',
        failures: [
          {
            kind: 'acceptance-failed',
            summary: '人工验收不通过：名称读起来自然；意见：缺少“取消”的名称',
          },
        ],
      })
      expect(verifications).toBe(1)

      await j.startRepair()
      expect((await j.settle()).state).toBe('blocked')
      const repair = implementations(j)[1]!
      expect(json(repair, 'failure.json')).toMatchObject({
        failures: [{ kind: 'acceptance-failed' }],
        acceptanceComments: [{ statement: '名称读起来自然', comment: '缺少“取消”的名称' }],
        notRun: [],
      })
      // RFC-099: who judged stays with the platform.
      const given = [
        repair.instructions,
        JSON.stringify(repair.input),
        ...[...repair.failure.values()].map(String),
      ]
      expect(given.filter((part) => part!.includes(PERSON))).toEqual([])
      // The new candidate has not been judged by anybody.
      expect(await j.repair()).toMatchObject({ state: 'nothing-to-repair' })
      await judge('passed', '可以')
      await j.resume()
      await passed(j)
    },
    JOURNEY_MS,
  )

  test(
    'an implementation that is asked for once more, without a repair, gets what it always got',
    async () => {
      const inputFolder: string[] = []
      const j = await stopped({}, (call) => {
        inputFolder.push(
          ...readdirSync(join(call.workspacePath, call.input.materials.materialDirectory)).sort(),
        )
        return rightRule('第二轮')(call)
      })
      await j.request()
      await passed(j)
      const [first, again] = implementations(j)
      expect([again!.instructions, again!.failure.size]).toEqual([null, 0])
      expect(inputFolder).toEqual([
        'acceptance.json',
        'design.json',
        'implementation.md',
        'manifest.json',
      ])
      // Only what names the round and its request differs.
      const { materialDirectory, reviewDocumentPath, request, ...same } = again!.input.materials
      expect({
        ...first!.input.materials,
        materialDirectory,
        reviewDocumentPath,
        request: { ...first!.input.materials.request, requestId: request.requestId },
      }).toEqual({ ...same, materialDirectory, reviewDocumentPath, request })
      expect(Object.keys(request).sort()).toEqual([
        'basis',
        'basisDigest',
        'basisId',
        'requestId',
        'review',
        'reviewReceiptId',
      ])
    },
    JOURNEY_MS,
  )

  for (const leaves of ['a link', 'half of a file'] as const)
    (leaves === 'a link' ? links : test)(
      `a failure that an earlier version recorded can be repaired, also after a round that left ${leaves}`,
      async () => {
        let atStart: ReturnType<typeof seen> | null = null
        const j = await stopped(
          {},
          (call) => {
            if (leaves === 'a link') call.link('src/shortcut.js', 'booking.js')
            call.write('src/half.js', 'half written\n')
            return crash()
          },
          (call) => {
            atStart = seen(call)
            rmSync(join(call.workspacePath, 'src/half.js'), { force: true })
            return rightRule('第三轮')(call)
          },
        )
        await j.startRepair()
        expect((await j.settle()).state).toBe('blocked')
        const { id } = (await j.verifications())[0]!
        await rewriteRecord(
          j,
          id,
          ({ failures: _f, notRun: _n, startedBy: _s, baselineSha: _b, ...payload }) => payload,
        )
        for (const record of await j.store.records(j.designId))
          if (record.kind === 'scene')
            await rewriteRecord(j, record.id, ({ baselineSha: _b, ...payload }) => payload)
        expect(await j.repair()).toMatchObject({
          state: 'available',
          failures: [UNIT_FAILED],
          notRun: [{ profile: 'checks@1', step: 'names' }],
          unfinishedRound: false,
        })
        await j.startRepair()
        await passed(j)
        // Nothing says what that verification started on, so the changes stay, unless no round could start with them.
        expect(atStart as unknown).toEqual(
          leaves === 'a link'
            ? FAILED_CANDIDATE
            : { ...FAILED_CANDIDATE, files: [...FAILED_CANDIDATE.files, 'src/half.js'].sort() },
        )
        expect(json(implementations(j)[2]!, 'failure.json')).toMatchObject({
          superseded: false,
          workspaceChanged: true,
        })
      },
      JOURNEY_MS,
    )

  test(
    'step names and reports arrive as they are: any name, any byte',
    async () => {
      const bytes = Array.from({ length: 256 }, (_, index) => index)
      const j = await journey({
        files: {
          'src/booking.js': 'export const reserve = () => null\n',
          'src/legacy.js': '',
          'src/names.js': '',
          'checks/unit.js': [
            '// booking-test',
            "import { reserve } from '../src/booking.js'",
            `if (reserve() === 'free') await Bun.write('reports/shot.png', new Uint8Array(${JSON.stringify(bytes)}))`,
            "process.exit(reserve() === 'booked' ? 0 : 7)",
            '',
          ].join('\n'),
          'checks/names.js': '// names-test\n',
        },
        profile: { steps: [step('ui/zh: 预约', 'checks/unit.js')] },
        implement: turns(wrongRule(), rightRule('第二轮')),
      })
      await j.request()
      expect((await j.settle()).blockReason).toBe(
        '候选校验未通过：checks@1 步骤 ui/zh: 预约 退出码 7。',
      )
      await j.startRepair()
      await passed(j)
      const repair = implementations(j)[1]!
      expect([...repair.failure.keys()]).toEqual([
        'earlier/1.json',
        'execution-1.json',
        'failure.json',
        'reports/1',
      ])
      expect([...repair.failure.get('reports/1')!]).toEqual(bytes)
      expect(json(repair, 'failure.json')).toMatchObject({
        failures: [{ step: 'ui/zh: 预约', evidenceFiles: ['reports/1'] }],
        files: [
          { file: 'execution-1.json', profile: 'checks@1' },
          {
            file: 'reports/1',
            profile: 'checks@1',
            step: 'ui/zh: 预约',
            path: 'reports/shot.png',
          },
        ],
      })
    },
    JOURNEY_MS,
  )

  test(
    'an agent, a workflow and a program get the same material and the same directions',
    async () => {
      const j = await stopped({}, rightRule('第二轮'))
      await j.startRepair()
      await passed(j)
      const repair = implementations(j)[1]!
      expect(repair.input.materials.verificationFailure.failures).toHaveLength(1)
      for (const kind of ['agent', 'workflow', 'program'] as const)
        expect([kind, await launched(harness.db, kind, repair, j)]).toEqual([
          kind,
          { instructions: repair.instructions!, input: repair.input },
        ])
    },
    JOURNEY_MS,
  )

  test(
    'a task past its time limit offers no repair before anybody tried to go on, and takes no request',
    async () => {
      const j = await stopped({})
      const { employeeCases } = tablesOf(harness.db)
      const { id } = (await j.verifications())[0]!
      const { createdAt } = await j.caseRow()
      await harness.db
        .update(employeeCases)
        .set({ createdAt: createdAt - 31 * 24 * 60 * 60 * 1_000 })
        .where(eq(employeeCases.id, j.caseId))
      expect(await j.repair()).toMatchObject({ state: 'expired', failures: [UNIT_FAILED] })
      await expect(j.request({ repair: { verificationId: id } })).rejects.toMatchObject({
        code: 'graph-case-expired',
        category: 'conflict',
      })
    },
    JOURNEY_MS,
  )
})
