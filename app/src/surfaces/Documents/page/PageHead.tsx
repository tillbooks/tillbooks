/** Head of a document (P1 to P4): where it stands, what is missing, its total, and the one act that moves it on. */
import { forwardRef, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router-dom';

import { ChevronRightGlyph, WarnTriangleGlyph } from '../../../components/icons';
import { OverflowMenu, type OverflowMenuItem } from '../../../components/OverflowMenu';
import { returnTo, useWayBack } from '../../../components/SurfaceHeader';
import { Tooltip } from '../../../components/Tooltip';
import { useT } from '../../../i18n';
import { statusKey, typeKey, type DocumentStatus, type DocumentType } from '../model';
import { amountText } from './figures';
import { isSecondClick, notePress } from './oneClick';
import { PageExplain } from '../../../components/PageExplain';
import { PageAgent } from '../../../app/agent/AgentButton';
import { useMedia } from './parts';

export interface Chip {
  key: string;
  text: string;
  /** What is wrong, in full, where the two words are too short. */
  tip?: ReactNode;
  /** Opens the place where it is fixed. */
  go: () => void;
  /** It opens a list below itself. */
  opens?: { open: boolean; ref: RefObject<HTMLButtonElement | null> };
  /** What it opens, where that stands under it in the page (a phone); the chip has a row of its own there. */
  below?: ReactNode;
}

export interface ChainStep {
  label: string;
  number: string | null;
  /** Null: the document on screen. */
  href: string | null;
}

export interface PageHeadProps {
  /** The list the back arrow leads to. */
  home?: string;
  type: DocumentType;
  number: string | null;
  status: DocumentStatus;
  /** Instead of the status word alone. */
  state?: ReactNode;
  /** Empty for a document that comes from nowhere. */
  chain: ChainStep[];
  chips: Chip[];
  currency: string;
  totalMinor: number | null;
  stale: boolean;
  icons: ReactNode;
  menu: OverflowMenuItem[];
  menuLabel: string;
  gear?: ReactNode;
  children: ReactNode;
}

export function PageHead(p: PageHeadProps) {
  const t = useT();
  const from = useWayBack();
  const back = from === null ? t(p.home === '/quotes' ? 'beleg.backToQuotes' : 'document.action.back') : t('surfaceHeader.back', { label: from.label });
  // On a phone the number and the state of an issued document fill the first row: its total stands with the acts.
  const phone = useMedia('(max-width: 760px)');
  const totalBelow = phone && p.number !== null;
  const agent = <PageAgent page={t(p.home === '/quotes' ? 'quotes.route.title' : 'document.title')} record={p.number ?? `${t(typeKey(p.type))} ${p.state ?? t(statusKey(p.status))}`} />;
  return (
    <header className="beleg-head">
      {!(p.type === 'invoice' && p.number !== null) && <PageExplain of="documentPage" quiet />}
      <Tooltip content={back} quiet>
        <Link to={from?.path ?? p.home ?? '/documents'} state={from === null ? undefined : returnTo(from)} className="beleg-ib" aria-label={back}>
          <ChevronRightGlyph size={16} className="is-back" />
        </Link>
      </Tooltip>
      <h1 tabIndex={-1} data-field="title">
        {t(typeKey(p.type))}
        {p.number !== null && <span className="beleg-state t-num"> {p.number}</span>}
      </h1>
      <span className="beleg-state">{p.state ?? t(statusKey(p.status))}</span>
      {p.chain.length > 0 && (
        <ol className="beleg-steps" aria-label={t('beleg.chain')}>
          {p.chain.map((s, i) => (
            <li key={s.href ?? 'self'} aria-current={s.href === null ? 'step' : undefined}>
              {i > 0 && <ChevronRightGlyph size={14} />}
              {s.href === null ? s.label : (
                <Link to={s.href}>
                  {s.label} <span className="t-num">{s.number ?? ''}</span>
                </Link>
              )}
            </li>
          ))}
        </ol>
      )}
      {p.chips.map((c) => {
        const chip = (
          <button key={c.key} type="button" className="beleg-chip" data-chip={c.key} ref={c.opens?.ref} aria-haspopup={c.opens === undefined ? undefined : 'dialog'} aria-expanded={c.opens?.open} onClick={c.go}>
            <WarnTriangleGlyph size={16} />
            {c.text}
          </button>
        );
        if (c.below !== undefined)
          return (
            <span key={c.key} className="beleg-chip-own">
              {chip}
              {c.below}
            </span>
          );
        return c.tip === undefined ? chip : <Tooltip key={c.key} content={c.tip}>{chip}</Tooltip>;
      })}
      <span className="beleg-space" />
      {totalBelow && agent}
      {totalBelow && <span className="beleg-break" />}
      {p.totalMinor !== null && (
        <span className={`beleg-total${p.stale ? ' is-stale' : ''}`} data-testid="beleg-total">
          <span className="beleg-cur">{p.currency}</span> <b className="t-num t-money">{amountText(p.totalMinor)}</b>
        </span>
      )}
      {/* Round 2412-3: the agent is the last one of the head, top right; on a phone the last of its first row. */}
      {phone && !totalBelow && agent}
      {!totalBelow && <span className="beleg-break" />}
      {p.icons}
      {p.gear}
      {p.menu.length > 0 && <OverflowMenu label={p.menuLabel} items={p.menu} />}
      <span className="beleg-space is-phone" />
      {p.children}
      {!phone && agent}
    </header>
  );
}

/** The main act. Not possible yet: it stays in its place, says why, and a press goes to what is missing (P4). */
export const MainAct = forwardRef<HTMLButtonElement, { label: string; posts: boolean; why: string | null; busy: boolean; open?: boolean; onPress: () => void }>(function MainAct({ label, posts, why, busy, open, onPress }, ref) {
  const button = (
    <button
      ref={ref}
      type="button"
      className={posts ? 'btn btn--accent beleg-main' : 'btn btn--primary beleg-main'}
      data-money-commit={posts ? 'issue_invoice issue_credit_note' : undefined}
      aria-disabled={why !== null}
      aria-haspopup={why === null ? 'dialog' : undefined}
      aria-expanded={why === null ? open : undefined}
      disabled={busy}
      onPointerDown={notePress}
      onClick={(e) => {
        if (!isSecondClick(e)) onPress();
      }}
    >
      {label}
    </button>
  );
  // Always in the same frame: a press that leaves a field finds out why not in the middle of itself, and a button that
  // is made anew between the press and its release never hears of it.
  return <Tooltip content={why ?? ''} suppressed={why === null} placement="bottom">{button}</Tooltip>;
});
