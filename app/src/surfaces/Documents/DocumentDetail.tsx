/**
 * S3, the DocumentDetail (issued and later, `/documents/:id` once past draft): read an immutable
 * document and take the one legal next step.
 *
 * The page of a draft with nothing to write in it (the pick of 22.12.2026): head (number, WORD status chip, total),
 * facts, the read-only table with the figures as posted, the sheet as issued beside it; below, the trail and the rest. The action row shows ONLY legal transitions (D19/M23): the primary
 * forward step as an accent button, the rest (and the destructive Storno) in the overflow. Convert
 * opens the new target with a toast; Storno runs behind a ConfirmDialog (a reversal, never a delete).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { usePageParams } from '../../lib/addressState';

import { backState } from '../../components/SurfaceHeader';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatDate, formatMoney } from '../../i18n';
import { EmptyState, ErrorBanner, Skeleton } from '../../components/states';
import { ActionFeedback } from '../../components/ActionFeedback';
import { OverflowMenu } from '../../components/OverflowMenu';
import { Provenance, type ProvenanceOrigin } from '../../components/Provenance';
import { Status } from '../../components/Status';
import { useCan, CAP } from '../../lib/capabilities';
import { documentHref, entryHref, quoteHref } from '../../lib/addresses';
import { ConfirmDialog } from '../Accounts/ConfirmDialog';
import { CreditNoteDialog, type UncodedLines } from './CreditNoteDialog';
import { IconButton } from '../../components/IconButton';
import { DockRightGlyph } from '../../components/icons';
import { PageViewMenu } from '../../components/PageViewMenu';
import { Tooltip } from '../../components/Tooltip';
import { usePref } from '../../lib/prefs';
import { DocumentEditor } from './DocumentEditor';
import { useEditorLayout, type EditorLayout } from './editorLayout';
import { DocumentPage, PAGE_PREFS, type DocumentHome, type PageIssued } from './page/DocumentPage';
import { viewOf, type DraftView } from './page/draftTypes';
import { IssuedBody } from './page/IssuedBody';
import { OFFER_KIND, offerOf, offerParts, type Offer } from './page/offer';
import { useOfferActs } from './page/OfferActs';
import { useSideColumn } from './page/room';
import { PageHead } from './page/PageHead';
import { Ib, useMedia } from './page/parts';
import { useChain } from './page/useChain';
import { issuedWords } from './page/tell';
import type { EngineWarning } from './page/draftTypes';
import { useUnitWord } from './page/UnitCell';
import { useSheet } from './page/useSheet';
import { PdfViewer, QrPanel, useInvoiceQr } from './InvoiceArtifacts';
import { EbillPanel } from './EbillPanel';
import { SendDialog } from './SendDialog';
import { hasInvoiceArtifacts, invoiceErrorKey } from './invoice';
import { LinkedFiles } from '../Files/LinkedFiles';
import {
  DOCUMENT_TYPES,
  documentActions,
  documentStatusKind,
  idemKey,
  postedBaseFigures,
  statusKey,
  type DocumentAction,
  type DocumentDto,
  type DocumentLine,
  type DocumentType,
  type HistoryEntry,
  type SendOutcome,
  totalIsNet,
  typeKey,
} from './model';

interface Contact {
  id: string;
  name: string;
  email?: string | null;
}

/**
 * True only for a document that genuinely awaits money: a sent or partly paid INVOICE (or credit
 * note). A quote, an order, and every terminal state (converted, cancelled, declined, expired,
 * settled) do not wait for payment and must not claim to (A10-G5, data honesty). No open-amount
 * figure is shown either: A14 owns settlement, and nothing fabricates a number before it exists.
 */
function waitsForPayment(doc: DocumentDto): boolean {
  const financial = doc.type === 'invoice' || doc.type === 'credit_note';
  return financial && (doc.status === 'sent' || doc.status === 'partially_paid');
}

function actorKey(actor: string | null): string {
  if (actor === 'agent') return 'document.detail.actor.agent';
  if (actor === 'system') return 'document.detail.actor.system';
  return 'document.detail.actor.you';
}

/**
 * C3: the creation transition of a document is its earliest status-history row, the `null -> draft`
 * entry `createDocument` stamps with `ctx.actor`. Its actor is who created the document. Returned
 * verbatim off the read model's own `history`, so nothing is fabricated: a document whose trail the
 * read did not carry yields no line at all.
 */
function creationEntry(history: readonly HistoryEntry[]): HistoryEntry | null {
  return history.find((h) => h.fromStatus === null) ?? history[0] ?? null;
}

/** C3 origin from the stored actor. `agent` is named in words; every other seat reads as a hand. */
function documentOrigin(actor: string | null): ProvenanceOrigin {
  return actor === 'agent' ? 'agent' : 'human';
}

/**
 * The route element for `/documents/:id`, `/documents/new` and `/documents/new-invoice`: a draft (and a document that
 * does not exist yet) is the page it is written on, everything else the immutable detail. One route, the mode follows
 * the status.
 *
 * D270 critic (13.12.2026): keyed by the document, so moving from one document to another remounts it. What it holds
 * (`justIssued`, the send outcome, the uncoded-line warning) belongs to the document it was raised for, and React Router
 * keeps this element mounted across an id change. A new document keeps its page when it gets its id: the cursor stays
 * where the person is typing.
 */
export function DocumentRoute({ forcedType, home = '/documents' }: { forcedType?: DocumentType; home?: DocumentHome } = {}) {
  const { id } = useParams();
  const location = useLocation();
  const at = id ?? `new:${location.key}`;
  const held = useRef({ at, key: at });
  if (held.current.at !== at) held.current = { at, key: at };
  return (
    <DocumentRouteFor
      key={held.current.key}
      forcedType={forcedType}
      home={home}
      onCreated={(made) => {
        held.current = { at: made, key: held.current.key };
      }}
    />
  );
}

function DocumentRouteFor({ forcedType, home, onCreated }: { forcedType?: DocumentType; home: DocumentHome; onCreated: (id: string) => void }) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const navigate = useNavigate();
  const location = useLocation();
  const [params] = useSearchParams();
  const { id } = useParams();
  // Only the document the page was opened with is asked: a new one that got its id meanwhile is known to be a draft.
  const [opened] = useState(id ?? null);
  const [status, setStatus] = useState<'loading' | 'draft' | 'other' | 'error'>(opened === null ? 'draft' : 'loading');
  const [issued, setIssued] = useState<PageIssued | null>(null);
  // The editor in use changes only once the one before has stored what was typed in it.
  const wanted = useEditorLayout(workspaceId);
  const [shown, setShown] = useState<EditorLayout | null>(wanted);
  const [draftId, setDraftId] = useState<string | null>(opened);
  const [quote, setQuote] = useState(false);
  const [unread, setUnread] = useState<Err | null>(null);
  const [again, setAgain] = useState(0);
  if (shown === null && wanted !== null) setShown(wanted);
  const leaving = shown !== null && wanted !== null && shown !== wanted;

  useEffect(() => {
    if (opened === null) return undefined;
    let live = true;
    async function probe() {
      if (workspaceId === null) {
        if (live) setStatus('error');
        return;
      }
      const { body } = await client.call('get_document', { workspaceId, documentId: opened });
      if (!live) return;
      if (isErr(body)) {
        // An unknown id is an answer. A reading that failed is none: it is asked for again, and nothing is decided on it.
        setUnread(body.error === 'not_found' ? null : body);
        setStatus('error');
      } else {
        const doc = body.document as DocumentDto;
        setUnread(null);
        setQuote(doc.type === 'quote');
        setStatus(doc.status === 'draft' ? 'draft' : 'other');
      }
    }
    void probe();
    return () => {
      live = false;
    };
  }, [client, workspaceId, opened, again]);

  if (workspaceId === null && opened === null) {
    return (
      <div className="documents-editor">
        <p>{t('document.noWorkspaceHint')}</p>
      </div>
    );
  }
  if (status === 'error' && unread !== null) {
    return (
      <div className="documents-detail">
        <ErrorBanner error={unread} onRetry={() => setAgain((n) => n + 1)} />
      </div>
    );
  }
  // An offer has its own place in the menu: it opens on the page there, also from a list of documents. With «Bisherig» it
  // stays the form and the panel over the list; only the old form can delete a draft.
  const atOffers = home === '/quotes';
  const offer = quote || issued?.quoteSent !== undefined;
  const sent = issued?.quoteSent === undefined ? null : { sent: issued.quoteSent };
  if (offer && !atOffers && shown === 'page') return <Navigate to={quoteHref(issued?.id ?? opened ?? '')} replace state={sent ?? location.state} />;
  if (atOffers && opened !== null && status !== 'loading' && status !== 'error' && !quote) return <Navigate to={documentHref(opened)} replace />;
  if (atOffers && status === 'other' && shown === 'classic') return <Navigate to={`/quotes?open=${encodeURIComponent(issued?.id ?? id ?? '')}`} replace state={sent} />;
  if (atOffers && status === 'draft' && shown === 'classic') return <Navigate to={`/quotes?edit=${encodeURIComponent(draftId ?? id ?? 'new')}`} replace />;
  if (status === 'loading' || ((status === 'draft' || offer) && shown === null)) {
    return (
      <div className="documents-detail">
        <Skeleton rows={6} height={40} />
      </div>
    );
  }
  if (status === 'draft' && workspaceId !== null) {
    const asked = params.get('type');
    const kind = forcedType ?? DOCUMENT_TYPES.find((k) => k === asked);
    if (shown === 'classic') {
      return (
        <DocumentEditor
          forcedType={forcedType}
          leaving={leaving}
          onReadyToLeave={(made) => {
            setDraftId(made);
            setShown(wanted);
            if (made !== null && id === undefined) {
              onCreated(made);
              navigate(documentHref(made), { replace: true });
            }
          }}
          onStatusChanged={
            // A new draft issued here takes its own address, as it always did.
            id === undefined
              ? undefined
              : (send, uncoded, warnings) => {
                  setIssued({ id, send, uncoded: uncoded ?? null, warnings: warnings ?? [] });
                  setStatus('other');
                }
          }
        />
      );
    }
    return (
      <DocumentPage
        workspaceId={workspaceId}
        documentId={draftId}
        leaving={leaving}
        onReadyToLeave={(made) => {
          setDraftId(made);
          setShown(wanted);
        }}
        type={kind ?? 'invoice'}
        kinds={forcedType === undefined}
        home={home}
        onCreated={(made) => {
          onCreated(made);
          navigate(documentHref(made, home), { replace: true });
        }}
        onLeft={(done) => {
          setIssued(done);
          setStatus('other');
        }}
      />
    );
  }
  return <DocumentDetail home={home} justIssued={issued !== null} sentQuote={issued?.quoteSent} sendOutcome={issued?.send ?? null} uncodedLines={issued?.uncoded ?? null} warnings={issued?.warnings} />;
}

/** D270 critic F1: the settings row that lets an uncoded line issue (`?focus=` moves to the key's own topic). */
export const UNCODED_LINE_SETTING_HREF = '/settings?focus=invoices.issue_without_tax_code';

export function DocumentDetail({
  home = '/documents',
  justIssued = false,
  sentQuote,
  sendOutcome = null,
  uncodedLines = null,
  warnings,
}: { home?: DocumentHome; justIssued?: boolean; sentQuote?: PageIssued['quoteSent']; sendOutcome?: SendOutcome | null; uncodedLines?: UncodedLines | null; warnings?: EngineWarning[] } = {}) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const navigate = useNavigate();
  const location = useLocation();
  const { id } = useParams();
  /**
   * THE PADLOCK (A24, F5 retrofit), matching the engine's `transition_document` rule exactly: the
   * TARGET decides, `to: 'sent'` costs `send` and every other step costs `issue`. Actions the actor
   * cannot take are ABSENT, not disabled-then-refused. Fail-open while `whoami` is unresolved.
   */
  const canIssue = useCan(CAP.issue);
  const canSend = useCan(CAP.send);
  const canCancelBookings = useCan(CAP.cancelBookings);

  const [doc, setDoc] = useState<DocumentDto | null>(null);
  const [lines, setLines] = useState<DocumentLine[]>([]);
  const [view, setView] = useState<DraftView | null>(null);
  /** At «Offerten» the page reads what only an offer has; elsewhere (and with «Bisherig») it stays a document. */
  const [offer, setOffer] = useState<Offer | null>(null);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [customer, setCustomer] = useState<string>('');
  const [customerEmail, setCustomerEmail] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Err | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [actionErr, setActionErr] = useState<Err | null>(null);
  const [confirm, setConfirm] = useState<DocumentAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [showPdf, setShowPdf] = useState(false);
  // Verkauf S1a (D232, A10 US-A10.6): an issued invoice shows what it was issued with ("Stand bei Ausstellung"),
  // or, issued before the freeze, that it reads today's data ("Stand heute"). Never today's IBAN as its pay-to.
  const [frozen, setFrozen] = useState<'issued' | 'today' | null>(null);
  const [showSend, setShowSend] = useState(false);
  const [earlierTo, setEarlierTo] = useState<string | null>(null);
  // A13: the Gutschriften referencing this invoice (one read, the creditedDocumentId filter), and
  // the dialog that derives a new one. Loaded only for a posted invoice.
  const [creditNotes, setCreditNotes] = useState<DocumentDto[]>([]);
  /** US-D03.54: the order this invoice bills; on a credit note, what it means for the order. */
  const [originOrder, setOriginOrder] = useState<{ number: string | null } | null>(null);
  const [orderEffect, setOrderEffect] = useState<string | null>(null);
  const [showCreditNote, setShowCreditNote] = useState(false);
  // The QR rides its own read: a quote never pays for an artifact it cannot have, and a QR gap (a
  // missing IBAN) never fails the whole document read.
  const qr = useInvoiceQr(doc);
  const sheet = useSheet(workspaceId ?? '', doc?.id ?? null, doc?.status ?? '');
  const chain = useChain(workspaceId, doc, view?.originOrder ?? null, view?.replaces ?? null);
  const [columnPref] = usePref<string>('documents.side_column');
  const [sideOpen, setSideOpen] = useState<boolean | null>(null);
  // Below this the head has no room for every act beside the main one; below the second nor for a word beside the status.
  const tight = useMedia('(max-width: 1399px)');
  const narrow = useMedia('(max-width: 1099px)');
  const column = useSideColumn(sideOpen ?? columnPref !== 'closed');

  const fromNumber = (location.state as { fromNumber?: string } | null)?.fromNumber;
  // D192 point 2: arriving from a credit note on an invoice a fixed-asset disposal cleared.
  const clearedByDisposal = (location.state as { clearedByDisposal?: { assetNumber: string; disposalDate: string } } | null)?.clearedByDisposal;
  // The Commit moment (D122 D-I): arriving from an issue, the banner lands and draws its check.
  const quoteSent = sentQuote ?? (location.state as { sent?: PageIssued['quoteSent'] } | null)?.sent;
  const issuedNow = justIssued || quoteSent !== undefined || (location.state as { justIssued?: boolean } | null)?.justIssued === true;
  // F-03 (J3.5): the send half of "Ausstellen und senden", from the route state or the route wrapper.
  const sendNow: SendOutcome | null = sendOutcome ?? (location.state as { sendOutcome?: SendOutcome | null } | null)?.sendOutcome ?? null;
  // D270 critic F1: issued with lines without a VAT code (allowed by the setting): their turnover is missing from the
  // MWST return. From the route state or the route wrapper, like the send outcome.
  // Bound to the invoice it was raised for (`invoiceId`, compared with `doc.id` below): never shown on another document.
  // US-A10.32: another price than agreed stands on the invoice for good, read with it (whoever issued it: a person, an
  // agent, an automation); what the issue alone could name (a price rounded into a unit) is said on arriving from it.
  const [departs, setDeparts] = useState<EngineWarning[]>([]);
  const uncodedNow: UncodedLines | null = uncodedLines ?? (location.state as { uncodedLines?: UncodedLines | null } | null)?.uncodedLines ?? null;

  const word = useUnitWord();
  const atIssue = issuedNow ? (warnings ?? (location.state as { warnings?: EngineWarning[] } | null)?.warnings ?? []).filter((w) => w.code !== 'agreed_price_differs') : [];
  // Said in the same breath as the number (the page picked on 26.12.2026); beside a send it stands on its own.
  const lacking = sendNow === null ? atIssue.filter((w) => w.code === 'containers_missing').flatMap((w) => issuedWords(t, [w], String))[0] : undefined;
  const told = issuedWords(t, [...departs, ...atIssue.filter((w) => lacking === undefined || w.code !== 'containers_missing')], (unit) => word(typeof unit === 'string' ? unit : ''));
  // The page the person pressed on is gone: the cursor goes to the words that say it is issued.
  const ack = useRef<HTMLDivElement | null>(null);
  const shownIssued = issuedNow && doc !== null && doc.status !== 'draft';
  // The words are there once the page has read everything: until then the skeleton stands. Once is enough.
  const acknowledged = useRef(false);
  useEffect(() => {
    if (!shownIssued || loading || acknowledged.current) return;
    acknowledged.current = true;
    if (document.activeElement === null || document.activeElement === document.body) ack.current?.focus();
  }, [shownIssued, loading]);

  // D344 (US-A16.23): Pendenzen leads to the credit note for an accepted amount. The form opens once, for a person who may
  // issue; the address keeps nothing of it, so going back or reloading does not open it again.
  const [params, setParams] = usePageParams();
  const askedAct = params.get('act');
  const mayCredit = canIssue && doc !== null && doc.type === 'invoice' && ['issued', 'sent', 'partially_paid', 'settled'].includes(doc.status);
  useEffect(() => {
    if (askedAct !== 'credit_note' || loading || doc === null) return;
    if (mayCredit) setShowCreditNote(true);
    setParams(
      (now) => {
        now.delete('act');
        return now;
      },
      { replace: true },
    );
  }, [askedAct, loading, doc, mayCredit, setParams]);

  // `quiet`: after an act on it the page stays where it is and only says what is different now.
  const load = useCallback(async (quiet = false) => {
    if (workspaceId === null || id === undefined) {
      setLoading(false);
      return;
    }
    if (!quiet) setLoading(true);
    setError(null);
    setNotFound(false);
    const { body } = await (home === '/quotes' ? client.call('quotes_get', { workspaceId, quoteId: id }) : client.call('get_document', { workspaceId, documentId: id }));
    if (isErr(body)) {
      if (body.error === 'not_found') setNotFound(true);
      else setError(body);
      setLoading(false);
      return;
    }
    const d = body.document as DocumentDto;
    setDoc(d);
    setFrozen(body.snapshot !== undefined && body.snapshot !== null ? 'issued' : body.legacyLive === true ? 'today' : null);
    setLines((body.lines as DocumentLine[]) ?? []);
    setView(viewOf(body));
    setOffer(home === '/quotes' ? offerOf(body) : null);
    setDeparts(Array.isArray(body.agreedPriceDiffers) && body.agreedPriceDiffers.length > 0 ? [{ code: 'agreed_price_differs', lines: body.agreedPriceDiffers }] : []);
    setHistory((body.history as HistoryEntry[]) ?? []);
    setOriginOrder((body.originOrder as { number: string | null } | null | undefined) ?? null);
    setOrderEffect(typeof body.orderEffect === 'string' ? body.orderEffect : null);
    if (d.type === 'invoice' && d.postedEntryId !== null) {
      const cn = await client.call('list_documents', {
        workspaceId,
        type: 'credit_note',
        creditedDocumentId: d.id,
      });
      if (!isErr(cn.body)) setCreditNotes((cn.body.documents as DocumentDto[]) ?? []);
    }
    if (d.contactId !== null) {
      const c = await client.call('get_contact', { workspaceId, contactId: d.contactId });
      if (!isErr(c.body)) {
        const contact = c.body.contact as Contact;
        setCustomer(contact.name);
        // Null, not '': "no email on file" is a distinct state from "an empty one", and M17's dialog
        // must be able to tell them apart to prompt honestly.
        setCustomerEmail(contact.email ?? null);
      }
    }
    setLoading(false);
  }, [client, workspaceId, id, home]);

  useEffect(() => {
    void load();
  }, [load]);

  const stateWord = useRef<HTMLSpanElement | null>(null);
  const acts = useOfferActs({
    workspaceId: workspaceId ?? '',
    doc,
    offer,
    lines: view?.lines ?? [],
    mayIssue: canIssue,
    maySend: canSend,
    tight,
    // The button that was pressed is gone: the cursor goes to the word that says what the offer is now.
    onDone: () => load(true).then(() => stateWord.current?.focus()),
  });

  async function runTransition(action: DocumentAction) {
    if (workspaceId === null || doc === null) return;
    setBusy(true);
    setActionErr(null);
    const { body } = await client.call('transition_document', {
      workspaceId,
      documentId: doc.id,
      to: action.to,
      idempotencyKey: idemKey('doc-transition'),
    });
    setBusy(false);
    if (isErr(body)) setActionErr(body);
    else void load();
  }

  async function runConvert(action: DocumentAction) {
    if (workspaceId === null || doc === null) return;
    setBusy(true);
    setActionErr(null);
    const { body } = await client.call('convert_document', {
      workspaceId,
      documentId: doc.id,
      toType: action.toType,
      idempotencyKey: idemKey('doc-convert'),
    });
    setBusy(false);
    if (isErr(body)) {
      setActionErr(body);
      return;
    }
    const target = (body.document as DocumentDto).id;
    navigate(documentHref(target), { state: { fromNumber: doc.number } });
  }

  function onAction(action: DocumentAction) {
    if (action.danger === true) setConfirm(action);
    else if (action.kind === 'convert') void runConvert(action);
    // Sending an INVOICE is not a bare status flip: `send_invoice` renders the PDF, attaches it,
    // dispatches through the relay, records the recipient and only then transitions, all as one
    // idempotent unit (D14, M-2). It also needs a recipient, so it opens S7. Every other type's
    // "sent" is a mark, not a transmission, and keeps riding A10's transition.
    else if (action.to === 'sent' && doc !== null && doc.type === 'invoice') setShowSend(true);
    else void runTransition(action);
  }

  function onConfirm() {
    const action = confirm;
    setConfirm(null);
    if (action !== null) void runTransition(action);
  }

  if (loading) {
    return (
      <div className="documents-detail">
        <Skeleton rows={6} height={40} />
      </div>
    );
  }

  if (notFound) {
    return (
      <div className="documents-detail">
        <EmptyState
          title={t(home === '/quotes' ? 'quotes.error.notFound' : 'document.detail.notFound')}
          hint={home === '/quotes' ? undefined : t('document.detail.notFoundHint')}
          action={{ label: t(home === '/quotes' ? 'beleg.backToQuotes' : 'document.action.back'), to: home }}
        />
      </div>
    );
  }

  if (error !== null || doc === null) {
    return (
      <div className="documents-detail">
        <ErrorBanner error={error ?? { ok: false, error: 'unexpected_error' }} onRetry={() => void load()} />
      </div>
    );
  }

  // An offer whose last day has passed is over, as both lists say, before the sweep has written it.
  const asRead: DocumentDto = doc.expired === true ? { ...doc, status: 'expired' } : doc;
  const allActions = offer === null ? documentActions(asRead) : { primary: null, overflow: [] };
  // The capability filter mirrors the engine's per-target rule, so the action row can never offer a
  // step whose engine answer would be permission_denied.
  const mayTake = (a: DocumentAction) =>
    a.kind === 'transition' && a.to === 'sent'
      ? canSend
      : canIssue &&
        // Only an invoice and a credit note are booked: cancelling one takes the booking back.
        (canCancelBookings || a.kind !== 'transition' || a.to !== 'cancelled' || !(doc.type === 'invoice' || doc.type === 'credit_note'));
  const actions = {
    primary: allActions.primary !== null && mayTake(allActions.primary) ? allActions.primary : null,
    overflow: allActions.overflow.filter(mayTake),
  };
  const beside = [
    ...(hasInvoiceArtifacts(doc) ? [{ key: 'pdf', label: t('invoice.pdf.open'), onSelect: () => setShowPdf(true) }] : []),
    ...(mayCredit
      ? [{ key: 'credit', label: t('creditNote.create'), onSelect: () => setShowCreditNote(true) }]
      : []),
  ];
  const state = offer === null ? <Status kind={documentStatusKind(asRead.status)} label={t(statusKey(asRead.status))} /> : <Status kind={OFFER_KIND[offer.state] ?? 'neutral'} label={t(`quotes.status.${offer.state}`)} />;
  const frozenHint = frozen === null ? '' : t(frozen === 'issued' ? 'document.detail.frozenIssuedHint' : 'document.detail.frozenTodayHint');
  // M11: the base-currency figures, or null. Present only once a posting stamped a rate, so a quote
  // in EUR (which posts nothing) and a franc invoice (which converted nothing) both get null and
  // this panel never renders. Nothing here is derived: see the panel below.
  const fx = postedBaseFigures(doc);

  return (
    <div className="beleg-page documents-detail">
      {fromNumber !== undefined && (
        <ActionFeedback tone="info" message={t('document.detail.convertedToast', { number: fromNumber })} />
      )}
      {earlierTo !== null && doc.status === 'sent' && <ActionFeedback tone="info" message={t('invoice.send.recordedEarlier', { email: earlierTo })} />}
      {clearedByDisposal !== undefined && (
        <ActionFeedback
          tone="warn"
          message={t('document.detail.clearedByDisposal', { asset: clearedByDisposal.assetNumber, date: formatDate(clearedByDisposal.disposalDate) })}
        />
      )}
      <div ref={ack} tabIndex={-1} className="beleg-ack">
      {quoteSent !== undefined && doc.status === 'sent' && <ActionFeedback tone="success" landed message={t(quoteSent.transmitted ? 'quotes.send.transmitted' : 'quotes.send.marked', { number: quoteSent.number }).trim()} />}
      {issuedNow && quoteSent === undefined && doc.status !== 'draft' && sendNow === null && (
        <ActionFeedback
          tone="success"
          landed
          message={lacking === undefined ? t('document.detail.issuedAck', { number: doc.number ?? t('document.draftNumber') }) : t('document.detail.issuedLacking', { number: doc.number ?? t('document.draftNumber'), lacking })}
        />
      )}
      {issuedNow && doc.status !== 'draft' && sendNow !== null && sendNow.kind === 'sent' && (
        <ActionFeedback
          tone="success"
          landed
          message={t('document.detail.issuedAndSentAck', { number: doc.number ?? t('document.draftNumber'), email: sendNow.email })}
        />
      )}
      {/* D270 critic F1: the invoice IS issued, but its uncoded lines are missing from the MWST return. The ways out are
          the ones already here: a Gutschrift, and the setting's own row (an icon, its words on hover). */}
      {issuedNow && doc.status !== 'draft' && doc.type === 'invoice' && uncodedNow !== null && uncodedNow.invoiceId === doc.id && (
        <ActionFeedback
          tone="warn"
          landed
          message={t('document.detail.uncodedLineNotInVatReturn', { positions: uncodedNow.positions.join(', ') })}
        >
          <span className="invoice-send-ways-out">
            {canIssue && (
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => setShowCreditNote(true)}>
                {t('creditNote.create')}
              </button>
            )}
            <IconButton
              icon="settings"
              small
              context={t('document.detail.uncodedLineSetting')}
              onClick={() => navigate(UNCODED_LINE_SETTING_HREF)}
            />
          </span>
        </ActionFeedback>
      )}
      {told.length > 0 && doc.status !== 'draft' && <ActionFeedback tone="warn" message={told.join('. ')} />}
      {/* The invoice IS issued; only the send half was refused. The reason is the engine's own, and
          both ways out are offered here (the PDF, the setup), so nothing is a dead end. */}
      {issuedNow && doc.status !== 'draft' && sendNow !== null && sendNow.kind === 'failed' && (
        <ActionFeedback
          tone="warn"
          landed
          message={t('document.detail.issuedNotSentAck', { number: doc.number ?? t('document.draftNumber'), email: sendNow.email })}
          detail={t(invoiceErrorKey(sendNow.error.error) ?? 'document.genericError')}
        >
          <span className="invoice-send-ways-out">
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setShowPdf(true)}>
              {t('invoice.send.downloadInstead')}
            </button>
            {(sendNow.error.error === 'needs_email_config' || sendNow.error.error === 'needs_email_transport') && (
              <Link className="link-inline" to="/setup">{t('invoice.send.toSetup')}</Link>
            )}
          </span>
        </ActionFeedback>
      )}
      </div>

      <PageHead
        home={home}
        type={doc.type}
        number={doc.number}
        status={doc.status}
        state={
          <>
            {/* In a narrow head the word of the status carries what stands beside it in a wide one. */}
            {frozen !== null && narrow ? (
              <Tooltip content={frozenHint}>
                <span className="beleg-state" tabIndex={0}>{state}</span>
              </Tooltip>
            ) : (
              <span ref={stateWord} tabIndex={-1} className="beleg-state">{state}</span>
            )}
            {frozen !== null && !narrow && (
              <Tooltip content={frozenHint}>
                <span className="documents-frozen" tabIndex={0}>
                  {t(frozen === 'issued' ? 'document.detail.frozenIssued' : 'document.detail.frozenToday')}
                </span>
              </Tooltip>
            )}
          </>
        }
        chain={chain}
        chips={[]}
        currency={doc.currency}
        // An accepted offer comes to what the customer took of it.
        totalMinor={offer?.accepted?.gross === true ? offer.accepted.minor : doc.postedEntryId !== null ? doc.totalMinor : (sheet.sheet?.totals.totalMinor ?? (totalIsNet(doc) ? null : doc.totalMinor))}
        stale={false}
        icons={
          <>
            {(sheet.sheet?.pages.length ?? 0) > 0 && (
              <Ib name={t('beleg.side')} ref={column.button} className="beleg-side-toggle" aria-pressed={column.open} onClick={() => (column.narrow ? column.setOver : setSideOpen)(!column.open)}>
                <DockRightGlyph size={16} />
              </Ib>
            )}
          </>
        }
        menu={[]}
        menuLabel=""
        gear={<PageViewMenu keys={[...PAGE_PREFS]} allHref="/my-settings?area=documents" />}
      >
            {/* The PDF exists from issue onward, so the act appears exactly where it is legal (M23): never on a draft, where
                the engine would refuse it anyway. A13 (§6): the Gutschrift, on an invoice that has posted and still stands,
                under the same A24 `issue` capability as the engine's two credit-note verbs: ABSENT without it, never
                disabled-then-refused. Where the head has no room both stand in «Mehr», so the main act keeps its place. */}
            {!tight &&
              beside.map((a) => (
                <button key={a.key} type="button" className="btn btn--secondary" onClick={a.onSelect}>
                  {a.label}
                </button>
              ))}
            {offer !== null && acts.head}
            {(tight ? beside.length : 0) + actions.overflow.length > 0 && (
              <OverflowMenu
                label={t('document.rowActions', { name: doc.number ?? t('document.draftNumber') })}
                disabled={busy}
                items={[
                  ...(tight ? beside : []),
                  ...actions.overflow.map((a) => ({
                    key: a.labelKey,
                    label: t(a.labelKey),
                    danger: a.danger,
                    onSelect: () => onAction(a),
                  })),
                ]}
              />
            )}
            {actions.primary !== null ? (
              // The view's one primary, never the money tint (K-08, D137). Sending, accepting or
              // converting books nothing, and this row never issues: a draft renders the
              // DocumentEditor, whose "Ausstellen" is the posting step, and every step here runs
              // `transition_document` or `convert_document`, neither of which posts an invoice (the
              // C2 money critic, F2 and F6: the accent branch here was unreachable and would have
              // tinted a non-posting verb).
              <button
                type="button"
                className="btn btn--primary"
                disabled={busy}
                onClick={() => onAction(actions.primary as DocumentAction)}
              >
                {t(actions.primary.labelKey)}
              </button>
            ) : (
              // A10-G5: this used to read "wartet auf Zahlung" for EVERY action-less state, so a
              // converted quote and a cancelled document both claimed to await payment. Only a sent or
              // part-paid INVOICE waits for money; a converted document offers its target instead
              // (A10-G6, never a dead end), and the remaining terminal states say nothing, because the
              // status chip beside the total already says it.
              <>
                {waitsForPayment(doc) && <span className="documents-waiting">{t('document.detail.waitingPayment')}</span>}
                {/* A10-G6: the forward link now comes off the document itself (`targetDocumentId`).
                    It used to be reconstructed by listing every document and searching for the one
                    whose source is this one, which is a page-capped scan pretending to be a lookup:
                    past D34's 1000-row ceiling the target simply fell off the page and a converted
                    document became a dead end again, silently. One read, no ceiling. */}
                {offer === null && doc.status === 'converted' && doc.targetDocumentId !== null && (
                  <Link to={documentHref(doc.targetDocumentId)} className="btn btn--secondary">
                    {t('document.detail.target')}
                  </Link>
                )}
              </>
            )}
      </PageHead>

      {offer !== null && acts.below}
      {actionErr !== null &&
        (actionErr.error === 'period_locked' ? (
          <div className="error-banner panel" role="alert">
            <span aria-hidden="true">! </span>
            <div>
              <p className="error-body">{t('document.periodLocked', { period: String(actionErr.period ?? '') })}</p>
              <Link className="link-inline" to="/abschluss">{t('document.periodLockedLink')}</Link>
            </div>
          </div>
        ) : (
          <ErrorBanner error={actionErr} message={t('document.genericError')} />
        ))}

      <IssuedBody workspaceId={workspaceId ?? ''} doc={doc} view={view as DraftView} customer={customer} sheet={sheet} column={column} onChanged={() => load(true)} {...(offer === null ? {} : offerParts(t, offer, acts.picks))}>
      {/* M11, the side by side: what was billed, what the books hold, and the rate that connects
          them. Every one of the four figures is the ENGINE's own, read off the posted journal rows
          at read time. The client multiplies nothing out: given the transaction total and the rate
          it could compute the base total in one line, and that line is exactly the bug, because the
          rounding it chose would be its own rather than the ledger's and the two would part company
          on some invoice nobody was watching.

          The VAT pair is the same disclosure one level down, and the one a Swiss filer needs most.
          An MWST-Abrechnung is filed in francs (MWSTV Art. 45), so on a EUR invoice the customer is
          charged EUR 121.50 and the return is filed on CHF 114.36. Both are true, they are different
          numbers, and until `baseTaxMinor` reached a read model the franc one lived only in
          `journal_line.base_credit_minor` and reached no screen at all. The multiplication is even
          less safe here than on the total: `applyFx` rounds ONCE on the side total and allocates
          back over the legs by largest remainder, so on the pinned two-rate fixture the books hold
          CHF 19.91 while the product yields CHF 19.92.

          A PURE EXPORT (MWSTG Art. 23) books no output-VAT row at all and therefore reads zero
          francs of VAT. It still shows, as `CHF 0.00`: zero is an answer a filer can act on, and it
          is a different answer from the draft arm, where this whole panel is absent because nothing
          has posted and no figure exists in any currency.

          `fxRateAsOf` is absent on purpose and no validity date appears here. The ledger stores no
          `rate_as_of` column, so any date shown would have to be re-resolved from the mutable rate
          store, and a rate imported afterwards would then hand back a date that never priced this
          invoice. The note below says what IS true instead: this rate is the one the posting used,
          and a later rate does not reach it. */}
      {fx !== null && (
        <section className="documents-detail-fx panel" aria-label={t('invoice.fx.postedTitle')}>
          <h2 className="documents-section-title">{t('invoice.fx.postedTitle')}</h2>
          <dl className="documents-detail-fx-facts">
            <div>
              <dt>{t('invoice.fx.billed')}</dt>
              <dd className="t-num t-money">{formatMoney(doc.totalMinor, doc.currency)}</dd>
            </div>
            <div>
              <dt>{t('invoice.fx.booked')}</dt>
              <dd className="t-num t-money">{formatMoney(fx.totalBaseMinor, fx.baseCurrency)}</dd>
            </div>
            {/* Each figure under the currency it is actually denominated in. The transaction VAT is
                the document's own `taxMinor`, in the document's currency; the franc VAT is the
                engine's `baseTaxMinor`, in the ledger's. Neither wears the other's label, which is
                the defect this pair exists to prevent. */}
            <div>
              <dt>{t('invoice.fx.vatBilled')}</dt>
              <dd className="t-num t-money">{formatMoney(doc.taxMinor, doc.currency)}</dd>
            </div>
            <div>
              <dt>{t('invoice.fx.vatBooked')}</dt>
              <dd className="t-num t-money">{formatMoney(fx.baseTaxMinor, fx.baseCurrency)}</dd>
            </div>
            <div>
              <dt>{t('invoice.fx.rate')}</dt>
              {/* The rate is the engine's canonical string, rendered verbatim. Reformatting it here
                  would be a second opinion about what the books say the rate is. */}
              <dd className="t-num">
                {t('invoice.fx.rateLine', {
                  currency: doc.currency,
                  rate: fx.fxRate,
                  baseCurrency: fx.baseCurrency,
                })}
              </dd>
            </div>
          </dl>
          <p className="documents-detail-fx-note">{t('invoice.fx.postedNote')}</p>
          <p className="documents-detail-fx-note">{t('invoice.fx.vatNote', { baseCurrency: fx.baseCurrency })}</p>
        </section>
      )}

      <section className="documents-timeline panel" aria-label={t('document.detail.timeline')}>
        <h2 className="documents-section-title">{t('document.detail.timeline')}</h2>
      {/* C3: who created this document and when, from the creation row of the read model's own status
          history. Rendered only when that row exists, so a document with no trail fabricates nothing;
          a legacy row with no actor shows the neutral "unbekannt" form, never a made-up name. */}
      {(() => {
        const created = creationEntry(history);
        return created !== null ? (
          <Provenance
            origin={documentOrigin(created.actor)}
            actor={created.actor}
            timestamp={created.at}
          />
        ) : null;
      })()}

        <ol className="documents-timeline-list">
          {history.map((h, i) => (
            <li key={i} className="documents-timeline-item">
              <span className="documents-timeline-status">{t(offer === null ? statusKey(h.toStatus) : `quotes.status.${h.toStatus}`)}</span>
              <span className="documents-timeline-meta">
                {formatDate(h.at)} · {t(actorKey(h.actor))}
              </span>
            </li>
          ))}
        </ol>
        {/* M16: the recipient, read off the document rather than remembered from the click. The
            engine writes `sentToEmail` only after a transport ACCEPTED the message, so a non-null
            value is evidence of a real transmission and not an echo of an attempt. It used to live
            in local state and vanish on reload, because the read model did not expose it and
            claiming a recipient it could not see would have been a guess. */}
        {doc.sentToEmail !== null && (
          <p className="documents-timeline-meta" role="status">
            {t('invoice.send.sentTo', { email: doc.sentToEmail })}
          </p>
        )}
        {orderEffect !== null && (
          <p className="documents-timeline-meta">{t('creditNote.effectLine', { effect: t(`creditNote.effect.${orderEffect}`) })}</p>
        )}
        {doc.postedEntryId !== null && (
          <Link to={entryHref(doc.postedEntryId)} state={backState(`${location.pathname}${location.search}`, `${t(typeKey(doc.type))} ${doc.number ?? ''}`.trim(), location.state)} className="documents-timeline-link link-inline">
            {t('document.detail.ledgerEntry')}
          </Link>
        )}
      </section>

      {/* A13: the credits standing against this invoice, so the detail answers "was ist davon schon
          gutgeschrieben?" without a filter safari. Empty renders nothing: an invoice with no credits
          needs no empty state for a concept the operator has not reached for. */}
      {doc.type === 'invoice' && creditNotes.length > 0 && (
        <section className="documents-detail-positions panel" aria-label={t('creditNote.listForInvoice')}>
          <h2 className="documents-section-title">{t('creditNote.listForInvoice')}</h2>
          <ul className="documents-timeline-list">
            {creditNotes.map((cn) => (
              <li key={cn.id} className="documents-timeline-item">
                <Link to={documentHref(cn.id)} className="documents-timeline-link link-inline">
                  {cn.number ?? t('document.draftNumber')}
                </Link>
                <span className="documents-timeline-meta">
                  {t(statusKey(cn.status))} · <span className="t-num t-money">{formatMoney(cn.totalMinor, cn.currency)}</span>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* US-A11.23: a cancelled invoice asks for nothing any more. */}
      {hasInvoiceArtifacts(doc) && doc.status !== 'cancelled' && <QrPanel doc={doc} qr={qr} />}

      {/* A32: the eBill delivery panel, on the same invoice detail the QR/PDF artifacts ride, for an
          issued+ invoice. It owns prepare/transmit/status; posts nothing (P3). */}
      {hasInvoiceArtifacts(doc) && <EbillPanel doc={doc} />}

      {/* E00: the shared Dateien panel, parameterised by the OP3 pair. A quote or an invoice files its
          evidence (the signed order, the delivery proof) against its own record, and this is the ONE
          attachment UI in the product, never a bespoke copy. */}
      {workspaceId !== null && (
        <LinkedFiles workspaceId={workspaceId} entityKind="document" entityId={doc.id} />
      )}
      </IssuedBody>

      {showPdf && <PdfViewer doc={doc} onClose={() => setShowPdf(false)} />}

      {showCreditNote && (
        <CreditNoteDialog
          invoice={doc}
          lines={lines}
          alreadyCreditedNetMinor={creditNotes
            .filter((cn) => cn.status !== 'draft' && cn.status !== 'cancelled')
            .reduce((n, cn) => n + cn.subtotalMinor, 0)}
          priorCreditNoteIds={creditNotes
            .filter((cn) => cn.status !== 'draft' && cn.status !== 'cancelled')
            .map((cn) => cn.id)}
          order={originOrder}
          onClose={() => setShowCreditNote(false)}
        />
      )}

      {showSend && (
        <SendDialog
          doc={doc}
          customerEmail={customerEmail}
          onCancel={() => setShowSend(false)}
          onOpenPdf={() => {
            setShowSend(false);
            setShowPdf(true);
          }}
          // The reload is the only thing that has to happen: the recipient, the status and the
          // timeline all come back off the document, so nothing is mirrored into local state where
          // it could disagree with the ledger.
          onSent={(to) => {
            setShowSend(false);
            setEarlierTo(to);
            void load();
          }}
        />
      )}

      {confirm !== null && (
        <ConfirmDialog
          message={
            confirm.kind === 'delete' ? t('document.action.deleteDraftConfirm') : t('document.action.cancelConfirm')
          }
          confirmLabel={t(confirm.labelKey)}
          onConfirm={onConfirm}
          onCancel={() => setConfirm(null)}
        />
      )}
    </div>
  );
}
