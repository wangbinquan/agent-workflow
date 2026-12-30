import type {
  GraphPersonFailureKind,
  GraphVerificationFailureKind,
  GraphVerificationRepair,
} from '@agent-workflow/shared'

export interface GraphRepairMessages {
  notice: {
    both_one: string
    both_other: string
    /** One and several have a sentence each: Chinese has no plural form that the count could choose. */
    toolOne: string
    toolAll: string
    peopleOne: string
    peopleAll: string
    /** Nothing to hand over and nothing to list: evidence is missing. */
    incomplete: string
  }
  start: string
  /** Stands where the button would be. */
  state: Record<
    Exclude<GraphVerificationRepair['state'], 'available' | 'nothing-to-repair'>,
    string
  >
  kind: Record<GraphVerificationFailureKind, string>
  /** What a person does about it. */
  todo: Record<GraphPersonFailureKind, string>
  window: {
    title: string
    description: string
    /** Behind the description while the approval holds. */
    approved: string
    forTool: string
    forPeople: string
    confirmAgain: string
    limits: string
    rounds_one: string
    rounds_other: string
    changedNothing: string
    unfinishedRound: string
    notRun: string
    stepSeparator: string
    omitted_one: string
    omitted_other: string
    submit: string
  }
  /** What a request hears while a tool has not finished its changes. It can have stopped halfway as well. */
  alreadyRequested: string
  outdated: string
  nothingToRepair: string
}

export const graphRepairZh: GraphRepairMessages = {
  notice: {
    both_one: '整次候选验证未通过：{{tool}} 项可以交给实现工具修复，{{people}} 项需要人处理。',
    both_other: '整次候选验证未通过：{{tool}} 项可以交给实现工具修复，{{people}} 项需要人处理。',
    toolOne: '整次候选验证未通过，有 1 项可以交给实现工具修复。',
    toolAll: '整次候选验证未通过，{{tool}} 项都可以交给实现工具修复。',
    peopleOne: '整次候选验证未通过，有 1 项需要人处理。',
    peopleAll: '整次候选验证未通过，{{people}} 项都需要人处理。',
    incomplete: '整次候选验证尚未通过，请查看限制和缺口。补证后需重新验证。',
  },
  start: '把失败交给实现工具修复',
  state: {
    requested: '已经有一个实现请求，做完后会自动重新验证。',
    busy: '任务正在进行，等这一步的结果。',
    superseded:
      '合并请求有了新的变化，这次失败可能已经过时。请到“概览”页签点“已处理，继续工作”，先处理它。',
    unverified: '上一轮已经做完，还没有验证结果。请到“概览”页签点“已处理，继续工作”。',
    unreadable: '失败的执行记录暂不可读，请先重新验证候选。',
    expired: '任务已超过时限，不能再继续。请新建任务，或直接在代码里修改。',
    conflict:
      '这次没通过的是合并冲突的修复。请在合并请求里解决冲突并推送，任务会重新读取；任务停着的话，还要到“概览”页签点“已处理，继续工作”。',
    unapproved:
      '这份实现依据的批准已经不能用：批准之后设计或代码基线变过，批准已撤回，或者后来的审核没有通过。请重新预览并提交审核，批准后再发起实现。',
  },
  kind: {
    'candidate-invalid': '候选没有形成',
    'step-failed': '步骤失败',
    'step-timeout': '步骤超时',
    'program-missing': '脚本不存在',
    'program-not-started': '脚本启动不了',
    'behavior-failed': '行为不符',
    'trace-invalid': '追溯无效',
    'requirement-untraced': '需求没有追溯',
    'test-reference-missing': '缺少测试引用',
    'acceptance-failed': '人工验收不通过',
    'acceptance-pending': '待人工验收',
    'expectation-unconfirmed': '验收的预期没有确认',
    'behavior-inconclusive': '行为核对没有结论',
    'check-names-no-test': '核对没有点名测试',
    'limitation-reported': '工具声明的限制',
    'environment-unknown': '没有执行环境',
    'environment-changed': '执行环境变了',
    'profile-unavailable': '校验方案不可用',
    'structure-invalid': '设计结构有问题',
    'evidence-unreadable': '记录读不出来',
    other: '其他',
  },
  todo: {
    'acceptance-pending': '在对应的要求下记录人工验收，再重新验证候选。',
    'expectation-unconfirmed': '先在设计里澄清并确认预期，再重新审核。',
    'behavior-inconclusive': '调整设计里的模型或上限，再重新审核。',
    'check-names-no-test': '在设计里给这项核对点名测试，再重新审核。',
    'limitation-reported': '打开“待应用提案与调用”里对应的提案，判定它是不是缺口，再重新验证候选。',
    'environment-unknown': '检查任务的执行环境，再重新验证候选。',
    'environment-changed': '重新验证候选。',
    'profile-unavailable': '在设计里换用可用的校验方案，再重新审核。',
    'structure-invalid': '在设计里改正，再重新审核。',
    'evidence-unreadable': '重新验证候选。',
    other: '按说明处理，再重新验证候选。',
  },
  window: {
    title: '修复失败的验证',
    description:
      '实现工具会在没通过的候选上继续，并拿到下面这些失败的日志与报告。完成后自动重新验证整个候选。',
    approved: '沿用已批准的依据，不需要重新审核。',
    forTool: '交给实现工具的',
    forPeople: '要由人处理的',
    confirmAgain: '代码与报告变化后，已作出的人工验收、对限制的裁决都要重新确认。',
    limits: '修复也计入任务的时长与 token 上限，用完任务就结束。',
    rounds_one: '已修复 {{count}} 轮，仍未通过。',
    rounds_other: '已修复 {{count}} 轮，仍未通过。',
    changedNothing: '上一轮没有改动任何文件。',
    unfinishedRound: '上一次修复没有做完，它留下的改动会丢掉。',
    notRun: '第一个失败之后的步骤没有运行：{{steps}}。',
    stepSeparator: '、',
    omitted_one: '有 {{count}} 个文件太大或太多，没有放进去；仍可在证据里查看。',
    omitted_other: '有 {{count}} 个文件太大或太多，没有放进去；仍可在证据里查看。',
    submit: '开始修复',
  },
  alreadyRequested:
    '有一轮实现或修复还没有做完，做完后会自动重新验证。停住了的话，请到“概览”页签点“已处理，继续工作”；那里没有这个按钮，就重新发起实现。',
  outdated: '这次失败之后又有了新的改动或验证结果，请先看最新的。',
  nothingToRepair: '这次验证没有可以交给工具修复的失败项。',
}

export const graphRepairEn: GraphRepairMessages = {
  notice: {
    both_one:
      'Candidate verification failed: {{tool}} item can go to the implementing tool, {{people}} to a person.',
    both_other:
      'Candidate verification failed: {{tool}} items can go to the implementing tool, {{people}} to a person.',
    toolOne: 'Candidate verification failed. 1 item can go to the implementing tool.',
    toolAll: 'Candidate verification failed. The implementing tool can take all {{tool}} items.',
    peopleOne: 'Candidate verification failed. 1 item needs a person.',
    peopleAll: 'Candidate verification failed. All {{people}} items need a person.',
    incomplete:
      'Candidate verification is blocked. Check the gaps and verify again after adding evidence.',
  },
  start: 'Hand the failures to the implementing tool',
  state: {
    requested:
      'An implementation request is already in progress. The candidate is verified again when it finishes.',
    busy: 'The task is working. Wait for the result of this step.',
    superseded:
      'The merge request has changed, so this failure may be out of date. Choose “Resolved, continue work” on the “Overview” tab first.',
    unverified:
      'The last round finished but has no verification result yet. Choose “Resolved, continue work” on the “Overview” tab.',
    unreadable: 'The failed run cannot be read right now. Verify the candidate again first.',
    expired:
      'This task is past its time limit and cannot continue. Create a new task, or change the code directly.',
    conflict:
      'What failed is the repair of a merge conflict. Resolve the conflict in the merge request and push; the task reads it again. If the task has stopped, also choose “Resolved, continue work” on the “Overview” tab.',
    unapproved:
      'The approval of this basis no longer holds: the design or the code it starts from has changed since, the approval was withdrawn, or a later review did not approve it. Preview the basis again and request a new review. Once it is approved, start the implementation.',
  },
  kind: {
    'candidate-invalid': 'No candidate',
    'step-failed': 'Step failed',
    'step-timeout': 'Step timed out',
    'program-missing': 'Script not found',
    'program-not-started': 'Script did not start',
    'behavior-failed': 'Behavior differs',
    'trace-invalid': 'Invalid trace',
    'requirement-untraced': 'Requirement without a trace',
    'test-reference-missing': 'Test reference missing',
    'acceptance-failed': 'Acceptance failed',
    'acceptance-pending': 'Acceptance pending',
    'expectation-unconfirmed': 'Expectation not confirmed',
    'behavior-inconclusive': 'Behavior check without a result',
    'check-names-no-test': 'Check names no test',
    'limitation-reported': 'Limitation reported by the tool',
    'environment-unknown': 'No execution environment',
    'environment-changed': 'Execution environment changed',
    'profile-unavailable': 'Verification profile unavailable',
    'structure-invalid': 'Problem in the design structure',
    'evidence-unreadable': 'Record cannot be read',
    other: 'Other',
  },
  todo: {
    'acceptance-pending':
      'Record the acceptance under its requirement, then verify the candidate again.',
    'expectation-unconfirmed':
      'Clarify and confirm the expectation in the design first, then have it reviewed again.',
    'behavior-inconclusive':
      'Adjust the model or its limits in the design, then have it reviewed again.',
    'check-names-no-test': 'Name a test for this check in the design, then have it reviewed again.',
    'limitation-reported':
      'Open its proposal under “Proposals and calls”, decide whether it is a gap, then verify the candidate again.',
    'environment-unknown':
      'Check the execution environment of the task, then verify the candidate again.',
    'environment-changed': 'Verify the candidate again.',
    'profile-unavailable':
      'Choose an available verification profile in the design, then have it reviewed again.',
    'structure-invalid': 'Correct it in the design, then have the design reviewed again.',
    'evidence-unreadable': 'Verify the candidate again.',
    other: 'Follow the description, then verify the candidate again.',
  },
  window: {
    title: 'Repair the failed verification',
    description:
      'The implementing tool continues on the candidate that failed and gets the logs and reports of the failures below. The whole candidate is then verified again.',
    approved: 'The approved basis stays valid; no new review is needed.',
    forTool: 'For the implementing tool',
    forPeople: 'For a person',
    confirmAgain:
      'After the code and the report change, manual acceptances and rulings on limitations have to be given again.',
    limits:
      "The repair counts towards the task's time and token limits; the task ends when they are used up.",
    rounds_one: '{{count}} repair round so far, still failing.',
    rounds_other: '{{count}} repair rounds so far, still failing.',
    changedNothing: 'The last round changed no file.',
    unfinishedRound: 'The last repair did not finish; the changes it left will be dropped.',
    notRun: 'Steps after the first failure did not run: {{steps}}.',
    stepSeparator: ', ',
    omitted_one:
      '{{count}} file was left out because it is too large or there are too many. It remains available in the evidence.',
    omitted_other:
      '{{count}} files were left out because they are too large or too many. They remain available in the evidence.',
    submit: 'Start repair',
  },
  alreadyRequested:
    'An implementation or a repair is not finished yet. The candidate is verified again when it finishes. If it has stopped, choose “Resolved, continue work” on the “Overview” tab; if that button is not there, request the implementation again.',
  outdated:
    'There are newer changes or a newer verification result. Look at the latest state first.',
  nothingToRepair: 'This verification has no failure the tool can repair.',
}
