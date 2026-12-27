/**
 * The page of an open document (the owner's pick of 22.12.2026, layout «Seite»): head, facts, table, and beside it the
 * sheet as it will print. Every entry is stored at once, so there is nothing to save; a new document begins with its
 * first entry. Issuing sends nothing but the version on screen.
 */
import { type CSSProperties, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { UNSAFE_DataRouterContext as DataRouter, useLocation, useNavigate } from 'react-router-dom';

import { documentHref } from '../../../lib/addresses';
import { ActionFeedback } from '../../../components/ActionFeedback';
import { DockRightGlyph, VOCABULARY } from '../../../components/icons';
import type { OverflowMenuItem } from '../../../components/OverflowMenu';
import { PageViewMenu } from '../../../components/PageViewMenu';
import { Segmented } from '../../../components/Segmented';
import { ErrorBanner, Skeleton } from '../../../components/states';
import { formatDate, useI18n } from '../../../i18n';
import { bookToday } from '../../../lib/bookDay';
import { LAYOUT_PREF } from '../editorLayout';
import { CAP, useCan } from '../../../lib/capabilities';
import { isErr, type Err } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import { useSetting } from '../../../lib/useSetting';
import { usePref } from '../../../lib/prefs';
import { ConfirmDialog } from '../../Accounts/ConfirmDialog';
import { labelFor, type FieldDefDto } from '../../Customization/CustomFieldRow';
import { useOwnRecord } from '../../Customization/OwnRecordFields';
import { uncodedLinesOf, type UncodedLines } from '../CreditNoteDialog';
import type { FxState } from '../currency';
import { isQrReady, qrGapLines, type QrGapLine } from '../invoice';
import { idemKey, typeKey, type DocumentDto, type DocumentType, type SendOutcome } from '../model';
import { QrGapText } from '../InvoiceEditor';
import { hasQrFixNeeds, initialQrFixValues, type QrFixNeeds } from '../QrCompletion';
import { toldOf, type EditOp, type EngineWarning, type PageLine } from './draftTypes';
import { sinceNow, useFocusField } from './focus';
import { HistoryList } from './HistoryList';
import { IssuePopup, pressPlaces, REASON, type IssueRun } from './IssuePopup';
import type { LateOps } from './draftStore';
import { OPTION_FIELDS } from './LineOptions';
import { LineTable } from './LineTable';
import { PageFacts } from './PageFacts';
import { addedWords, ContainersCard, missingWords, type AddProps } from './MissingContainers';
import { MainAct, PageHead, type Chip } from './PageHead';
import { hasField, LeaveGuard, listed, OpenList, RefusedActs } from './OpenEntries';
import { keepNotes, readNotes } from './noteStore';
import { PageProvider, type Lead, type PageValue } from './pageContext';
import { Ib, useMedia } from './parts';
import './page.css';
import { SheetPages, SheetView } from './SheetView';
import { saveFile } from './saveFile';
import { SideColumn, type SideTab } from './SideColumn';
import { notesOf, paperWords, tellWords, type Notes } from './tell';
import { Toast, useToast } from './Toast';
import { useUnitWord } from './UnitCell';
import { useSideColumn } from './room';
import { useBook, workspaceDefaultTaxCode } from './useBook';
import { useChain } from './useChain';
import { useDraft } from './useDraft';
import { useItemChanges } from './useItemChanges';
import { useOrderOpen } from './useOrderOpen';
import { useMissingContainers } from './useMissingContainers';
import { useSheet } from './useSheet';

const HistoryGlyph = VOCABULARY.history.glyph;
const CopyGlyph = VOCABULARY.copy.glyph;
const DownloadGlyph = VOCABULARY.download.glyph;
const RemoveGlyph = VOCABULARY.remove.glyph;
/** The day, when it is over. */
const pastDay = (day: string | null | undefined): string | null => ((day ?? '') !== '' && (day as string).slice(0, 10) < bookToday() ? (day as string) : null);
/** The gear of a draft: the look of the page, and the way to the other editor. */
const DRAFT_PREFS = [LAYOUT_PREF];
export const PAGE_PREFS = ['documents.long_description', 'documents.side_column', 'documents.side_sheet_wide', 'documents.line_vat', 'documents.line_numbers'] as const;

const GapWords = ({ gaps, currency }: { gaps: readonly QrGapLine[]; currency: string }) => (
  <>
    {gaps.map((g) => (
      <span key={g.key} className="beleg-gap">
        <QrGapText gap={g} currency={currency} />
      </span>
    ))}
  </>
);

/** The list a document belongs to: its address stands under it, and «back» leads there. */
export type DocumentHome = '/documents' | '/quotes';

export interface PageIssued {
  id: string;
  send: SendOutcome | null;
  uncoded: UncodedLines | null;
  /** What else the issue told. */
  warnings: EngineWarning[];
  /** An offer: its number, and whether it went out from here or is only marked as sent. */
  quoteSent?: { number: string; transmitted: boolean };
}

export interface DocumentPageProps {
  workspaceId: string;
  documentId: string | null;
  type: DocumentType;
  /** The kind can be chosen before the first entry. */
  kinds: boolean;
  home?: DocumentHome;
  onCreated: (id: string) => void;
  /** Issued, here or by someone else: `issued` is null when it was someone else. */
  onLeft: (issued: PageIssued | null) => void;
  /** The person chose the other editor (`documents.editor_layout`). */
  leaving?: boolean;
  /** Everything typed here is stored: the other editor can open this document. */
  onReadyToLeave?: (documentId: string | null) => void;
}

export function DocumentPage({ workspaceId, documentId, type: startType, kinds, home = '/documents', onCreated, onLeft, leaving = false, onReadyToLeave }: DocumentPageProps) {
  const { t, locale } = useI18n();
  const client = useClient();
  const navigate = useNavigate();
  const location = useLocation();
  const root = useRef<HTMLDivElement | null>(null);
  const main = useRef<HTMLButtonElement | null>(null);
  const mayIssue = useCan(CAP.issue);
  const maySend = useCan(CAP.send);
  const maySetUp = useCan(CAP.manageSettings);
  const toasts = useToast();
  const book = useBook(workspaceId);
  const draft = useDraft(workspaceId, documentId, startType);
  const { store, state } = draft;
  const { view } = state;
  const routed = useContext(DataRouter) !== null;
  const doc = view?.document ?? null;
  const type = (doc?.type ?? store.getKind()) as DocumentType;
  const currency = doc?.currency ?? book.baseCurrency;
  const posts = type === 'invoice' || type === 'credit_note';
  const quote = type === 'quote';
  // An offer goes out with its press: the engine asks for the right to send, not for the right to issue.
  const mayGo = quote ? maySend : mayIssue;
  const derived = type === 'credit_note' && (doc?.creditedDocumentId ?? null) !== null;
  const version = `${doc?.draftVersion ?? 0}`;
  const sheet = useSheet(workspaceId, doc?.id ?? null, version);
  const contact = book.contacts.find((c) => c.id === doc?.contactId);
  const [listOpen, setListOpen] = useState(false);
  const focusField = useFocusField(root, () => setListOpen(true));
  const phone = useMedia('(max-width: 760px)');
  const wide = useMedia('(min-width: 1900px)');

  const [open, setOpen] = useState<string | null>(null);
  const [notes, setNotes] = useState<Notes>(() => readNotes(workspaceId, documentId));
  const [customerOpen, setCustomerOpen] = useState(false);
  const [fx, setFx] = useState<FxState>({ kind: 'loading' });
  const [side, setSide] = useState<string | null | undefined>(undefined);
  const [issue, setIssue] = useState<{ version: string; day: string; quiet?: boolean; waited?: boolean } | null>(null);
  const [history, setHistory] = useState(false);
  const [big, setBig] = useState(false);
  const [pageAt, setPageAt] = useState(0);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [columnPref] = usePref<string>('documents.side_column');
  const column = useSideColumn(side === undefined ? columnPref !== 'closed' : side !== null);
  const [widePref] = usePref<string>('documents.side_sheet_wide');
  const [lastTab, setLastTab] = usePref<string>('documents.side_tab');

  // What is typed and not stored: the page leads to it, wherever it stands. One press, one field.
  const [lead, setLead] = useState<Lead | null>(null);
  const leadTo = (key: string) => {
    const line = /^line:([^:]+):/.exec(key)?.[1];
    if (phone) setSide(null);
    if (line !== undefined && (phone || (OPTION_FIELDS as readonly string[]).includes(key.split(':')[2] ?? ''))) setOpen(line);
    setBig(false);
    column.setOver(false);
    setListOpen(false);
    setLead((was) => ({ key, n: (was?.n ?? 0) + 1 }));
    focusField(key);
  };
  const openChip = useRef<HTMLButtonElement | null>(null);
  /** To the first entry whose field is on the page; what has none is in the list. */
  const leadToOpen = () => {
    const at = store.open().filter((e) => e.why !== null);
    const holds = at.filter((e) => e.why !== 'press');
    const now = store.get().view;
    const first = holds.find((e) => hasField(e.key, { view: now, type: now?.document.type ?? type, locked: state.denied || (now !== null && now.document.status !== 'draft'), derived }));
    if (first !== undefined) leadTo(first.key);
    else if (holds.length > 0) setListOpen(true);
    else if (at[0] !== undefined) goTo(at[0].key);
  };
  const goTo = (key: string) => {
    setListOpen(false);
    if (!key.startsWith('press:')) return leadTo(key);
    const still = sinceNow();
    void openIssue(still).then((opened) => opened && still() && focusField(key));
  };
  // The other editor was chosen: it opens as soon as everything typed here is stored.
  const unsent = leaving && (state.busy || store.hasOpen());
  // Asked once, with the choice: what is typed while it waits is stored when it is left, not before.
  useEffect(() => {
    if (!leaving) return;
    const still = sinceNow();
    void store.flush().then(() => store.hasOpen() && alive.current && still() && leadToOpen());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leaving, store]);
  useEffect(() => {
    if (leaving && !unsent) onReadyToLeave?.(store.documentId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leaving, unsent, store]);

  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const left = useRef(false);
  const issuing = useRef(false);
  useEffect(() => {
    store.onCreated = onCreated;
    store.onLeft = () => {
      if (left.current || issuing.current) return;
      left.current = true;
      // Issued, and this page had asked for it but lost the answer: it says so, and that nothing was sent where that was asked, too.
      const mine = press.current;
      const now = store.get().view?.document;
      if (mine === null || now === undefined || now.number === null) return onLeft(null);
      const unsent = mine.sendTo !== null && now.status === 'issued' ? { kind: 'failed' as const, email: mine.sendTo, error: { ok: false, error: 'transport_error' } as Err } : null;
      onLeft({ id: now.id, send: unsent, uncoded: null, warnings: [] });
    };
    store.onTold = (told, a) => {
      for (const op of a.ops) {
        const id = typeof op.ref === 'string' ? told.refs[op.ref] : undefined;
        const line = op.line as { itemId?: string; taxCode?: string | null } | undefined;
        if (op.op === 'line_add' && id !== undefined && line?.itemId === undefined) began.current.set(id, line?.taxCode ?? '');
      }
      const touched = new Set(a.ops.map((o) => o.lineId));
      const fresh = notesOf(t, told, unitName, store.get().view?.lines);
      setNotes((was) => ({ ...(a.kind === 'verb' ? was : a.kind === 'edit' ? Object.fromEntries(Object.entries(was).filter(([id]) => !touched.has(id) && !(id === 'customer' && a.ops.some((o) => o.op === 'set')))) : {}), ...fresh }));
      const words = tellWords(t, told, a.ops.some((o) => o.op === 'line_add'), unitName);
      if (words.length > 0) toasts.show({ text: words.join('. '), ...(a.kind === 'edit' && told.revisionId === null ? {} : { acts: [{ label: t('beleg.undo'), run: () => undo(told.revisionId ?? undefined) }] }) });
    };
  });
  const noted = doc?.id ?? null;
  useEffect(() => {
    if (noted !== null) keepNotes(workspaceId, noted, notes);
  }, [workspaceId, noted, notes]);

  const word = useUnitWord();
  const unitName = (unit: unknown) => word(typeof unit === 'string' ? unit : '');

  // --- acts ----------------------------------------------------------------------------------------
  const undone = (what: 'undo' | 'redo') => toasts.show({ text: t(`beleg.${what}ne`), acts: [{ label: t(what === 'undo' ? 'beleg.redo' : 'beleg.undo'), run: () => void (what === 'undo' ? redo() : undo()) }] });
  const undo = (revisionId?: string) => void store.undo(revisionId).then((done) => done?.ok === true && undone('undo'));
  const redo = () => void store.redo().then((done) => done?.ok === true && undone('redo'));

  // The VAT code a free line begins with is the customer's usual one. It is read when the customer is known; a line
  // that began with the company's own meanwhile follows, one a person set stays.
  const own = workspaceDefaultTaxCode(book.taxCodes);
  const [usualOf, setUsualOf] = useState<{ contactId: string | null; code: string } | null>(null);
  const contactId = doc?.contactId ?? null;
  const usual = usualOf !== null && usualOf.contactId === contactId ? usualOf.code : own;
  const began = useRef(new Map<string, string>());
  const { usualCode } = book;
  useEffect(() => {
    if (contactId === null || derived || own === '') return undefined;
    let live = true;
    void usualCode(contactId).then((code) => {
      if (!live) return;
      setUsualOf({ contactId, code });
      // Worked out when its turn comes: a code the person chose meanwhile is on its line by then.
      const follow: LateOps = ({ lines }) =>
        lines
          .filter((l) => l.itemId === null && l.taxCode !== code && began.current.get(l.id) === (l.taxCode ?? ''))
          .map((l) => {
            began.current.set(l.id, code);
            return { op: 'line_set', lineId: l.id, fields: { taxCode: code } };
          });
      void store.edit(follow, undefined, 'usual');
    });
    return () => {
      live = false;
    };
  }, [store, usualCode, contactId, derived, own]);

  const act = useCallback(
    async (ops: EditOp[] | LateOps, say?: string | ((lines: readonly PageLine[]) => string | null), from?: string) => {
      const done = await store.edit(ops, from);
      if (!done.ok) return done;
      const words = typeof say === 'function' ? say(done.view.lines) : (say ?? null);
      if (words !== null) toasts.show({ text: [words, ...tellWords(t, done.told, false, unitName)].join('. '), acts: [{ label: t('beleg.undo'), run: () => undo(done.told.revisionId ?? undefined) }] });
      return done;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store, toasts, t],
  );

  const items = useItemChanges(workspaceId, draft, !derived && !state.denied);
  const takeChange = async (line: PageLine) => {
    const done = await items.take([line.position]);
    if (done?.ok === true) toasts.show({ text: [t('beleg.changes.taken', { n: line.position }), ...tellWords(t, done.told, false, unitName)].join('. '), acts: [{ label: t('beleg.undo'), run: () => undo() }] });
  };

  // ⌘Z takes back the last step wherever the cursor is, except in a text that is not stored yet: there it is the
  // browser's own. ⇧⌘Z and Ctrl Y take the step again.
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.defaultPrevented || state.denied) return;
      const key = e.key.toLowerCase();
      if (key !== 'z' && key !== 'y') return;
      const at = e.target instanceof HTMLElement ? e.target : null;
      const typing = at instanceof HTMLInputElement || at instanceof HTMLTextAreaElement;
      const name = at?.dataset.field ?? '';
      if (typing && (!root.current?.contains(at) || name === '' || store.isOpen(name) || name === 'customer')) return;
      e.preventDefault();
      if (key === 'y' || e.shiftKey) redo();
      else undo();
    };
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  });

  // --- where it comes from (P2) --------------------------------------------------------------------
  const chain = useChain(workspaceId, doc, view?.originOrder ?? null, view?.replaces ?? null);

  // --- what is missing (P3) ------------------------------------------------------------------------
  const lines = view?.lines ?? [];
  const noPrice = lines.filter((l) => l.priceOpen === true);
  const openOf = useOrderOpen(workspaceId, lines);
  const over = lines.filter((l) => openOf(l)?.than === 'over');
  const readiness = book.readiness(contact, currency);
  const gaps = type === 'invoice' && book.ready && contact !== undefined && !isQrReady(readiness) ? qrGapLines(readiness) : [];
  const ownFields = useOwnRecord(workspaceId, 'document', doc?.id ?? null);
  const ownStops = useSetting(workspaceId, 'customization.required_missing') === 'stop';
  const ownMissing = ownFields.missing.length === 0 ? null : { text: ownFields.missing.length === 1 ? t('customization.record.oneMissing', { name: labelFor(ownFields.missing[0] as FieldDefDto, locale) }) : t('customization.record.someMissing', { n: ownFields.missing.length }), go: () => leadTo('own') };
  const price = (l: PageLine | undefined) => l !== undefined && leadTo(`line:${l.id}:price`);
  const chips: Chip[] = [];
  const open_ = listed(draft);
  const notStored = open_.filter((e) => e.why !== 'press').length;
  if (open_.length > 0 && (notStored > 0 || issue === null)) chips.push({ key: 'open', text: t('beleg.chip.open', { n: open_.length }), go: () => setListOpen((was) => !was), opens: { open: listOpen, ref: openChip } });
  if (doc !== null && doc.contactId === null) chips.push({ key: 'customer', text: t('beleg.chip.customer'), go: () => setCustomerOpen(true) });
  if (ownMissing !== null) chips.push({ key: 'own', ...ownMissing });
  if (noPrice.length > 0) chips.push({ key: 'price', text: t('beleg.chip.price', { n: noPrice.length }), go: () => price(noPrice[0]) });
  if (over.length > 0) {
    chips.push({
      key: 'over',
      text: t('beleg.chip.over', { n: over.length }),
      go: () => leadTo(`line:${over[0]?.id ?? ''}:quantity`),
    });
  }
  const changed = lines.filter((l) => items.changes.some((c) => c.position === l.position));
  if (changed.length > 0) {
    chips.push({
      key: 'changed',
      text: t('beleg.chip.changed', { n: changed.length }),
      go: () => leadTo(`line:${changed[0]?.id ?? ''}:change`),
    });
  }

  const containers = useMissingContainers(workspaceId, draft);
  const lacks = containers.missing;
  const [containersAt] = usePref<string>('documents.missing_containers');
  const [containersOpen, setContainersOpen] = useState(false);
  const containersChip = useRef<HTMLButtonElement | null>(null);
  const plusPressed = useRef(false);
  useEffect(() => {
    if (lacks === null) setContainersOpen(false);
    // The row whose plus was pressed is gone with the new count: the focus goes to the next act of the table, or to the main one.
    if (!plusPressed.current) return;
    plusPressed.current = false;
    if (document.activeElement === null || document.activeElement === document.body) (root.current?.querySelector<HTMLElement>('.beleg-lacks button') ?? main.current)?.focus();
  }, [lacks]);
  /**
   * The window of Ausstellen shows the draft it was pressed on. A step made from it is seen only when it wrote the very
   * next version (`wrote`, by its own answer) and nothing came after it: whatever somebody else changed is said as before.
   */
  const seenInWindow = (wrote: number | null) =>
    setIssue((was) => (was !== null && wrote !== null && wrote === Number(was.version) + 1 && store.get().view?.document.draftVersion === wrote ? { ...was, version: `${wrote}` } : was));
  const addContainers = async (itemIds?: string[]) => {
    const { done, added, version: wrote } = await containers.add(itemIds);
    if (!done.ok || !alive.current) return;
    seenInWindow(wrote);
    setContainersOpen(false);
    if (itemIds !== undefined && added.length > 0) plusPressed.current = true;
    if (document.activeElement === null || document.activeElement === document.body) main.current?.focus();
    const back = () =>
      void store.undo(done.told.revisionId ?? undefined).then((taken) => {
        if (taken?.ok !== true) return;
        seenInWindow(taken.view.document.draftVersion ?? null);
        undone('undo');
      });
    if (added.length > 0) toasts.show({ text: addedWords(t, added), acts: [{ label: t('beleg.undo'), run: back }] });
  };
  /** The mark of a container line: the pencil lets its number follow the goods again, the crate only says that it does. */
  const followLine = async (line: PageLine) => {
    if (line.container === 'follows') return void toasts.show({ text: t('beleg.containers.followsNow') });
    if (!mayIssue || state.denied) return void toasts.show({ text: t('beleg.containers.handNow') });
    const done = await store.verb('container_follow', { lineId: line.id });
    if (!done.ok || !alive.current) return;
    toasts.show({ text: t('beleg.containers.followsAgain', { name: (line.description ?? '').split('\n')[0] ?? '' }), acts: [{ label: t('beleg.undo'), run: () => undo(done.told.revisionId ?? undefined) }] });
  };
  const addProps: AddProps = { onAdd: mayIssue && !state.denied ? () => addContainers() : null, onDenied: () => toasts.show({ text: t('beleg.containers.denied') }) };
  if (lacks !== null && containersAt !== 'table')
    chips.push({
      key: 'containers',
      text: missingWords(t, lacks.count),
      go: () => setContainersOpen((was) => !was),
      opens: { open: containersOpen, ref: containersChip },
      below: (
        <ContainersCard
          missing={lacks}
          open={containersOpen}
          anchor={containersChip}
          phone={phone}
          onClose={(back) => {
            setContainersOpen(false);
            if (back) containersChip.current?.focus();
          }}
          {...addProps}
        />
      ),
    });

  // --- issuing (P4, P5) ----------------------------------------------------------------------------
  const [dayMoved, setDayMoved] = useState<string | null>(null);
  const [issueError, setIssueError] = useState<Err | null>(null);
  // A refusal belongs to the version it was given for.
  useEffect(() => setIssueError(null), [version]);
  const [issueBusy, setIssueBusy] = useState(false);
  // The answer was lost and the document is issued: the reason typed for that press is stored with it.
  const reasonOut = state.entries[REASON]?.text;
  useEffect(() => {
    if (doc !== null && doc.status !== 'draft' && reasonOut !== undefined && press.current?.reason === reasonOut.trim()) store.forget(REASON);
  }, [doc, reasonOut, store]);
  const [nextNumber, setNextNumber] = useState<string | null>(null);
  const press = useRef<{ key: string; version: string; reason?: string; sendTo: string | null } | null>(null);
  /**
   * THE one press of Ausstellen, from the first thing it stores to the answer. The popup is closed by the person, by the
   * way to what is missing, or by the issue, and by nothing else; closing it takes the press back until it books.
   */
  const run = useRef<{ taken: boolean; books: boolean } | null>(null);
  /** Presses that ended: what was read of the customer while one was out was not taken, and is read again. */
  const [presses, setPresses] = useState(0);
  const beginIssue = () => {
    if (run.current !== null) return null;
    const mine = { taken: false, books: false };
    run.current = mine;
    return {
      run: mine,
      end: () => {
        if (run.current === mine) run.current = null;
        setPresses((n) => n + 1);
      },
    };
  };
  const closeIssue = () => {
    if (run.current?.books === true) return false;
    if (run.current !== null) run.current.taken = true;
    setIssue(null);
    return true;
  };
  /** Nothing is issued while something typed is not stored, and a line the words became may still wait for its price. */
  const storedFirst = async (still = sinceNow()): Promise<boolean> => {
    const clean = await store.flush();
    if (!alive.current) return false;
    // Over a slow line the person may be somewhere else by now: what is missing waits in the head for them.
    if (!clean && still()) leadToOpen();
    const waits = clean ? store.get().view?.lines.find((l) => l.priceOpen === true) : undefined;
    if (still()) price(waits);
    return clean && waits === undefined && store.get().view?.document.status === 'draft';
  };
  const openIssue = async (still = sinceNow()): Promise<boolean> => {
    // An answer was lost: whether it was issued is read before a number is named again.
    if (press.current !== null) await store.reload();
    if (!alive.current || left.current) return false;
    if (!(await storedFirst(still))) return false;
    setIssueError(null);
    setDayMoved(null);
    setIssue({ version: `${store.get().view?.document.draftVersion ?? 0}`, day: bookToday(), quiet: !still(), waited: missingNow.current !== null });
    void client.call('list_number_ranges', { workspaceId }).then(({ body }) => {
      if (!isErr(body)) setNextNumber(((body.ranges as { type: string; nextNumber?: string | null }[] | undefined) ?? []).find((r) => r.type === type)?.nextNumber ?? null);
    });
    return true;
  };
  // The popup names the customer's addresses as they stand now, not as they stood when the page was opened.
  const asking = issue !== null;
  const { rereadContact } = book;
  const { reload: redraw } = sheet;
  const unknownCustomer = book.ready && contactId !== null && contact === undefined;
  useEffect(() => {
    if (contactId === null || !(asking || unknownCustomer)) return;
    let on = true;
    const read = () =>
      // A press that is out goes to what it named and stores over what it knew: both stay until its answer.
      void rereadContact(contactId, () => on && run.current === null).then((moved) => {
        if (moved && on) redraw();
      });
    read();
    // Corrected in another window: whoever comes back sees it, like the draft itself.
    const back = () => document.visibilityState !== 'hidden' && read();
    window.addEventListener('focus', back);
    document.addEventListener('visibilitychange', back);
    return () => {
      on = false;
      window.removeEventListener('focus', back);
      document.removeEventListener('visibilitychange', back);
    };
  }, [asking, unknownCustomer, contactId, rereadContact, redraw, presses]);
  if (gaps.length > 0) chips.push({ key: 'payment', text: t('beleg.chip.payment'), tip: <GapWords gaps={gaps} currency={currency} />, go: () => void openIssue() });

  // The address the person types over is the one that stood there when they began, also when another one is read meanwhile.
  const typedOver = useRef(new Map<string, unknown>());
  if (contactId !== null) {
    const typing = Object.keys(state.entries).some((key) => key.startsWith('press:customer') && key.endsWith(`:${contactId}`));
    if (!typing) typedOver.current.delete(contactId);
    else if (!typedOver.current.has(contactId)) typedOver.current.set(contactId, contact?.address ?? null);
  }
  const fixQr: typeof book.fixQr = async (calls, stored, taken) => {
    const bad = await book.fixQr(calls, stored, taken, contactId === null ? undefined : typedOver.current.get(contactId));
    // Said, and the newer one is on screen: the next press is made over that one.
    if (typeof bad?.contactId === 'string') typedOver.current.delete(bad.contactId);
    return bad;
  };

  const missing: { why: string; go: () => void } | null = !mayGo
    ? { why: t(quote ? 'beleg.why.permissionSend' : 'beleg.why.permission'), go: () => undefined }
    : notStored > 0
      ? { why: t('beleg.chip.open', { n: notStored }), go: () => void openIssue() }
    : view === null || lines.length === 0
      ? { why: t('document.editor.reasonNoLines'), go: () => focusField('last') }
      : doc?.contactId === null
        ? { why: t('beleg.chip.customer'), go: () => setCustomerOpen(true) }
        : noPrice.length > 0
          ? { why: t('beleg.chip.price', { n: noPrice.length }), go: () => price(noPrice[0]) }
          : ownStops && ownMissing !== null
          ? { why: ownMissing.text, go: ownMissing.go }
          : posts && fx.kind === 'needs_rate'
            ? { why: t('document.editor.reasonNeedsFxRate', { currency: fx.currency, date: formatDate(fx.date) }), go: () => root.current?.querySelector<HTMLElement>('.beleg-fx a')?.focus() }
            : posts && fx.kind === 'method_not_elected'
              ? { why: t('document.editor.reasonFxMethod', { currency: fx.currency, taxPeriod: fx.taxPeriod }), go: () => root.current?.querySelector<HTMLElement>('.beleg-fx a')?.focus() }
              : null;

  const missingNow = useRef(missing);
  missingNow.current = missing;
  /** What is typed goes first, also before what is missing: it may be just that. */
  const pressMain = async () => {
    const still = sinceNow();
    if (missing === null) return void openIssue(still);
    const clean = !mayIssue || (await store.flush());
    if (!alive.current || !still()) return;
    if (!clean) return leadToOpen();
    // The words of the last line are a line by now, and drawn as one.
    await new Promise((go) => setTimeout(go));
    if (alive.current && still()) missingNow.current?.go();
  };

  const email = typeof contact?.email === 'string' && contact.email.trim() !== '' ? contact.email.trim() : null;
  const doIssue = async (mine: IssueRun, send: boolean, reason?: string) => {
    if (issue === null) return;
    setIssueBusy(true);
    const booked = await bookIt(mine, send, issue, reason);
    if (!booked && alive.current) setIssueBusy(false);
  };
  /** The figures this press was made on; a draft that moved since is shown first. */
  const bookIt = async (mine: IssueRun, send: boolean, asked: { version: string; day: string }, reason?: string): Promise<boolean> => {
    if (!(await storedFirst())) {
      // The way to what is missing: not for a press that was taken back.
      if (alive.current && !mine.taken) closeIssue();
      return false;
    }
    const now = store.get().view?.document;
    if (now === undefined || mine.taken) return false;
    const at = `${now.draftVersion ?? 0}`;
    if (at !== version || ((posts || quote) && figures === null && !sheet.denied)) return false;
    const today = bookToday();
    if (today !== asked.day) {
      // The engine books on today: the figures and the due date on screen were for yesterday.
      setIssue({ ...asked, day: today });
      setDayMoved(today);
      sheet.reload();
      return false;
    }
    setIssue({ ...asked, version: at });
    setIssueError(null);
    issuing.current = true;
    if (run.current !== null) run.current.books = true;
    // One key per press; only a press whose answer was lost is asked again under its own.
    const same = press.current?.version === at && press.current.reason === reason;
    const key = same ? (press.current?.key as string) : idemKey('doc-issue');
    press.current = { key, version: at, reason, sendTo: send && type === 'invoice' ? email : null };
    const common = { workspaceId, expectVersion: now.draftVersion ?? undefined, idempotencyKey: key };
    const { body } = await (type === 'invoice'
      ? client.call('issue_invoice', { ...common, invoiceId: now.id, ...(reason === undefined ? {} : { overrideReason: reason }) })
      : type === 'credit_note'
        ? client.call('issue_credit_note', { ...common, creditNoteId: now.id })
        : quote
          ? client.call('quotes_send', { ...common, quoteId: now.id })
          : client.call('transition_document', { ...common, documentId: now.id, to: 'issued' }));
    if (isErr(body)) {
      if (body.error !== 'transport_error') press.current = null;
      issuing.current = false;
      if (run.current !== null) run.current.books = false;
      if (!alive.current) return false;
      // Issued or deleted elsewhere: the page goes on to it, and says nothing about a draft that is none.
      if (body.error === 'illegal_transition') {
        await store.reload();
        if (!alive.current || store.get().view?.document.status !== 'draft') return false;
      }
      setIssueError(body);
      // Its answer was lost, but a reading has seen it issued meanwhile: the page goes on to it.
      store.tellLeft();
      // Someone changed it since: what is new is on screen, and the person decides again.
      if (body.error === 'draft_changed') await store.reload();
      return false;
    }
    press.current = null;
    // What was typed for this press went with it.
    store.discard();
    let outcome: SendOutcome | null = null;
    if (send && type === 'invoice' && email !== null) {
      // The press on «Ausstellen und senden» is the person's word for it, to the address the popup named. A refused send leaves the invoice issued.
      const sent = await client.call('send_invoice', { workspaceId, invoiceId: now.id, email, confirmed: true, idempotencyKey: idemKey('invoice-send') });
      outcome = isErr(sent.body) ? { kind: 'failed', email, error: sent.body } : { kind: 'sent', email };
    }
    if (!alive.current) return true;
    left.current = true;
    onLeft({ id: now.id, send: outcome, uncoded: type === 'invoice' ? uncodedLinesOf(body) : null, warnings: toldOf(body).warnings, ...(quote ? { quoteSent: { number: (body.document as DocumentDto | undefined)?.number ?? '', transmitted: body.transmitted === true } } : {}) });
    return true;
  };
  const fixNeeds: QrFixNeeds = {
    iban: readiness.consequence.kind === 'no_iban',
    creditorAddress: readiness.consequence.kind !== 'unsupported_currency' && readiness.consequence.kind !== 'qr_iban_chf_only' && readiness.missingCreditorAddress,
    customer: (readiness.consequence.kind === 'qr' || readiness.consequence.kind === 'no_iban') && contact !== undefined && readiness.missingCustomerAddress.length > 0 ? { contactId: contact.id, name: contact.name } : null,
  };
  const fix = type === 'invoice' && contact !== undefined && mayIssue && hasQrFixNeeds(fixNeeds) ? fixNeeds : null;
  // The company's own VAT number: named by the paper, filled in with the press. A Gutschrift says what its invoice said.
  const fixVat = type !== 'credit_note' && mayIssue && maySetUp && book.vatNumber === null && (sheet.sheet?.warnings ?? []).some((w) => w.code === 'vat_number_missing');
  // What the press of Ausstellen would store now; what was typed for it and is not among these holds the issue.
  const places = pressPlaces(fix, type === 'invoice', fixVat).join(' ');
  useEffect(() => store.setPressing(new Set(places.split(' '))), [store, places]);
  // What the popup asks for or lists as a gap of the payment part is not said a second time for the paper.
  const askedFor = new Set([...(gaps.some((g) => g.key === 'invoice.qr.needsCreditorAddress') ? ['supplier_address_missing'] : []), ...(gaps.some((g) => g.key === 'invoice.qr.missingAddress') ? ['recipient_address_missing'] : [])]);
  const totals = sheet.sheet?.totals ?? null;
  const figures = totals === null || sheet.stale || totals.totalMinor === null ? null : { totalMinor: totals.totalMinor, taxMinor: totals.totalMinor - (totals.netMinor ?? totals.totalMinor) };

  // --- the rest of «Mehr» --------------------------------------------------------------------------
  const [menuError, setMenuError] = useState<Err | null>(null);
  const copy = async () => {
    if (doc === null) return;
    if (!(await store.flush())) return leadToOpen();
    const { body } = await client.call('duplicate_document', { workspaceId, documentId: doc.id, idempotencyKey: idemKey('doc-copy') });
    if (isErr(body)) setMenuError(body);
    else navigate(documentHref((body.document as DocumentDto).id, home), { state: { copied: true, warnings: toldOf(body).warnings } });
  };
  /** The file of what is stored: «Entwurf» across every page, nothing on it can be paid. */
  const download = async () => {
    if (doc === null) return;
    if (!(await store.flush())) return leadToOpen();
    const { body } = await client.call('document_sheet', { workspaceId, documentId: doc.id, include: ['pdf'] });
    if (!alive.current) return;
    if (isErr(body)) return setMenuError(body);
    // Sent from somewhere else a moment ago: the page goes on to it, and no «Entwurf» is saved of a paper that is none.
    if (body.draft !== true) return void store.reload();
    const pdf = body.pdf as { base64?: string } | undefined;
    if (typeof pdf?.base64 !== 'string') return setMenuError({ ok: false, error: 'not_available' });
    setMenuError(null);
    saveFile(pdf.base64, 'application/pdf', `${t('beleg.menu.pdfName')}-${t(typeKey(doc.type))}.pdf`);
  };
  const remove = async () => {
    setConfirmDelete(false);
    if (doc === null) return;
    issuing.current = true;
    const { body } = await client.call('transition_document', { workspaceId, documentId: doc.id, to: 'cancelled', idempotencyKey: idemKey('doc-delete') });
    if (isErr(body)) {
      issuing.current = false;
      setMenuError(body);
      store.tellLeft();
    } else {
      left.current = true;
      store.discard();
      navigate(home);
    }
  };
  // The sheet beside the page is drawn anew: the cursor goes back to where it was enlarged from.
  const closeBig = () => {
    setBig(false);
    focusField('sheet');
  };
  const showHistory = () => {
    setHistory(true);
    setSide('history');
    column.setOver(true);
  };
  const empty = view === null || (view.lines.length === 0 && view.parts.length === 0);
  const menu: OverflowMenuItem[] =
    doc === null
      ? []
      : [
          { key: 'copy', label: t('beleg.menu.copy'), glyph: <CopyGlyph size={16} />, onSelect: () => void copy() },
          ...(empty || sheet.denied ? [] : [{ key: 'pdf', label: t('beleg.menu.pdf'), glyph: <DownloadGlyph size={16} />, onSelect: () => void download() }]),
          { key: 'history', label: t('beleg.menu.history'), glyph: <HistoryGlyph size={16} />, onSelect: showHistory },
          ...(mayIssue ? [{ key: 'delete', label: t('beleg.menu.delete'), glyph: <RemoveGlyph size={16} />, danger: true, onSelect: () => setConfirmDelete(true) }] : []),
        ];

  // --- the column (P18, P21) -----------------------------------------------------------------------
  const pages = sheet.sheet?.pages ?? [];
  const beside = wide && widePref !== 'tab' && !phone;
  const sheetBody = pages.length > 0 ? <SheetView pages={pages} stale={sheet.stale} at={pageAt} onPage={setPageAt} mark={open === null ? null : store.idOf(open)} onBig={() => setBig(true)} /> : <Skeleton rows={6} height={48} />;
  const tabs: SideTab[] = [];
  // What is open for the customer and the prepared texts bring their own tabs here, before the sheet.
  if (history && doc !== null) {
    tabs.push({
      key: 'history',
      label: t('beleg.tab.history'),
      card: true,
      body: <HistoryList workspaceId={workspaceId} documentId={doc.id} version={version} locked={state.denied} contactName={(id) => book.contacts.find((c) => c.id === id)?.name} onRestore={(id) => void store.restore(id).then((done) => done.ok && toasts.show({ text: t('beleg.history.restored'), acts: [{ label: t('beleg.undo'), run: () => undo() }] }))} />,
    });
  }
  const showSheet = !empty && !sheet.denied;
  if (showSheet && !beside) tabs.push({ key: 'sheet', label: t('beleg.tab.sheet'), card: false, body: sheetBody });
  const first = columnPref === 'closed' ? null : columnPref === 'last_used' ? (tabs.some((x) => x.key === lastTab) ? (lastTab ?? null) : (tabs[0]?.key ?? 'sheet')) : (tabs[0]?.key ?? 'sheet');
  const at = side === undefined ? first : side;
  const pick = (key: string) => {
    setSide(key);
    if (key !== 'history') void setLastTab(key);
  };
  const hasColumn = !phone && (tabs.length > 0 || (beside && showSheet));
  const columnOpen = hasColumn && column.open;

  const itemOf = useCallback((line: PageLine) => (line.itemId === null ? undefined : (book.items ?? []).find((i) => i.id === line.itemId)), [book.items]);
  const value = useMemo<PageValue>(
    () => ({ draft, view, book, sheet, type, currency, locked: state.denied || (doc !== null && doc.status !== 'draft'), derived, usual, phone, toasts, notes, focusField, lead, itemOf, openOf, act, undo }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store, state, book, sheet, type, currency, derived, usual, phone, toasts, notes, focusField, lead, itemOf, openOf, act],
  );

  // A copy says so once, where the person now is.
  const cameAs = location.state as { copied?: boolean; revised?: boolean; warnings?: EngineWarning[]; fromNumber?: string; clearedByDisposal?: { assetNumber: string; disposalDate: string } } | null;
  useEffect(() => {
    if (cameAs?.copied !== true) return;
    const told = toldOf({ warnings: cameAs.warnings });
    toasts.show({ text: [t('beleg.copied'), ...tellWords(t, told, false, unitName)].join('. ') });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Made by a press on another page: the cursor starts at the name of the new one.
  const made = cameAs?.copied === true || cameAs?.revised === true;
  const ready = !state.loading && book.ready;
  useEffect(() => {
    if (made && ready && (document.activeElement === null || document.activeElement === document.body)) focusField('title');
  }, [made, ready, focusField]);

  if (state.loading || !book.ready) return <div className="beleg-page"><Skeleton rows={6} height={40} /></div>;
  if (state.loadError !== null) return <div className="beleg-page"><ErrorBanner error={state.loadError} onRetry={() => void store.load()} /></div>;

  const phoneAt = phone ? (side === undefined || side === null ? 'doc' : side) : 'doc';
  const phoneTabs = [{ value: 'doc', label: t('beleg.tab.doc') }, ...tabs.map((x) => ({ value: x.key, label: x.label }))];
  const table = <LineTable open={open} onOpen={setOpen} changes={items.changes} onTakeChange={(l) => void takeChange(l)} lacks={lacks !== null && containersAt === 'table' ? { missing: lacks, ...addProps, onAddOne: (itemId) => addContainers([itemId]) } : null} onFollow={(l) => void followLine(l)} onFigures={column.setFigures} />;
  return (
    <PageProvider value={value}>
      <div className="beleg-page" ref={root}>
        {cameAs?.fromNumber !== undefined && <ActionFeedback tone="info" message={t('document.detail.convertedToast', { number: cameAs.fromNumber })} />}
        {cameAs?.clearedByDisposal !== undefined && <ActionFeedback tone="warn" message={t('document.detail.clearedByDisposal', { asset: cameAs.clearedByDisposal.assetNumber, date: formatDate(cameAs.clearedByDisposal.disposalDate) })} />}
        <PageHead
          home={home}
          type={type}
          number={doc?.number ?? null}
          status={doc?.status ?? 'draft'}
          chain={chain}
          chips={chips}
          currency={currency}
          totalMinor={doc === null || empty ? null : totals === null ? null : totals.totalMinor}
          stale={sheet.stale}
          icons={
            <>
            {hasColumn && (
              <Ib ref={column.button} name={t('beleg.side')} aria-pressed={columnOpen} onClick={() => (column.narrow ? column.setOver(!column.open) : setSide(columnOpen ? null : (tabs[0]?.key ?? 'sheet')))}>
                <DockRightGlyph size={16} />
              </Ib>
            )}
            </>
          }
          menu={menu}
          menuLabel={t('beleg.menu.label')}
          gear={<PageViewMenu keys={[...DRAFT_PREFS, ...PAGE_PREFS, ...(containers.on && type === 'invoice' ? ['documents.missing_containers'] : [])]} allHref="/my-settings?area=documents" />}
        >
          <MainAct
            ref={main}
            label={t(quote ? 'beleg.send.act' : 'document.issue.confirm')}
            posts={posts}
            why={missing?.why ?? null}
            busy={issueBusy}
            open={issue !== null}
            onPress={() => {
              if (issue !== null && !closeIssue()) return;
              setContainersOpen(false);
              if (issue === null || missing !== null) void pressMain();
            }}
          />
        </PageHead>
        <RefusedActs draft={draft} more={menuError} onMore={() => setMenuError(null)} />
        {state.offline && (
          <p className="beleg-bad" role="status">
            {t('beleg.offline')}
          </p>
        )}
        {state.slow && !state.offline && (
          <p className="beleg-dim" role="status">
            {t('beleg.slow')}
          </p>
        )}
        <OpenList
          anchor={openChip}
          open={listOpen}
          onClose={(back) => {
            setListOpen(false);
            if (back) (openChip.current ?? main.current)?.focus();
          }}
          onGo={goTo}
          canPress={missing === null}
        />
        {routed && <LeaveGuard store={store} waits={state.offline || state.slow} onStay={leadToOpen} />}
        {sheet.out && !empty && (
          <p className="beleg-bad" role="status">
            {t('beleg.sheet.out')}
          </p>
        )}
        {state.denied && <p className="beleg-dim" role="note">{t('document.denied')}</p>}
        {phone && phoneTabs.length > 1 && <Segmented className="beleg-phone-tabs" label={t('beleg.side')} value={phoneAt} options={phoneTabs} onChange={(v) => (v === 'doc' ? setSide(null) : pick(v))} />}
        {phone && phoneAt !== 'doc' ? (
          <SideColumn tabs={tabs.filter((x) => x.key === phoneAt)} at={phoneAt} onTab={pick} label={t('beleg.side')} />
        ) : big && pages.length > 0 ? (
          <SheetPages pages={pages} onClose={closeBig} />
        ) : (
          // While the invoice is being booked nothing can be typed that it would not hold.
          <div className="beleg-doc" inert={issueBusy}>
            <PageFacts workspaceId={workspaceId} kinds={kinds && doc === null && !state.busy} customerOpen={customerOpen} onCustomerOpen={setCustomerOpen} onFx={setFx} own={ownFields} />
            <div ref={column.frame} className={`beleg-ed${columnOpen && !column.narrow ? ' has-side' : ''}`}>
              {table}
              {columnOpen && (
                <div ref={column.column} style={{ '--beleg-side': `${column.width}px` } as CSSProperties} className={`beleg-sides${column.narrow ? ' is-over' : ''}${beside && showSheet && tabs.length > 0 ? ' is-two' : ''}${beside ? ' is-wide' : ''}`}>
                  {tabs.length > 0 && <SideColumn tabs={tabs} at={at ?? tabs[0]?.key ?? ''} onTab={pick} label={t('beleg.side')} />}
                  {beside && showSheet && (
                    <aside className="beleg-side is-sheet" aria-label={t('beleg.tab.sheet')}>
                      {sheetBody}
                    </aside>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
        <IssuePopup
          open={issue !== null}
          quiet={issue?.quiet === true}
          anchor={main}
          posts={posts}
          creditNote={type === 'credit_note'}
          quote={quote}
          validUntil={quote ? (doc?.validUntil ?? null) : null}
          options={quote && figures !== null ? (totals?.optionsMinor ?? null) : null}
          optionsNet={totals?.optionsNet === true}
          nextNumber={nextNumber}
          already={doc !== null && doc.status !== 'draft' ? doc.number : null}
          currency={currency}
          figures={figures}
          customer={contact?.name ?? null}
          dueDate={posts ? (doc?.dueDate ?? null) : null}
          books={posts && doc !== null && doc.status === 'draft' ? { documentId: doc.id, version } : null}
          pending={figures === null && !sheet.denied}
          waits={missing === null ? null : { why: missing.why, go: () => closeIssue() && void pressMain() }}
          waited={issue?.waited === true}
          containers={lacks === null ? null : { count: lacks.count, stops: lacks.stops, onStopped: () => toasts.show({ text: t('beleg.containers.first') }), ...addProps }}
          out={sheet.out}
          overdue={pastDay(posts ? doc?.dueDate : quote ? doc?.validUntil : null)}
          paper={paperWords(t, sheet.stale ? [] : (sheet.sheet?.warnings ?? []), askedFor)}
          gaps={gaps}
          vat={fixVat ? book.saveVatNumber : null}
          fix={fix !== null && contact !== undefined ? { needs: fix, initial: initialQrFixValues({ creditor: book.creditor, companyName: book.companyName, customerAddress: contact.address }), onSave: fixQr } : null}
          mayLeave={book.mayLeave}
          sendTo={type === 'invoice' && maySend && mayIssue ? email : null}
          changed={issue !== null && (issueError?.error === 'draft_changed' || issue.version !== version)}
          dayMoved={dayMoved}
          busy={issueBusy}
          error={issueError}
          begin={beginIssue}
          onStored={sheet.reload}
          onIssue={doIssue}
          onClose={() => {
            if (closeIssue()) main.current?.focus();
          }}
        />
        {confirmDelete && <ConfirmDialog message={t('document.action.deleteDraftConfirm')} confirmLabel={t('document.action.delete')} onConfirm={() => void remove()} onCancel={() => setConfirmDelete(false)} />}
        <Toast toasts={toasts} />
        {ownFields.toast}
      </div>
    </PageProvider>
  );
}
