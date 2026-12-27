/**
 * What can be done with an offer after its draft (C02), in the head of its page: one main act per state, the rare ones in
 * «Mehr». Accepting asks for the options the customer took, declining for a reason only where the company wants one, and an
 * accepted offer is turned into an order or an invoice, whole or, asked for in «Mehr», the positions ticked. Nothing here books anything.
 */
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { ErrorBanner } from '../../../components/states';
import { FloatingCard } from '../../../components/FloatingCard';
import { ExchangeGlyph, VOCABULARY } from '../../../components/icons';
import { OverflowMenu, type OverflowMenuItem } from '../../../components/OverflowMenu';
import { Tooltip } from '../../../components/Tooltip';
import { useT } from '../../../i18n';
import { isErr, type Err } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import { settingValueOf } from '../../../lib/useSetting';
import { optionalReason, useAskReason } from '../../../lib/useAskReason';
import { ConfirmDialog } from '../../Accounts/ConfirmDialog';
import { typeKey, type DocumentDto } from '../model';
import type { PageLine } from './draftTypes';
import { amountText } from './figures';
import { documentHref, quoteHref, salesOrderHref } from '../../../lib/addresses';
import { offerRefusal, type Offer } from './offer';
import { isSecondClick, notePress } from './oneClick';
import type { Picks } from './pageContext';

const CopyGlyph = VOCABULARY.copy.glyph;
const EditGlyph = VOCABULARY.edit.glyph;
const RejectGlyph = VOCABULARY.reject.glyph;
const DayGlyph = VOCABULARY.calendar.glyph;
const RemoveGlyph = VOCABULARY.remove.glyph;
const SomeGlyph = VOCABULARY.split.glyph;

export interface OfferActsProps {
  workspaceId: string;
  /** Null as long as the page has not read it, and on a page of another document. */
  doc: DocumentDto | null;
  offer: Offer | null;
  lines: readonly PageLine[];
  mayIssue: boolean;
  maySend: boolean;
  /** Less room in the head: only the main act stands there, the second one goes to «Mehr». */
  tight: boolean;
  /** The document changed in the engine: read it again, and put the cursor where the new state is said. */
  onDone: () => Promise<void>;
}

const CONVERTS_TO = 'sales_orders.quote_converts_to';

/** What went wrong with an act: an answer that got lost says nothing about what was done. */
const said = (t: ReturnType<typeof useT>, error: Err): string => (error.error === 'transport_error' ? t('beleg.offer.lost') : offerRefusal(t, error));

/** Refused because the offer is no longer in the state the page shows: it was moved elsewhere. */
const MOVED = new Set(['illegal_transition', 'already_converted', 'quote_expired']);

const positionOf = (line: PageLine): number => line.position ?? 0;

/** The positions an accepted offer can be turned into: every fixed one and the options the customer took. */
export function convertible(offer: Offer, lines: readonly PageLine[]): number[] {
  return offer.accepted === null ? [] : lines.filter((l) => l.optional !== true || offer.accepted?.picked.has(positionOf(l))).map(positionOf);
}

export function useOfferActs({ workspaceId, doc, offer, lines, mayIssue, maySend, tight, onDone }: OfferActsProps): { head: ReactNode; below: ReactNode; picks: Picks | null } {
  const t = useT();
  const client = useClient();
  const navigate = useNavigate();
  const askReason = useAskReason();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Err | null>(null);
  const [card, setCard] = useState<'accept' | 'decline' | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [taken, setTaken] = useState<ReadonlySet<number>>(new Set());
  const [reason, setReason] = useState('');
  /** The positions ticked for what the offer is turned into; null: all of it. */
  const [some, setSome] = useState<ReadonlySet<number> | null>(null);
  const main = useRef<HTMLButtonElement | null>(null);
  const more = useRef<HTMLSpanElement | null>(null);
  const acts = useRef<HTMLSpanElement | null>(null);
  /** The same press sent again after a lost answer is the same act for the engine, never a second one. */
  const sent = useRef<{ what: string; key: string } | null>(null);

  // Asked for, the choice begins at the first box; the menu gives its focus back a moment before.
  const choice = some !== null;
  useEffect(() => {
    if (!choice) return;
    const frame = requestAnimationFrame(() => acts.current?.closest('.documents-detail')?.querySelector<HTMLInputElement>('.beleg-tick input')?.focus());
    return () => cancelAnimationFrame(frame);
  }, [choice]);

  /** Until the new state is on the page no act can be pressed: the caller ends the press. */
  const run = async (verb: string, input: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
    const what = JSON.stringify([verb, input]);
    if (sent.current?.what !== what) sent.current = { what, key: crypto.randomUUID() };
    const { body } = await client.call(verb, { workspaceId, ...input, idempotencyKey: sent.current.key });
    if (isErr(body)) {
      // A refusal is an answer: the next press is a new one.
      if (body.error !== 'transport_error') sent.current = null;
      setError(body);
      if (MOVED.has(body.error)) {
        setCard(null);
        await onDone();
      }
      return null;
    }
    sent.current = null;
    return body as Record<string, unknown>;
  };
  const press = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    await work();
    setBusy(false);
  };
  const change = (verb: string, input: Record<string, unknown>) =>
    press(async () => {
      if ((await run(verb, input)) === null) return;
      setCard(null);
      await onDone();
    });
  const follow = async (verb: string, input: Record<string, unknown>, to: (answer: Record<string, unknown>) => string, state?: Record<string, unknown>) => {
    const answer = await run(verb, input);
    if (answer !== null) navigate(to(answer), state === undefined ? undefined : { state });
  };
  const lead = (...of: Parameters<typeof follow>) => press(() => follow(...of));
  const close = () => {
    setCard(null);
    setError(null);
  };

  if (doc === null || offer === null) return { head: null, below: null, picks: null };
  const id = doc.id;
  const options = lines.filter((l) => l.optional === true);
  const all = convertible(offer, lines);
  const ticked = some === null ? all : all.filter((p) => some.has(p));
  const part = ticked.length === all.length ? {} : { positions: ticked };
  const counted = (label: string) => (some === null || ticked.length === 0 ? label : `${label} (${ticked.length})`);
  const documentAt = (home: string) => (answer: Record<string, unknown>) => documentHref((answer.document as DocumentDto).id, home);

  const accept = () => (options.length > 0 ? setCard(card === 'accept' ? null : 'accept') : void change('quotes_accept', { quoteId: id, actor: 'Studio' }));
  const revise = () => void lead('quotes_revise', { quoteId: id }, documentAt('/quotes'), { revised: true });
  const copy = () => void lead('duplicate_document', { documentId: id }, documentAt('/quotes'), { copied: true });
  const toInvoice = () => void lead('quotes_convert', { quoteId: id, to: 'invoice', ...part }, documentAt('/documents'), { fromNumber: doc.number });
  // D235: `sales_orders.quote_converts_to` names which order it becomes: the one that ships and bills, or the document.
  // Asked at the press: as long as the company's choice is not known, neither is made.
  const toOrder = () =>
    void press(async () => {
      const { body } = await client.call('settings_get', { workspaceId, key: CONVERTS_TO });
      if (isErr(body)) setError(body);
      else if (settingValueOf(body, CONVERTS_TO) === 'document_order') await follow('quotes_convert', { quoteId: id, to: 'order', ...part }, documentAt('/documents'), { fromNumber: doc.number });
      else await follow('sales_order_from_quote', { quoteId: id, ...part }, (a) => salesOrderHref((a.salesOrder as { id: string }).id));
    });

  const none = offer.state === 'accepted' && ticked.length === 0 ? t('beleg.offer.pickNone') : null;
  const item = (key: string, label: string, onSelect: () => void, rest: Partial<OverflowMenuItem> = {}): OverflowMenuItem => ({ key, label, onSelect, ...rest });
  const order = item('order', counted(t('quotes.action.convert_order')), toOrder, { disabled: none !== null, glyph: <ExchangeGlyph size={16} /> });
  const again = item('copy', t('beleg.menu.copy'), copy, { glyph: <CopyGlyph size={16} /> });
  const newVersion = item('revise', t('quotes.action.revise'), revise, { glyph: <EditGlyph size={16} /> });

  // One position goes whole or not at all: there is nothing to choose.
  const choosing = item('some', t(some === null ? 'beleg.offer.some' : 'beleg.offer.whole'), () => setSome(some === null ? new Set() : null), { glyph: <SomeGlyph size={16} /> });
  const { state } = offer;
  const firsts: Partial<Record<string, { label: string; go: () => void; may: boolean; asks?: boolean }>> = {
    issued: { label: t('quotes.action.send'), go: () => void change('transition_document', { documentId: id, to: 'sent' }), may: maySend },
    sent: { label: t('quotes.action.mark_accepted'), go: accept, may: mayIssue, asks: options.length > 0 },
    accepted: { label: counted(t('quotes.action.convert_invoice')), go: toInvoice, may: mayIssue },
    declined: { label: newVersion.label, go: revise, may: mayIssue },
    expired: { label: newVersion.label, go: revise, may: mayIssue },
  };
  const held = firsts[state];
  const first = held !== undefined && held.may ? held : null;
  const open = doc.status === 'sent';
  const link =
    offer.replacedBy !== null
      ? { to: quoteHref(offer.replacedBy.id), label: t('beleg.offer.opens', { what: t('beleg.offer.version', { n: offer.replacedBy.version }) }) }
      : offer.target !== null
        ? { to: offer.target.kind === 'sales_order' ? salesOrderHref(offer.target.id) : documentHref(offer.target.id), label: t('beleg.offer.opens', { what: [t(typeKey(offer.target.kind === 'sales_order' ? 'order' : offer.target.kind)), offer.target.number].filter(Boolean).join(' ') }) }
        : null;
  const rare: OverflowMenuItem[] = !mayIssue
    ? []
    : [
        ...(state === 'accepted' && tight ? [order] : []),
        ...(state === 'accepted' && all.length > 1 ? [choosing] : []),
        ...(state === 'sent' ? [newVersion] : []),
        again,
        ...(open ? [item('decline', t('document.action.decline'), () => (askReason ? setCard('decline') : void change('quotes_decline', { quoteId: id })), { glyph: <RejectGlyph size={16} /> }), item('expire', t('document.action.expire'), () => void change('transition_document', { documentId: id, to: 'expired' }), { glyph: <DayGlyph size={16} /> })] : []),
        ...(open || doc.status === 'issued' ? [item('cancel', t('document.action.cancel'), () => setConfirming(true), { danger: true, glyph: <RemoveGlyph size={16} /> })] : []),
      ];
  // A state with one rare act only shows it as its button, never a lone «Mehr».
  const lone = first === null && link === null && rare.length === 1 ? rare[0] : undefined;

  const head = (
    <span
      ref={acts}
      className="beleg-offer-acts"
      onPointerDownCapture={notePress}
      onClickCapture={(e) => {
        // The second click of a double click would press the act that has taken the place of the first.
        if (isSecondClick(e) && e.currentTarget.contains(e.target as Node)) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
    >
      {state === 'accepted' && mayIssue && !tight && (
        <button type="button" className="btn btn--secondary" disabled={busy} aria-disabled={none !== null} onClick={() => none === null && toOrder()}>
          {order.label}
        </button>
      )}
      {rare.length > 0 && lone === undefined && (
        <span ref={more} className="beleg-more-anchor">
          <OverflowMenu label={t('beleg.menu.label')} items={rare} disabled={busy} />
        </span>
      )}
      {link !== null && (
        <Link className="btn btn--secondary" to={link.to}>
          {link.label}
        </Link>
      )}
      {lone !== undefined && (
        <button type="button" className="btn btn--secondary" disabled={busy} onClick={lone.onSelect}>
          {lone.label}
        </button>
      )}
      {first !== null && (
        <Tooltip content={none ?? ''} suppressed={none === null} placement="bottom">
          <button ref={main} type="button" className="btn btn--primary beleg-main" disabled={busy && card === null} aria-disabled={none !== null} aria-haspopup={first.asks === true ? 'dialog' : undefined} aria-expanded={first.asks === true ? card === 'accept' : undefined} onClick={() => none === null && first.go()}>
            {first.label}
          </button>
        </Tooltip>
      )}
      <ActCard open={card === 'accept'} anchor={main} label={t('quotes.accept.pick')} error={error} onClose={close}>
        <fieldset className="beleg-options" disabled={busy}>
          <legend>
            {t('quotes.accept.pick')} <span className="beleg-dim">{t('beleg.offer.unit', { currency: doc.currency })}</span>
          </legend>
          {options.map((l, i) => (
            <label key={l.id} className="beleg-option-row">
              <input
                type="checkbox"
                autoFocus={i === 0}
                checked={taken.has(positionOf(l))}
                onChange={(e) => setTaken((was) => toggled(was, positionOf(l), e.target.checked))}
              />
              <span>{l.description}</span>
              <span className="t-num t-money">{amountText(l.lineTotalMinor)}</span>
            </label>
          ))}
        </fieldset>
        <div className="beleg-row">
          <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void change('quotes_accept', { quoteId: id, actor: 'Studio', pickedOptions: [...taken].sort((a, b) => a - b) })}>
            {t('quotes.action.mark_accepted')}
          </button>
        </div>
      </ActCard>
      <ActCard open={card === 'decline'} anchor={more} label={t('document.action.decline')} error={error} onClose={close}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const why = optionalReason(reason);
            void change('quotes_decline', { quoteId: id, ...(why === undefined ? {} : { declineReason: why }) });
          }}
        >
          {/* D204: no reason needed; asked for only where the company wants one, else the press alone declines. */}
          <label className="documents-field">
            <span>{t('quotes.decline.reason')}</span>
            <input type="text" className="field" autoFocus value={reason} disabled={busy} onChange={(e) => setReason(e.target.value)} />
          </label>
          <div className="beleg-row">
            <button type="submit" className="btn btn--primary" disabled={busy}>
              {t('document.action.decline')}
            </button>
          </div>
        </form>
      </ActCard>
    </span>
  );
  const below = (
    <>
      {error !== null && card === null && <ErrorBanner error={error} message={said(t, error)} />}
      {confirming && (
        <ConfirmDialog
          message={t('beleg.offer.cancelConfirm')}
          confirmLabel={t('document.action.cancel')}
          onConfirm={() => {
            setConfirming(false);
            void change('transition_document', { documentId: id, to: 'cancelled' });
          }}
          onCancel={() => setConfirming(false)}
        />
      )}
    </>
  );
  const picks: Picks | null =
    state === 'accepted' && mayIssue && some !== null
      ? { can: (p) => all.includes(p), has: (p) => some.has(p), pick: (p, on) => setSome((was) => toggled(was ?? new Set(), p, on)), off: busy }
      : null;
  return { head, below, picks };
}

function toggled(was: ReadonlySet<number>, position: number, on: boolean): ReadonlySet<number> {
  const next = new Set(was);
  if (on) next.add(position);
  else next.delete(position);
  return next;
}

/** What an act asks first, below the button that asked; a refusal stands in it, and what was chosen stays. */
function ActCard({ open, anchor, label, error, onClose, children }: { open: boolean; anchor: RefObject<HTMLElement | null>; label: string; error: Err | null; onClose: () => void; children: ReactNode }) {
  const t = useT();
  const was = useRef(false);
  useEffect(() => {
    // Closed without an act, the cursor goes back to what opened it.
    if (was.current && !open && (document.activeElement === null || document.activeElement === document.body)) (anchor.current?.matches('button') ? anchor.current : anchor.current?.querySelector('button'))?.focus();
    was.current = open;
  }, [open, anchor]);
  return (
    <FloatingCard open={open} dialog aria-label={label} anchorRef={anchor} align="end" follow estimate={160} onDismiss={onClose} onLeave={onClose} className="beleg-pop beleg-issue">
      {children}
      {error !== null && (
        <p className="beleg-bad" role="alert">
          {said(t, error)}
        </p>
      )}
    </FloatingCard>
  );
}
