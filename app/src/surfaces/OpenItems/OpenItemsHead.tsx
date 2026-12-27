/**
 * The head of Offene Posten, the same over every view (`open-items-2`): the title, what is open, the drafted Mahnlauf, the
 * search behind its magnifier, the way to record a payment that belongs to no row yet, and the gear.
 */
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { dunningRunHref } from '../../lib/addresses';
import { useT } from '../../i18n';
import { CAP, useCan } from '../../lib/capabilities';
import { IconButton } from '../../components/IconButton';
import { VOCABULARY } from '../../components/icons';
import { Tooltip } from '../../components/Tooltip';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { OffButton } from './OffButton';
import { CashGlyph, MailGlyph } from '../../components/icons/marks';
import { baseText, useShortHead } from './shared';

const OpenGlyph = VOCABULARY.open.glyph;

export interface OpenItemsHeadProps {
  /** Null while it is read: the head never shows an invented zero. */
  total: { minor: number; currency: string; /** The whole, while something narrows it. */ of: number | null; hint: string } | null;
  /** The drafted Mahnlauf and how many customers it names; left out where the list shows it itself. */
  run?: { runId: string; customers: number } | null;
  /** More chips beside the total (a filter in force). */
  chips?: ReactNode;
  search: string;
  onSearch: (text: string) => void;
  gear: ReactNode;
  phone: boolean;
}

export function OpenItemsHead({ total, run = null, chips, search, onSearch, gear, phone }: OpenItemsHeadProps) {
  // The words of the Mahnlauf yield before the title or a button would (its name stays on the link).
  const short = useShortHead();
  const t = useT();
  const holdsPay = useCan(CAP.pay);
  const holdsPost = useCan(CAP.post);
  const [searching, setSearching] = useState(false);
  const close = () => {
    onSearch('');
    setSearching(false);
  };
  const mayPay = holdsPay && holdsPost;
  const openChip = total !== null && (
    <Tooltip content={total.hint}>
      <span className="oi-open-chip t-num" tabIndex={0}>
        <span className="oi-dim">{total.currency}</span> <b>{baseText(total.minor)}</b>
        {total.of !== null && <span className="oi-dim">{t('openItems.head.whole', { amount: baseText(total.of) })}</span>}
      </span>
    </Tooltip>
  );
  return (
    <SurfaceHeader
      title={t('openItems.title')}
      titleId="oi-title"
      help={<SurfaceHelp surface="OpenItems" />}
      titleAside={
        <span className="oi-head-chips">
          {openChip}
          {chips}
          {run !== null && !short && (
            <Link className="btn btn--secondary btn--sm" to={dunningRunHref(run.runId)}>
              <MailGlyph size={16} className="oi-wait" />
              <span>{t('openItems.head.runReady')} <b className="t-num">{run.customers}</b> · {t('openItems.work.review')}</span>
              <OpenGlyph size={16} />
            </Link>
          )}
        </span>
      }
      actions={
        <>
          {searching && (
            <input
              className="field oi-search"
              type="search"
              autoFocus
              aria-label={t('openItems.search')}
              placeholder={t('openItems.head.searchIn')}
              value={search}
              onChange={(event) => onSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') close();
              }}
            />
          )}
          {run !== null && short && (
            <Link className="btn btn--ghost btn--sm oi-run-phone t-num" to={dunningRunHref(run.runId)} aria-label={`${t('openItems.head.runReady')} ${run.customers}, ${t('openItems.work.review')}`}>
              <MailGlyph size={16} className="oi-wait" />
              {run.customers}
            </Link>
          )}
          <IconButton icon={searching ? 'close' : 'search'} small context={searching ? t('openItems.head.searchClose') : ''} aria-expanded={searching} onClick={() => (searching ? close() : setSearching(true))} />
          {phone && mayPay ? (
            <Tooltip content={t('openItems.recordPayment')}>
              <Link className="btn btn--ghost btn--icon btn--sm" to="/payments/new" aria-label={t('openItems.recordPayment')}><CashGlyph size={16} /></Link>
            </Tooltip>
          ) : mayPay ? (
            <Link className="btn btn--secondary btn--sm" to="/payments/new">{t('openItems.recordPayment')}</Link>
          ) : (
            <OffButton label={t('openItems.recordPayment')} reason={t('openItems.pay.noRight')} lock bare={phone} />
          )}
          {gear}
        </>
      }
    />
  );
}
