/**
 * What an own report IS, apart from what is being looked at (D315): whether its period moves along, by which rule, the
 * dates a fixed one keeps, its comparison, its account. Every choice here is stored at once; the calendar and the
 * comparison on the page are only a view.
 */
import { useEffect, useRef, useState } from 'react';

import { useT } from '../../i18n';
import { DateField } from '../../components/DateField';
import { Segmented } from '../../components/Segmented';
import { Select, type SelectOption } from '../../components/Select';
import { COMPARE_PRESETS, PERIOD_SPANS, PERIOD_WHICH, movingRuleFor, type ComparePreset, type DateRange, type PeriodSpan, type PeriodWhich } from '../../../../src/core/reports/statementPeriod.js';
import { COMPARE_LABEL } from './model';
import { ruleName, type SavedReport } from './saved';

export type Kept = NonNullable<SavedReport['statement']>;

export interface KeptPartProps {
  kept: Kept;
  /** The dates the report means today. */
  open: DateRange;
  fiscalYearStart: string;
  today: string;
  /** The Kontoblatt's accounts to choose from; null on the other statements, which have none. */
  accounts: SelectOption[] | null;
  /** Only what was chosen: the rest of the report stays as it is stored, also when somebody else just changed it. */
  onStore: (part: Partial<Kept>) => void;
}

export function KeptPart({ kept, open, fiscalYearStart, today, accounts, onStore }: KeptPartProps) {
  const t = useT();
  const { period } = kept;
  const [typed, setTyped] = useState<DateRange>(open);
  useEffect(() => setTyped({ from: open.from, to: open.to }), [open.from, open.to]);
  const inverted = typed.from > typed.to;
  // Switching over and back while the menu is open returns to the very rule or dates it started from.
  const was = useRef<{ moving?: Kept['period']; fixed?: Kept['period'] }>({});
  was.current[period.mode] = period;
  const setMode = (mode: string) => {
    if (mode === period.mode) return;
    const back = mode === 'moving' ? was.current.moving : was.current.fixed;
    const rule = movingRuleFor(open, fiscalYearStart, today) ?? { span: 'year' as const, which: 'current' as const };
    onStore({ period: back ?? (mode === 'moving' ? { mode: 'moving', ...rule } : { mode: 'fixed', from: open.from, to: open.to }) });
  };
  // A pair of dates the wrong way round stays on show with its reason; the last valid one stays stored.
  const setDates = (next: DateRange) => {
    setTyped(next);
    if (next.from <= next.to) onStore({ period: { mode: 'fixed', from: next.from, to: next.to } });
  };
  return (
    <div className="rp-kept" role="group" aria-label={t('reports.kept.label')}>
      <Segmented
        label={t('reports.save.period')}
        value={period.mode}
        onChange={setMode}
        options={[
          { value: 'moving', label: t('reports.save.moving') },
          { value: 'fixed', label: t('reports.save.fixed') },
        ]}
      />
      {period.mode === 'moving' ? (
        <Select
          ariaLabel={t('reports.kept.rule')}
          value={`${period.which}.${period.span}`}
          options={PERIOD_SPANS.flatMap((span) => PERIOD_WHICH.map((which) => ({ value: `${which}.${span}`, label: ruleName({ mode: 'moving', which, span }, t) })))}
          onChange={(value) => {
            const [which, span] = value.split('.') as [PeriodWhich, PeriodSpan];
            onStore({ period: { mode: 'moving', which, span } });
          }}
        />
      ) : (
        <div className="rp-dates">
          <DateField storesOnLeave value={typed.from} ariaLabel={t('reports.kept.from')} invalid={inverted} onChange={(iso) => iso !== null && setDates({ from: iso, to: typed.to })} />
          <DateField storesOnLeave value={typed.to} ariaLabel={t('reports.kept.to')} invalid={inverted} onChange={(iso) => iso !== null && setDates({ from: typed.from, to: iso })} />
        </div>
      )}
      {inverted && period.mode === 'fixed' && (
        <p className="rp-field-error" role="alert">
          {t('reports.error.invalidPeriod')}
        </p>
      )}
      {accounts === null ? (
        <Select ariaLabel={t('reports.kept.compare')} value={kept.compare} {...(kept.compare === 'none' ? {} : { displayLabel: `${t('reports.compare.label')}: ${t(COMPARE_LABEL[kept.compare])}` })} options={COMPARE_PRESETS.map((value) => ({ value, label: t(COMPARE_LABEL[value]) }))} onChange={(value) => onStore({ compare: value as ComparePreset })} />
      ) : (
        <Select ariaLabel={t('reports.kept.account')} value={kept.accountId ?? ''} options={accounts} onChange={(accountId) => onStore({ accountId })} />
      )}
    </div>
  );
}
