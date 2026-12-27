/**
 * The one sign that a report does not agree with the journal (R-S9): a chip beside the title, which says how many
 * accounts differ and opens the figures. Both sides and the difference come from the engine; when no single account
 * can be named, the failed check says in words what does not hold. A report that agrees shows no sign: its (i) says so.
 *
 * The export stays possible: the file prints the same verdict as its last line.
 */
import { Link } from 'react-router-dom';

import { useT } from '../../i18n';
import { accountEntriesHref, periodEntriesHref } from '../../lib/addresses';
import { AlertGlyph } from './glyphs';
import { CardButton, figure } from './parts';
import { failedChecks, mismatchKey, type MismatchedAccount } from './model';

/** More than this many accounts are counted, not listed. */
const NAMED = 5;

export function Mismatch({ reconciliation, accounts, currency, range, onLedger }: { reconciliation: Record<string, boolean>; accounts: readonly MismatchedAccount[]; currency: string; range: { from: string; to: string }; onLedger: ((accountId: string) => void) | null }) {
  const t = useT();
  const n = accounts.length;
  // One account differs: its bookings. Several, or none named: the bookings of the period.
  const only = n === 1 ? accounts[0] : undefined;
  const words = n === 0 ? t('reports.mismatch.chip') : t(n === 1 ? 'reports.mismatch.chipOne' : 'reports.mismatch.chipMany', { n });
  return (
    <CardButton name={words} label={words} glyph={<AlertGlyph size={16} />} arrow={false} buttonClassName="rp-chip" className="rp-mismatch-pop">
      {(close) => (
        <div className="rp-form">
          {accounts.slice(0, NAMED).map((m) => (
            <div key={m.account.id} className="rp-mismatch-account">
              <b>{`${m.account.number} ${m.account.name}`}</b>
              <dl>
                <dt>{t('reports.mismatch.report')}</dt>
                <dd className="t-money">{figure(m.reportMinor, currency)}</dd>
                <dt>{t('reports.mismatch.journal')}</dt>
                <dd className="t-money">{figure(m.journalMinor, currency)}</dd>
                <dt>{t('reports.difference')}</dt>
                <dd className="t-money">{figure(m.differenceMinor, currency)}</dd>
              </dl>
              {onLedger !== null && (
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => {
                    close();
                    onLedger(m.account.id);
                  }}
                >
                  {t('reports.mismatch.ledger')}
                </button>
              )}
            </div>
          ))}
          {failedChecks(reconciliation).map((check) => (
            <p key={check}>{t(mismatchKey(check))}</p>
          ))}
          <Link className="rp-link" to={only === undefined ? periodEntriesHref(range) : accountEntriesHref(only.account.number, range)}>
            {t('reports.mismatch.action')}
          </Link>
        </div>
      )}
    </CardButton>
  );
}
