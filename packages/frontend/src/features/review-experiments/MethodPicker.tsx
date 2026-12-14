import type { ReviewMethod } from '@agent-workflow/shared'
import { Field } from '@/components/Form'
import { Select } from '@/components/Select'
import { ErrorBanner } from '@/components/ErrorBanner'
import { NoticeBanner } from '@/components/NoticeBanner'
import { LoadingState } from '@/components/LoadingState'
import { EmptyState } from '@/components/EmptyState'
import { usePermission } from '@/hooks/useActor'
import { ReviewTemplate } from './EvaluationCandidate'
import { shortDigest, term, useReviewMethods } from './ReviewMaterial'

export function MethodPicker({
  value,
  zh,
  label,
  onChange,
}: {
  value: string
  zh: boolean
  label: string
  onChange: (method: ReviewMethod) => void
}) {
  const methods = useReviewMethods()
  const canCreate = usePermission('workflows:create')
  const choices = methods.data?.items ?? []
  const selected = choices.find((m) => m.digest === value)
  if (methods.isLoading) return <LoadingState size="compact" />
  if (methods.error && !methods.data)
    return <ErrorBanner error={methods.error} onRetry={() => void methods.refetch()} />
  return (
    <div className="review-experiment__stack">
      {methods.error && (
        <ErrorBanner error={methods.error} onRetry={() => void methods.refetch()} />
      )}
      <Field
        label={label}
        group
        action={<ReviewTemplate zh={zh} forField={label} onSelect={onChange} />}
      >
        {choices.length ? (
          <Select
            ariaLabel={label}
            value={value}
            placeholder={zh ? '选择修订' : 'Select revision'}
            options={choices.map((m) => ({
              value: m.digest,
              label: m.name + ' · v' + m.revision,
              description: m.limitations.length
                ? m.limitations.map((k) => term(zh, k)).join(' · ')
                : m.agents.map((a) => a.model).join(', '),
            }))}
            onChange={(v) => {
              const selected = choices.find((m) => m.digest === v)
              if (selected) onChange(selected)
            }}
          />
        ) : (
          <EmptyState size="compact" title={zh ? '还没有检视工作流' : 'No review workflow yet'} />
        )}
      </Field>
      {!choices.some((m) => !m.limitations.length) && !canCreate && (
        <NoticeBanner tone="info">
          {zh
            ? '请联系有工作流创建权限的成员准备可用的检视模板。'
            : 'Ask a workflow creator to set up a review template.'}
        </NoticeBanner>
      )}
      {value && !selected && (
        <NoticeBanner tone="warning">
          {zh ? '原修订已变化，请重新选择。' : 'This revision changed. Select it again.'}
        </NoticeBanner>
      )}
      {selected?.agents.map((a, i) => (
        <div key={i} className="review-experiment__meta">
          {a.name} · {a.runtime} · {a.model} · {shortDigest(a.promptDigest)}
        </div>
      ))}
      {!!selected?.limitations.length && (
        <NoticeBanner tone="warning">
          {selected.limitations.map((k) => term(zh, k)).join(' · ')}
        </NoticeBanner>
      )}
      <details>
        <summary>{zh ? '什么工作流可以检视？' : 'Which workflows can run?'}</summary>
        {zh
          ? '检视模板接收 reviewSample 文本，通过无工具的 Agent 返回 reviewResult。固定 OpenCode 模型修订，不注入当前记忆。'
          : 'A review template takes reviewSample text and returns reviewResult through tool-free agents. Pin an OpenCode model. Current memories stay out of the run.'}
      </details>
    </div>
  )
}
