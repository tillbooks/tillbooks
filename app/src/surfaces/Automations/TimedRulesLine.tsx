/**
 * The one line that says why the rules on a schedule stand still (M01 US-M01.7): a setting of this book keeps the clock
 * out, or the clock asked and was refused. Nothing while they run, and nothing while no such rule is on.
 */
import { Link } from 'react-router-dom';
import { Status } from '../../components/Status';
import { refusalText } from '../../components/states';
import { useT } from '../../i18n';
import { formatInstant } from '../Attention/itemText';

export interface TimedRulesDto {
  state: 'on' | 'off' | 'refused';
  rules: number;
  setting?: string;
  error?: string;
  since?: string;
}

export function TimedRulesLine({ timed }: { timed: TimedRulesDto | undefined }) {
  const t = useT();
  if (timed === undefined || timed.state === 'on' || timed.rules === 0) return null;
  if (timed.state === 'off') {
    return (
      <p className="automations__feedback">
        <Status kind="inactive" label={t('automation.timed.off')} />{' '}
        <Link to={`/settings?focus=${timed.setting ?? ''}`}>{t('automation.timed.setting')}</Link>
      </p>
    );
  }
  const reason = refusalText(t, timed.error ?? '', { own: 'automation.error', known: ['permission_denied', 'unexpected_error'], fallbackText: timed.error ?? '' });
  return (
    <p className="automations__feedback" role="status">
      <Status kind="danger" label={t('automation.timed.refused', { since: formatInstant(timed.since ?? '') })} /> <span>{reason}</span>
    </p>
  );
}
