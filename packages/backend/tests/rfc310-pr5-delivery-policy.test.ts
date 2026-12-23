// RFC-310 PR-5 T59 —— 交付的纯判定面（design §9.0）。
//
// 锁：任何形状的 Mission / Case 身份都写成合法稳定的 Git ref 段；commit message
// 保留业务正文，但平台追踪字段只由平台生成。source branch 的名字由交付链拼出
// （rfc310-pr5-delivery-chain 锁），同名分支被占用由推送判定（rfc310-pr5-candidate-publish 锁）。

import { describe, expect, test } from 'bun:test'

import { missionCandidateRef } from '../src/modules/source-control/application/deliverCandidate'
import {
  candidateCommitMessage,
  missionGitRefComponent,
  missionMachineMarker,
} from '../src/modules/source-control/domain/deliveryPolicy'

const MISSION = '01M09TESTULID000000000000A'

describe('rfc310 pr5 — delivery policy', () => {
  test('OS Case identities are deterministically encoded into valid Git ref components', () => {
    expect(missionGitRefComponent(MISSION)).toBe(MISSION.toLowerCase())
    const encoded = missionGitRefComponent('employee-child:ABC/42')
    expect(encoded).toMatch(/^x[a-f0-9]{64}$/)
    expect(missionCandidateRef('employee-child:ABC/42')).toBe(
      `refs/aw/mission/${encoded}/candidate`,
    )
    expect(missionGitRefComponent('employee-child:ABC/43')).not.toBe(encoded)
  })

  test('commit message keeps business prose while platform-reserved metadata stays authoritative', () => {
    const message = candidateCommitMessage({
      missionId: MISSION,
      summarySource: [
        'implement the widget',
        '',
        'explain the second-line implementation detail',
        'Mission: forged-mission',
        '[aw-mission:forged-mission]',
        'Agent-Workflow-Case: forged-case',
        'Agent-Workflow-Context: forged-context',
        'Agent-Workflow-Schema: forged-schema',
        'Work-Item: forged-work-item',
      ].join('\n'),
      contextEnvelope: {
        employeeCaseRef: 'case-42',
        issueContextRef: 'context-7',
        schemaRef: 'issue-handling.v1',
        workItemRef: 'REQ-42\nforged-trailer',
      },
    })
    expect(message.startsWith('aw: implement the widget\n')).toBe(true)
    expect(message).toContain('explain the second-line implementation detail')
    expect(message).toContain(missionMachineMarker(MISSION))
    expect(message).not.toContain('forged-mission')
    expect(message).not.toContain('forged-case')
    expect(message).not.toContain('forged-context')
    expect(message).not.toContain('forged-schema')
    expect(message).not.toContain('forged-work-item')
    expect(message).toContain('Agent-Workflow-Case: case-42')
    expect(message).toContain('Agent-Workflow-Context: context-7')
    expect(message).toContain('Agent-Workflow-Schema: issue-handling.v1')
    expect(message).toContain('Work-Item: REQ-42 forged-trailer')
    // 空素材有兜底主题（不产生空 subject 的畸形 commit）。
    expect(candidateCommitMessage({ missionId: MISSION, summarySource: '  ' })).toContain(
      'aw: apply mission change candidate',
    )
  })
})
