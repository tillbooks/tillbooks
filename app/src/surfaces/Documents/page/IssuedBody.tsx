/** An issued document in the same page: the table read only, and the sheet beside it as it was issued. */
import { useCallback, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { contactHref } from '../../../lib/addresses';
import { PageExplain } from '../../../components/PageExplain';
import { Segmented } from '../../../components/Segmented';
import { formatDate, useT } from '../../../i18n';
import { useClient } from '../../../lib/client-context';
import { OwnRecordFields } from '../../Customization/OwnRecordFields';
import type { DocumentDto } from '../model';
import { AfterIssue } from './AfterIssue';
import { DraftStore } from './draftStore';
import type { DraftView, PageDocument, PageLine } from './draftTypes';
import { useFocusField } from './focus';
import { LineTable, type SumRow } from './LineTable';
import { PageProvider, type PageValue, type Picks } from './pageContext';
import { useMedia } from './parts';
import './page.css';
import { printedRate } from './rows';
import { SheetPages, SheetView } from './SheetView';
import { Toast, useToast } from './Toast';
import type { SideColumnRoom } from './room';
import { useBook } from './useBook';
import type { SheetState } from './useSheet';

const nothing = () => undefined;
/** The standard rate as the table prints it: only with it on a line is «Warum 8.1 % MWST?» a question of this invoice. */
const STANDARD_RATE = '8.1 %';
const still = () => Promise.resolve();

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="beleg-fl">
      <span>{label}</span>
      <span className="beleg-f is-read">{children}</span>
    </div>
  );
}

export interface IssuedBodyProps {
  workspaceId: string;
  doc: DocumentDto & Pick<PageDocument, 'reference' | 'title' | 'validUntil'>;
  view: DraftView;
  customer: string;
  sheet: SheetState;
  column: SideColumnRoom;
  /** What an offer says beside its paper: the positions to tick, the options taken, the sum accepted, why it was declined. */
  picks?: Picks | null;
  taken?: ReadonlySet<number>;
  after?: readonly SumRow[] | null;
  declined?: string | null;
  /** Read the document again after a word was put right. */
  onChanged?: () => Promise<void>;
  children: ReactNode;
}

export function IssuedBody({ workspaceId, doc, view, customer, sheet, column, picks = null, taken, after = null, declined = null, onChanged = still, children }: IssuedBodyProps) {
  const t = useT();
  const client = useClient();
  const root = useRef<HTMLDivElement | null>(null);
  const book = useBook(workspaceId);
  const toasts = useToast();
  const phone = useMedia('(max-width: 760px)');
  const wide = useMedia('(min-width: 1900px)');
  const focusField = useFocusField(root);
  const [at, setAt] = useState(0);
  const [big, setBig] = useState(false);
  /** The one position whose facts are open, by the sign beside its price. */
  const [open, setOpen] = useState<string | null>(null);
  const itemOf = useCallback((line: PageLine) => (line.itemId === null ? undefined : (book.items ?? []).find((i) => i.id === line.itemId)), [book.items]);
  const value = useMemo<PageValue>(() => {
    // Nothing here is written, so the store is only the shape the table reads.
    const store = new DraftStore(client, workspaceId, doc.id);
    return {
      draft: { store, state: { ...store.get(), view, loading: false } },
      view,
      book,
      sheet,
      type: doc.type,
      currency: doc.currency,
      locked: true,
      derived: true,
      usual: '',
      phone,
      toasts,
      notes: {},
      focusField,
      lead: null,
      itemOf,
      openOf: () => null,
      act: () => Promise.resolve({ ok: false, error: { ok: false, error: 'document_immutable' } }),
      undo: nothing,
    };
  }, [client, workspaceId, doc, view, book, sheet, phone, toasts, focusField, itemOf]);
  const owed = doc.status === 'issued' || doc.status === 'sent' || doc.status === 'partially_paid';
  const [tab, setTab] = useState('doc');
  const side = column.open;
  const pages = sheet.sheet?.pages ?? [];
  const paper = <SheetView pages={pages} stale={false} at={at} onPage={setAt} mark={open} onBig={() => setBig(true)} />;
  const day = (iso: string | null | undefined) => (iso === null || iso === undefined || iso === '' ? null : formatDate(iso.slice(0, 10)));
  const facts: [string, ReactNode][] = [
    [t('document.editor.customer'), doc.contactId === null ? customer : <Link to={contactHref(doc.contactId)}>{customer}</Link>],
    [t('document.editor.date'), day(doc.issueDate)],
    [t('beleg.line.supplyLabel'), day(doc.supplyDate) === day(doc.issueDate) ? null : day(doc.supplyDate)],
    [t(doc.type === 'quote' ? 'beleg.validUntil' : 'beleg.dueDate'), day(doc.type === 'quote' ? doc.validUntil : doc.dueDate)],
    // An invoice that is out names it as the list of corrections does (the page picked on 24.12.2026).
    [t(doc.type === 'quote' ? 'beleg.field.reference' : 'beleg.after.word.reference'), doc.reference ?? null],
    ...(doc.type === 'quote' ? [] : ([[t('beleg.after.word.title'), doc.title ?? null], [t('beleg.after.word.notes'), doc.notes === null || doc.notes === undefined ? null : <span className="beleg-said">{doc.notes}</span>]] as [string, ReactNode][])),
    [t('quotes.decline.reason'), declined],
  ];
  return (
    <PageProvider value={{ ...value, picks, taken }}>
      <div ref={root} className="beleg-issued">
        {/* Round 2412-3, «All in the agent»: what the picked invoice page is asked. Nothing stands at the spot for them. */}
        {doc.type === 'invoice' && (
          <>
            <PageExplain of="invoicePage" quiet />
            {(doc.dueDate ?? '') !== '' && <PageExplain of="termsFixed" quiet />}
            {owed && <PageExplain of="expectedMeans" quiet />}
            {view.lines.some((l) => printedRate(l, book.taxCodes, sheet.sheet?.rateOf, true) === STANDARD_RATE) && <PageExplain of="vatRate" quiet />}
            {owed && <PageExplain of="lateInterest" quiet />}
            {owed && <PageExplain of="openMeans" quiet />}
          </>
        )}
        {phone && pages.length > 0 && (
          <Segmented className="beleg-phone-tabs" label={t('beleg.side')} value={tab} options={[{ value: 'doc', label: t('beleg.tab.doc') }, { value: 'sheet', label: t('beleg.tab.sheet') }]} onChange={setTab} />
        )}
        <div className="beleg-facts">
          {facts.filter(([, v]) => v !== null && v !== '').map(([label, v]) => <Fact key={label} label={label}>{v}</Fact>)}
        </div>
        <AfterIssue workspaceId={workspaceId} doc={doc as PageDocument} said={view.afterIssue} toasts={toasts} onChanged={onChanged} />
        {big && pages.length > 0 ? (
          <SheetPages pages={pages} onClose={() => setBig(false)} />
        ) : phone && tab === 'sheet' ? (
          paper
        ) : (
          <div ref={column.frame} className={`beleg-ed${side && !column.narrow && !phone && pages.length > 0 ? ' has-side' : ''}`}>
            <div className="beleg-stack">
              <LineTable open={open} onOpen={setOpen} changes={[]} onTakeChange={nothing} onFigures={column.setFigures} after={after} />
              <OwnRecordFields workspaceId={workspaceId} entityKind="document" entityId={doc.id} />
              {children}
            </div>
            {side && !phone && pages.length > 0 && (
              <div ref={column.column} style={{ '--beleg-side': `${column.width}px` } as CSSProperties} className={`beleg-sides${column.narrow ? ' is-over' : ''}${wide ? ' is-wide' : ''}`}>
                <aside className="beleg-side" aria-label={t('beleg.tab.sheet')}>
                  {paper}
                </aside>
              </div>
            )}
          </div>
        )}
        <Toast toasts={toasts} />
      </div>
    </PageProvider>
  );
}
