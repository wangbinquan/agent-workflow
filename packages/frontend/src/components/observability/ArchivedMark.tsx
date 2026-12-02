// RFC-633 §7.3 — the mark of an archived task or case beside its name, wherever a unit is named
// (the unit list, the top units of a breakdown, alerts, the call table). Only an archived unit's
// statistics are kept, so its name is not a way into its whole course; the chip's title says why.

import type { ReactElement } from 'react'
import { useTranslation } from 'react-i18next'
import { StatusChip } from '@/components/StatusChip'

export function ArchivedMark(): ReactElement {
  const { t } = useTranslation()
  return (
    <>
      {' '}
      <StatusChip
        kind="neutral"
        size="sm"
        title={t('observation.records.units.archivedHint')}
        data-testid="observation-unit-archived"
      >
        {t('observation.records.units.archived')}
      </StatusChip>
    </>
  )
}
