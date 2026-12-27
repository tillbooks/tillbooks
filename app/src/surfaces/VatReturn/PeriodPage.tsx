/**
 * Everything on `/mwst` that belongs to ONE filing period: the return, its checks and bookings, the dialogs, the export, the checklist, the
 * settlement and what was said about them (`docs/planning/vat-late-answers-design.md`).
 *
 * A PERIOD IS A MOUNT. `VatReturn` mounts this with the period's label as key, so another period is another instance, and an answer that comes
 * after the person went on finds no state of the next period to write to. What outlives a period (the list, the selection, the
 * amounts beside it) stays in `VatReturn` and is reached only through the callbacks below. An act that ends when its page is gone still
 * counts: it says so with `onLate`, so the list and a page that shows the same period again read anew.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  createPortal,
} from 'react-dom';
import {
  Link,
  useNavigate,
} from 'react-router-dom';

import {
  useClient,
} from '../../lib/client-context';
import {
  periodEntriesHref,
} from '../../lib/addresses';
import {
  takesTyping,
} from '../../lib/typing';
import {
  isErr,
} from '../../lib/client';
import {
  useT,
  formatDate,
} from '../../i18n';
import {
  PHONE,
  useMedia,
} from '../../lib/useMedia';
import {
  backState,
} from '../../components/SurfaceHeader';
import {
  useUndo,
} from '../../components/workspace/useUndo';
import {
  OverflowMenu,
  type OverflowMenuItem,
} from '../../components/OverflowMenu';
import {
  IconButton,
} from '../../components/IconButton';
import {
  Tooltip,
} from '../../components/Tooltip';
import { hasOpenPopup } from '../../components/useFocusTrap';
import { ReceiptWindow } from './ReceiptWindow';
import {
  VOCABULARY,
} from '../../components/icons';
import {
  ErrorBanner,
  Skeleton,
  refusalText,
} from '../../components/states';
import {
  useCan,
  CAP,
} from '../../lib/capabilities';
import {
  downloadCsv,
} from '../../lib/csv';
import {
  usePref,
} from '../../lib/prefs';
import {
  LinkedFiles,
  type LinkedFilesWaiting,
  type RefusedAway,
} from '../Files/LinkedFiles';
import {
  EntryDrawer,
} from '../Journal/EntryDrawer';
import { Abstimmung, Figures } from './Abstimmung';
import {
  DifferenceRows,
} from './DifferenceRows';
import {
  BoxEntryDialog,
} from './EnteredBoxes';
import {
  FormLineTable,
  type DrillActions,
  type DrillEntry,
  type DrillState,
} from './FormLineTable';
import {
  ProblemChips,
  chipsOf,
  type ChipFacts,
  type ChipId,
} from './ProblemChips';
import {
  DueDate,
} from './DueDate';
import {
  PaidMark,
  PaidQuestion,
  type PaidAnswer,
} from './PaidQuestion';
import {
  ReceiptPanel,
  type ReceiptOpen,
} from './ReceiptPanel';
import {
  JourneyLine,
} from './JourneyLine';
import {
  JourneyStrip,
  type JourneyFactsView,
} from './JourneyStrip';
import {
  StateWord,
} from './StateWord';
import {
  useChecklistRun,
} from './useChecklistRun';
import {
  MarkFiledDialog,
} from './MarkFiledDialog';
import {
  RefusalPanel,
} from './Refusal';
import {
  Settlement,
  type SettlementState,
} from './Settlement';
import {
  useVatExport,
  VatExportButton,
  VatExportOutcome,
  type ExportRun,
} from './VatExport';
import {
  ExternalGlyph,
  ListGlyph,
  LockGlyph,
  ChevronGlyph,
} from './glyphs';
import {
  bridgeOf,
  journeyPosition,
  parseVatPeriodChecks,
  parseVatReturn,
  areQuarters,
  periodRange,
  periodTitle,
  refusalOf,
  renderForm,
  statusOf,
  todayIso,
  type EnteredBox,
  type Refusal,
  type VatPeriod,
  type ReductionsLine,
  type VatPeriodChecksView,
  type VatReturnView,
} from './model';
import { figure, money, type Unit } from './money';
import { taxedByFlatRate } from '../../../../src/core/vat/flatRate.js';
import { PageExplain } from '../../components/PageExplain';


const STEP_EXPLAINS = { 1: 'vatStep1', 3: 'vatStep3', 4: 'vatStep4', 5: 'vatStep5', 6: 'vatStep6' } as const;
const RECON_EXPLAINS = { match: 'vatReconMatch', open: 'vatReconOpen', noAccount: 'vatReconNoAccount', notApplicable: 'vatReconNotApplicable' } as const;

/** One drill page (r-all-rows): `vat_period_checks` pages the Ziffer's bookings, «Mehr» loads the next. */
const DRILL_PAGE = 50;

const PAID_SETTLE_MS = 600;

/** The filing of one period: its dialog, whether the answer is on its way, and what it said. */
export interface FilingState {
  open: boolean;
  pending: boolean;
  failed: string | null;
  /** The engine refused to guess the way of the reductions: the dialog asks, even when the checks could not be read. */
  asks: boolean;
}

export const NOT_FILING: FilingState = { open: false, pending: false, failed: null, asks: false };

/** The last word on «Bezahlt?» of one period: whether it is on its way, and whether it was not saved. */
export interface PaidState {
  busy: boolean;
  failed: boolean;
}

export const NOT_PAYING: PaidState = { busy: false, failed: false };

/** A file that did not arrive after its record left the screen. `entryId` null: it was meant for the period itself. */
export interface AwayFile extends RefusedAway {
  entryId: string | null;
}

const AT_REST: LinkedFilesWaiting = { asking: false, refused: false };

export interface PeriodPageProps {
  workspaceId: string;
  /** Null while no period is chosen, or when the list of its year could not be read. */
  period: VatPeriod | null;
  periodsLoading: boolean;
  periodsFailed: boolean;
  periodsRefusal: Refusal | null;
  registrationOpen: boolean;
  currency: Unit;
  /** The unit is on its way: only the figures wait for it. */
  unitWaits: boolean;
  /** The return was read: the company is read again behind it when that was refused. */
  onReturnRead: () => void;
  awayFiles: readonly AwayFile[];
  onAwayFile: (label: string, file: AwayFile) => void;
  onAwayGone: (label: string, gone: (file: AwayFile) => boolean) => void;
  /** Files attached to this period since the list was read. */
  proofAdded: number;
  /** Goes up when the period on screen is chosen again. */
  closing: number;
  /** Goes up when an act of an earlier page of this period ended late. */
  revision: number;
  filing: FilingState;
  onFiling: (label: string, patch: Partial<FilingState>) => void;
  exportRun: ExportRun;
  onExport: (label: string, change: (current: ExportRun) => ExportRun) => void;
  paid: PaidState;
  onPaid: (label: string, patch: Partial<PaidState>) => void;
  /** The period menu: in the card where the list on the left has no room, and by itself while there is no period. */
  picker: ReactNode;
  /** Where the docked panel stands beside the page. */
  dock: HTMLElement | null;
  /** The company's MWST number, for the head of the form. */
  vatNumber: string | null;
  /** Read the list of the year on screen again. */
  onListChanged: () => Promise<void>;
  onRetryList: () => void;
  onLate: (label: string) => void;
  onAmount: (label: string, amountMinor: number) => void;
  onProof: (label: string) => void;
  onPanel: (open: boolean) => void;
}

export function PeriodPage({
  workspaceId, period, periodsLoading, periodsFailed, periodsRefusal, registrationOpen, currency, unitWaits, awayFiles, proofAdded, closing, revision, filing, exportRun, paid,
  picker, dock, vatNumber, onReturnRead, onAwayFile, onAwayGone, onFiling, onExport, onPaid, onListChanged, onRetryList, onLate, onAmount, onProof, onPanel,
}: PeriodPageProps) {
  const t = useT();
  const client = useClient();
  const navigate = useNavigate();
  /**
   * THE PADLOCK (A24, F5 retrofit). The ONE write here, `vat_mark_filed`, is the statutory
   * statement gated on `vat_file` (owner and Treuhänder by default), so its affordance is absent
   * without it. Computing and exporting the return stay: they are reads.
   */
  const canFile = useCan(CAP.vatFile);
  /** False once this page is gone: the person chose another period. */
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const lateLabel = period?.label ?? null;
  const late = useCallback(() => {
    if (lateLabel !== null) onLate(lateLabel);
  }, [lateLabel, onLate]);

  const [view, setView] = useState<VatReturnView | null>(null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  const [expanded, setExpanded] = useState<string | null>(null);
  const [drill, setDrill] = useState<DrillState | null>(null);
  const [openEntryId, setOpenEntryId] = useState<string | null>(null);
  // The MWST-Abrechnung screen of 12.12.2026: the receipt column, the filter, the checks, the amounts.
  const [selectedEntryId, setSelectedEntryId] = useState<string | null>(null);
  /** A booking opened from outside the drill (a Differenz row): the panel shows it while it stays selected. */
  const [pinnedEntry, setPinnedEntry] = useState<DrillEntry | null>(null);
  const [onlyMissing, setOnlyMissing] = useState(false);
  const [receiptNonce, setReceiptNonce] = useState(0);
  /** What the files of the open receipt wait for, and the booking that stays open because of it although it has its receipt. */
  const [waiting, setWaiting] = useState<LinkedFilesWaiting>(AT_REST);
  const waitingNow = useRef(AT_REST);
  const receiptWaits = useCallback((state: LinkedFilesWaiting) => {
    waitingNow.current = state;
    setWaiting(state);
  }, []);
  const [stays, setStays] = useState<{ id: string; at: number } | null>(null);
  const selectedNow = useRef(selectedEntryId);
  selectedNow.current = selectedEntryId;
  const [checks, setChecks] = useState<VatPeriodChecksView | null>(null);
  const [formRowsPref] = usePref<string>('vat.return_form_rows');
  const [stepsPref] = usePref<string>('vat.return_steps');
  const [receiptPref] = usePref<string>('vat.return_receipt_open');
  const [formLookPref] = usePref<string>('vat.return_form_look');
  const [formLabelsPref] = usePref<string>('vat.return_form_labels');
  // D272: the chip whose docked panel is open (Differenz, feed deviations, rounding); the receipt has its own state.
  const [side, setSide] = useState<'diff' | 'round' | 'proof' | null>(null);
  const receiptMode: ReceiptOpen = receiptPref === 'overlay' || receiptPref === 'inline' ? receiptPref : 'panel';

  /** US-A07.17: the dialog that enters a figure, and what the last removal said. */
  const [entering, setEntering] = useState(false);
  const [boxRefused, setBoxRefused] = useState<string | null>(null);
  /** The figure taken out last, for «Rückgängig». */
  const removed = useRef<{ period: string; entry: EnteredBox; key: string } | null>(null);
  const [boxActs, setBoxActs] = useState(0);
  /** The filing dialog and its act: held outside, because the answer can come when the person left the period and is back again. */
  const fileState = useCallback((patch: Partial<FilingState>) => {
    if (lateLabel !== null) onFiling(lateLabel, patch);
  }, [lateLabel, onFiling]);
  // A dialog left behind does not wait for the way back.
  useEffect(() => () => fileState({ open: false }), [fileState]);
  const heldExport = useCallback((change: (current: ExportRun) => ExportRun) => {
    if (lateLabel !== null) onExport(lateLabel, change);
  }, [lateLabel, onExport]);
  // «Nicht gespeichert» was read here: it does not wait for the way back. One that comes later does.
  useEffect(() => () => {
    if (lateLabel !== null) onPaid(lateLabel, { failed: false });
  }, [lateLabel, onPaid]);
  // A38 (D129 leg 2): the settlement panel's posted state, lifted so the strip's sixth step and the
  // panel read one fact. Null until the panel has answered (or when its read refused).
  const [settlementState, setSettlementState] = useState<SettlementState | null>(null);
  const settlementReading = useCallback(() => setSettlementState((s) => (s?.reverse === undefined ? s : { ...s, reverse: undefined })), []);
  const [settleSlot, setSettleSlot] = useState<HTMLElement | null>(null);
  const phone = useMedia(PHONE);
  const canPost = useCan(CAP.post);
  const canCancel = useCan(CAP.cancelBookings) && canPost;
  const canExport = useCan(CAP.export);
  /** The period whose bookings table could not be written; its line shows only over that period. */
  const [tableFailedFor, setTableFailedFor] = useState<string | null>(null);

  /**
   * Request tokens: only the LATEST read of each kind may write its answer. A slow answer for the
   * period (or year) the operator has already left would otherwise land on the one now on screen,
   * and on this surface that means one period's figures under another period's name.
   */
  const returnToken = useRef(0);
  const drillToken = useRef(0);

  // --- the return ------------------------------------------------------------------------------
  /** `quiet`: the figures on screen stay until the new ones are there (a figure entered or taken out, US-A07.17). */
  // The bounds, not the object: a list read again behind another act hands over a new object of the same period, and that is no new return.
  const from = period?.periodStart ?? null;
  const to = period?.periodEnd ?? null;
  const loadReturn = useCallback(async (quiet = false) => {
    const token = (returnToken.current += 1);
    if (from === null || to === null) {
      setLoading(false);
      return;
    }
    if (!quiet) {
      setLoading(true);
      setFailed(false);
      setRefusal(null);
    }
    const { body, status } = await client.call('vat_return', {
      workspaceId,
      periodStart: from,
      periodEnd: to,
    });
    if (token !== returnToken.current) return;
    onReturnRead();
    if (isErr(body)) {
      const known = refusalOf(body, status);
      if (known === null) setFailed(true);
      setRefusal(known);
      setView(null);
      setLoading(false);
      return;
    }
    const parsed = parseVatReturn(body);
    setFailed(parsed === null);
    setRefusal(null);
    setView(parsed);
    setLoading(false);
  }, [client, workspaceId, from, to, onReturnRead]);

  useEffect(() => {
    void loadReturn();
  }, [loadReturn]);

  // --- the checks (r-check-belege, r-check-bank) ---------------------------------------------------
  const checksToken = useRef(0);
  const loadChecks = useCallback(async () => {
    const token = (checksToken.current += 1);
    if (period === null) return;
    const { body } = await client.call('vat_period_checks', { workspaceId, periodStart: period.periodStart, periodEnd: period.periodEnd });
    if (token !== checksToken.current) return;
    setChecks(isErr(body) ? null : parseVatPeriodChecks(body));
  }, [client, workspaceId, period]);

  useEffect(() => {
    void loadChecks();
  }, [loadChecks]);

  // The open return's amount is the list's amount for its period (an ended one), without a second read.
  useEffect(() => {
    if (view === null || period === null || view.periodStart !== period.periodStart || period.periodEnd >= todayIso()) return;
    onAmount(period.label, view.payableMinor - view.creditMinor);
  }, [onAmount, period, view]);

  // --- S3, the drill-down, paged (r-all-rows) ----------------------------------------------------
  const readDrill = useCallback(
    async (code: string, offset: number, missingOnly: boolean) => {
      if (period === null) return null;
      const { body } = await client.call('vat_period_checks', {
        workspaceId,
        periodStart: period.periodStart,
        periodEnd: period.periodEnd,
        code,
        offset,
        limit: DRILL_PAGE,
        withoutReceiptOnly: missingOnly,
      });
      if (isErr(body)) return null;
      return parseVatPeriodChecks(body)?.drill ?? null;
    },
    [client, workspaceId, period],
  );

  const openZiffer = useCallback(
    async (code: string, missingOnly: boolean) => {
      const token = (drillToken.current += 1);
      setExpanded(code);
      setDrill({ loading: true, failed: false, entries: [], total: 0, onlyMissing: missingOnly });
      const page = await readDrill(code, 0, missingOnly);
      // Overtaken by a newer read: `undefined`, distinct from a failed read (`null`) and from an empty page.
      if (token !== drillToken.current) return undefined;
      if (page === null) {
        setDrill({ loading: false, failed: true, entries: [], total: 0, onlyMissing: missingOnly });
        return null;
      }
      setDrill({ loading: false, failed: false, entries: page.rows, total: page.total, onlyMissing: missingOnly, sum: page.sum });
      return page.rows;
    },
    [readDrill],
  );

  const toggleZiffer = useCallback(
    async (code: string) => {
      if (expanded === code) {
        drillToken.current += 1;
        setExpanded(null);
        setDrill(null);
        setSelectedEntryId(null);
        return;
      }
      setSelectedEntryId(null);
      await openZiffer(code, onlyMissing);
    },
    [expanded, onlyMissing, openZiffer],
  );

  const loadMore = useCallback(async () => {
    if (expanded === null || drill === null) return;
    const token = drillToken.current;
    setDrill({ ...drill, loadingMore: true });
    const page = await readDrill(expanded, drill.entries.length, drill.onlyMissing === true);
    if (token !== drillToken.current) return;
    setDrill((cur) =>
      cur === null
        ? cur
        : { ...cur, loadingMore: false, entries: page === null ? cur.entries : [...cur.entries, ...page.rows], total: page?.total ?? cur.total, sum: page?.sum ?? cur.sum },
    );
  }, [drill, expanded, readDrill]);

  const drillActions: DrillActions = {
    selectedId: selectedEntryId,
    onSelect: (entryId) => {
      setSide(null);
      setSelectedEntryId((cur) => (cur === entryId ? null : entryId));
    },
    onMore: () => void loadMore(),
    ...(canFile && period !== null && !period.filed ? { onRemoveEntered: (entry: EnteredBox) => void removeEntered(entry) } : {}),
  };
  const selectedEntry =
    drill?.entries.find((e) => e.id === selectedEntryId) ?? (pinnedEntry !== null && pinnedEntry.id === selectedEntryId ? pinnedEntry : null);

  // --- D272: the bookings without a receipt, in form order -----------------------------------------
  const missingSet = useMemo(() => new Set([...(checks?.withoutReceipt.entryIds ?? []), ...(stays === null ? [] : [stays.id])]), [checks, stays]);
  /**
   * The return as the form draws it: a turnover Ziffer's bookings narrowed to its drill set (`checks.ziffern`), so
   * its count mark, its walk and its drill all read the same bookings. An intersection, so checks of another period
   * can only narrow, never add.
   */
  const formView = useMemo(() => {
    if (view === null || checks === null) return view;
    const sets = checks.ziffern;
    return {
      ...view,
      lines: view.lines.map((l) => {
        const own = sets[l.code];
        if (own === undefined || own.length === l.entryIds.length) return l;
        const keep = new Set(own);
        return { ...l, entryIds: l.entryIds.filter((id) => keep.has(id)) };
      }),
    };
  }, [view, checks]);
  /**
   * The Ziffern with a booking missing its receipt, in the order the form draws them. ONE BOOKING IS WALKED ONCE
   * (round 4): a booking two Ziffern carry (the Bezugsteuer in 383 and in 400) belongs to the first, so `ids` holds
   * only the bookings no earlier Ziffer has, and the counts add up to the engine's deduped `withoutReceipt.count`.
   */
  const missingCodes = useMemo(() => {
    if (formView === null || missingSet.size === 0) return [] as { code: string; count: number; ids: ReadonlySet<string> }[];
    const order = renderForm(formView).flatMap((sec) => [...sec.rows, ...sec.subRows]);
    const out: { code: string; count: number; ids: ReadonlySet<string> }[] = [];
    const walked = new Set<string>();
    for (const row of order) {
      // Never a total: Ziffer 200 and the declared sums repeat bookings their detail lines already carry.
      if (row.legacy === true || row.declared === true || row.code === '200' || out.some((o) => o.code === row.code)) continue;
      const ids = new Set(row.entryIds.filter((id) => missingSet.has(id) && !walked.has(id)));
      for (const id of ids) walked.add(id);
      if (ids.size > 0) out.push({ code: row.code, count: ids.size, ids });
    }
    return out;
  }, [formView, missingSet]);

  /** A Ziffer's own bookings in the walk: with the chip on, only those no earlier Ziffer already walked. */
  const ownRows = useCallback(
    <T extends { id: string }>(code: string | null, rows: readonly T[]): T[] => {
      if (!onlyMissing) return [...rows];
      const own = missingCodes.find((m) => m.code === code)?.ids;
      return own === undefined ? [] : rows.filter((r) => own.has(r.id));
    },
    [missingCodes, onlyMissing],
  );
  const walkRows = useMemo(() => (drill === null ? [] : ownRows(expanded, drill.entries)), [drill, expanded, ownRows]);

  /** The booking's place in the walk: the Ziffer's list, or (with the chip on) every booking without a receipt. */
  const place = useMemo(() => {
    if (drill === null || selectedEntryId === null) return null;
    const at = walkRows.findIndex((e) => e.id === selectedEntryId);
    if (at < 0) return null;
    if (!onlyMissing) return { index: at, total: drill.total };
    let before = 0;
    for (const m of missingCodes) {
      if (m.code === expanded) break;
      before += m.count;
    }
    // The same deduped set as the chip: the engine's count, never a per-Ziffer sum that counts a booking twice.
    return { index: before + at, total: checks?.withoutReceipt.count ?? missingCodes.reduce((a, m) => a + m.count, 0) };
  }, [checks, drill, expanded, missingCodes, onlyMissing, selectedEntryId, walkRows]);

  /** Opens a Ziffer's bookings without a receipt and selects its first (or, walking back, its last) own one. */
  const openMissingIn = useCallback(
    async (code: string, last = false) => {
      const rows = await openZiffer(code, true);
      // A newer read owns the drill: nothing to select here, and the caller must not walk on past it.
      if (rows === undefined) return true;
      const own = rows === null ? [] : ownRows(code, rows);
      if (own.length === 0) return false;
      setSelectedEntryId(own[last ? own.length - 1 : 0]!.id);
      return true;
    },
    [openZiffer, ownRows],
  );

  /**
   * One step in the walk (the panel's arrows, the arrow keys): the next booking in the open Ziffer, and with the
   * «ohne Beleg» chip on, across Ziffern in form order ("1 von 6" counts all of them).
   */
  const walk = useCallback(
    (dir: 1 | -1) => {
      if (drill === null || selectedEntryId === null) return;
      const at = walkRows.findIndex((e) => e.id === selectedEntryId);
      const next = at < 0 ? undefined : walkRows[at + dir];
      if (next !== undefined) {
        setSelectedEntryId(next.id);
        // In the window the focus stays inside it.
        if (receiptMode !== 'overlay') drillRow(next.id)?.focus();
        return;
      }
      if (!onlyMissing) return;
      const here = missingCodes.findIndex((m) => m.code === expanded);
      const target = missingCodes[here + dir];
      if (target !== undefined) void openMissingIn(target.code, dir === -1);
    },
    [drill, expanded, missingCodes, onlyMissing, openMissingIn, receiptMode, selectedEntryId, walkRows],
  );

  /** The booking whose receipt was closed, while the focus still has to go back to it. */
  const backTo = useRef<string | null>(null);
  const closeReceipt = useCallback(() => {
    const inside = document.activeElement?.closest('.vr-receipt, .vr-receipt-window') != null;
    if (receiptMode === 'overlay' || inside) backTo.current = selectedNow.current;
    setSelectedEntryId(null);
  }, [receiptMode]);
  // After the window's own return, which goes to the booking it was opened from and not to the one shown last.
  useEffect(() => {
    const id = backTo.current;
    if (selectedEntryId !== null || id === null) return;
    backTo.current = null;
    const target = drillRow(id) ?? document.querySelector<HTMLElement>('.vr-drill[aria-expanded="true"]') ?? document.querySelector<HTMLElement>('.vr-chip[data-chip="diff"]');
    target?.focus({ preventScroll: true });
  }, [selectedEntryId]);

  // r-keys: the arrow keys walk the bookings while the receipt is open; Escape closes it. Neither while a layer lies over it.
  useEffect(() => {
    if (selectedEntryId === null && side === null) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || typesIn(event.target) || coveredByLayer()) return;
      if (event.key === 'Escape') {
        // A chip's panel says «Esc: schliessen» too, and hands the focus back to its chip.
        if (selectedEntryId === null) {
          event.preventDefault();
          setSide(null);
          window.requestAnimationFrame(() => document.querySelector<HTMLElement>(side === 'proof' ? '.vr-proof, .vr-proof--none' : `.vr-chip[data-chip="${side ?? ''}"]`)?.focus({ preventScroll: true }));
          return;
        }
        // The window closes by its own trap.
        if (receiptMode === 'overlay') return;
        event.preventDefault();
        closeReceipt();
        return;
      }
      if (drill === null || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
      event.preventDefault();
      walk(event.key === 'ArrowDown' ? 1 : -1);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [closeReceipt, drill, receiptMode, selectedEntryId, side, walk]);

  /**
   * A file was attached (the existing attachment upload of Bank and Journal, `LinkedFiles`): the checks recount at
   * once, so the chip and the Ziffer's clip update. With the chip on, the booking leaves the list and the next one
   * without a receipt is selected; at zero the chip goes and the form is whole again.
   *
   * Only while that booking is still the open one: closed or walked on, a late answer opens nothing. And only when no
   * question about a file of it is open and no refusal stands to be read (`stays`).
   */
  const clearMissing = useCallback(() => {
    drillToken.current += 1;
    setOnlyMissing(false);
    setExpanded(null);
    setDrill(null);
    setSelectedEntryId(null);
  }, []);
  const homeless = useRef<HTMLElement | null>(null);
  const keepHome = useRef(false);
  /** The booking leaves the list; a focus on its row goes to the row that takes its place, else to the open Ziffer. */
  const dropRow = useCallback((id: string) => {
    const row = drillRow(id);
    const rows = [...document.querySelectorAll<HTMLElement>('.vr-drill-entry[data-entry]')];
    const near = row !== null && row === document.activeElement ? (rows[rows.indexOf(row) + 1] ?? rows[rows.indexOf(row) - 1]) : undefined;
    const held = row !== null && row === document.activeElement;
    setDrill((cur) => without(cur, id));
    if (!held) return;
    homeless.current = near ?? null;
    keepHome.current = true;
    const done = () => {
      keepHome.current = false;
      window.removeEventListener('keydown', done, true);
      window.removeEventListener('pointerdown', done, true);
    };
    window.addEventListener('keydown', done, true);
    window.addEventListener('pointerdown', done, true);
  }, []);
  // Until the person's next key or press: the row that took the place, or its whole Ziffer, can leave with the next read.
  useEffect(() => {
    if (!keepHome.current || document.activeElement !== document.body) return;
    (homeless.current?.isConnected ? homeless.current : document.querySelector<HTMLElement>('.vr-drill[aria-expanded="true"], .vr-drill, .vr-chip'))?.focus({ preventScroll: true });
  });
  const moveOn = async (id: string, at: number) => {
    if (expanded === null) return;
    const code = expanded;
    const rows = await openZiffer(code, true);
    // Overtaken: a newer read owns the drill, or the person closed the receipt or went on.
    if (rows === undefined || selectedNow.current !== id) return;
    const own = rows === null ? [] : ownRows(code, rows).filter((r) => r.id !== id);
    if (own.length > 0) {
      setSelectedEntryId(own[Math.min(at, own.length - 1)]!.id);
      return;
    }
    const here = missingCodes.findIndex((m) => m.code === code);
    for (const m of missingCodes.slice(here + 1)) {
      if (await openMissingIn(m.code)) return;
      if (selectedNow.current !== id) return;
    }
    clearMissing();
  };
  const arrive = (id: string) => {
    if (drill === null) return;
    setDrill((cur) => (cur === null ? cur : { ...cur, entries: cur.entries.map((e) => (e.id === id ? { ...e, receiptCount: (e.receiptCount ?? 0) + 1, needsReceipt: false } : e)) }));
    if (!onlyMissing) return;
    const at = Math.max(0, walkRows.findIndex((e) => e.id === id));
    if (selectedEntryId !== id) dropRow(id);
    else if (waitingNow.current.asking || waitingNow.current.refused) setStays({ id, at });
    else void moveOn(id, at);
  };
  const latest = useRef({ arrive, moveOn });
  latest.current = { arrive, moveOn };
  useEffect(() => {
    if (stays === null) return;
    if (selectedEntryId === stays.id && (waiting.asking || waiting.refused)) return;
    setStays(null);
    if (selectedEntryId === stays.id) void latest.current.moveOn(stays.id, stays.at);
    else dropRow(stays.id);
  }, [dropRow, selectedEntryId, stays, waiting]);
  // The last booking got its receipt after its panel was closed: nothing is left to filter.
  const noneMissing = onlyMissing && selectedEntryId === null && stays === null && checks?.withoutReceipt.count === 0;
  useEffect(() => {
    if (noneMissing) clearMissing();
  }, [clearMissing, noneMissing]);

  const receiptChanged = useCallback((entryId: string) => {
    if (lateLabel !== null) onAwayGone(lateLabel, (file) => file.entryId === entryId);
    if (!alive.current) return late();
    setReceiptNonce((n) => n + 1);
    void loadChecks();
    latest.current.arrive(entryId);
  }, [late, lateLabel, loadChecks, onAwayGone]);

  /** Where each chip ends: the place its problem is fixed (D272, frame §11.3). */
  const onChip = useCallback(
    (id: ChipId) => {
      if (id === 'bank') {
        if (period === null) return;
        const q = new URLSearchParams({ tab: 'open', from: period.periodStart, to: period.periodEnd });
        navigate(`/bank?${q.toString()}`, { state: backState(`/mwst?period=${encodeURIComponent(period.label)}`, `MWST ${periodTitle(period.label)}`) });
        return;
      }
      // The feed's deviations are resolved in the Umsatz review (A42/A43: book, ignore, handled outside), not here.
      if (id === 'feed') {
        if (period === null) return;
        const q = new URLSearchParams({ from: period.periodStart, to: period.periodEnd });
        navigate(`/umsatz?${q.toString()}`, { state: backState(`/mwst?period=${encodeURIComponent(period.label)}`, `MWST ${periodTitle(period.label)}`) });
        return;
      }
      if (id === 'miss') {
        setSide(null);
        if (onlyMissing) {
          drillToken.current += 1;
          setOnlyMissing(false);
          setExpanded(null);
          setDrill(null);
          setSelectedEntryId(null);
          return;
        }
        setOnlyMissing(true);
        const first = missingCodes[0];
        if (first !== undefined) void openMissingIn(first.code);
        return;
      }
      setSelectedEntryId(null);
      setSide((cur) => (cur === id ? null : id));
    },
    [missingCodes, navigate, onlyMissing, openMissingIn, period],
  );

  // --- filing ----------------------------------------------------------------------------------
  const confirmFiling = useCallback(async (reductionsLine: ReductionsLine | null) => {
    if (period === null) return;
    const { label } = period;
    fileState({ pending: true, failed: null });
    const { body } = await client.call('vat_mark_filed', {
      workspaceId,
      period: label,
      // Stated only when TILL asked (A07 §15); else the engine keeps the way it knows.
      ...(reductionsLine === null ? {} : { reductionsLine }),
      // Derived from the period, so a replay from a second window is the same key and the engine
      // collapses it to the existing lock rather than minting a second one. A stated way is part of it: the same key
      // with another way would be refused, where the engine answers the lock that stands.
      idempotencyKey: `vat_filed:${workspaceId}:${label}${reductionsLine === null ? '' : `:${reductionsLine}`}`,
    });
    fileState({ pending: false });
    if (isErr(body)) {
      // The engine cannot tell which way the sent file showed the reductions: the dialog asks, whatever the checks said.
      if (body.error === 'reductions_line_needed') fileState({ asks: true });
      fileState({ failed: refusalText(t, body, { keys: { reductions_line_needed: 'errors.reductions_line_needed' }, fallback: 'vat.return.markFiledFailed' }) });
      return;
    }
    // Another window filed it meanwhile and the seal keeps that way: the answer given here did not count, so it is said (critic W2).
    const kept = (body as { reductionsLine?: unknown }).reductionsLine;
    if (reductionsLine !== null && kept !== undefined && kept !== reductionsLine) fileState({ failed: t('vat.return.reductionsKept', { way: t(`vat.return.reductionsWay.${String(kept)}`) }) });
    else fileState({ open: false });
    if (!alive.current) return late();
    await onListChanged();
    if (alive.current) await loadReturn();
  }, [client, fileState, late, loadReturn, onListChanged, period, t, workspaceId]);

  // Owner, 23.12.2026: «Yes, one click». A person says it, on a filed period in the card (his pick C), on any ended one in the menu.
  // Each answer can be taken back: the engine withdraws that statement, for every period it was said for.
  // Only the answer the line still names, and never while another one is on its way.
  const said = useRef<{ statementId: string; words: string; others: string[] } | null>(null);
  const paidOnWay = useRef(false);
  const [paidSettling, setPaidSettling] = useState(false);
  const sendPaid = useCallback(async (label: string, others: string[], input: Record<string, unknown>, idempotencyKey: string): Promise<Record<string, unknown> | null> => {
    paidOnWay.current = true;
    // One answer can speak for older periods too: none of them takes another while it is on its way.
    const all = [label, ...others];
    for (const each of all) onPaid(each, { busy: true });
    try {
      const { body } = await client.call('vat_mark_paid', { workspaceId, period: label, ...input, idempotencyKey });
      onPaid(label, { failed: isErr(body) });
      await onListChanged();
      return isErr(body) ? null : (body as Record<string, unknown>);
    } finally {
      paidOnWay.current = false;
      for (const each of all) onPaid(each, { busy: false });
    }
  }, [client, onListChanged, onPaid, workspaceId]);
  const takeBackPaid = useRef(() => undefined as void);
  const { say: sayPaid, hush: hushPaid, line: paidLine } = useUndo({
    whileShown: true,
    canUndo: () => said.current !== null && !paidOnWay.current,
    undo: () => takeBackPaid.current(),
  });
  takeBackPaid.current = () => {
    const last = said.current;
    if (last === null || period === null) return;
    // One key per answer: a second try after a lost reply is the same request.
    void sendPaid(period.label, last.others, { takeBack: last.statementId }, `vat_paid:back:${last.statementId}`).then((done) => {
      if (said.current !== last) return;
      if (done !== null) said.current = null;
      else sayPaid(last.words, true);
    });
  };
  const markPaid = useCallback(async (which: PaidAnswer | 'back') => {
    if (period === null || period.payment === null || paidOnWay.current || paid.busy) return;
    said.current = null;
    hushPaid();
    // One act, one way back: Ctrl or Cmd Z never takes a removed figure back along with this answer.
    removed.current = null;
    undo.hush();
    const older = which === 'paid_and_older' ? period.payment.olderUnmarked : [];
    const done = await sendPaid(period.label, older, { paid: which !== 'back', ...(older.length > 0 ? { older } : {}) }, `vat_paid:${period.label}:${crypto.randomUUID()}`);
    if (done === null) return;
    const all = [...(Array.isArray(done.older) ? done.older.filter((l): l is string => typeof l === 'string') : []), period.label];
    const range = periodRange(all);
    const words =
      // A mark of another period that spoke for this one: that is the one taken back.
      which === 'back' ? t('vat.return.paidAsk.saidBack', { period: (all.length > 1 ? all.slice(0, -1) : all).map(periodTitle).join(', ') })
      : all.length < 3 ? t('vat.return.paidAsk.saidPaid', { period: all.map(periodTitle).join(', ') })
      : t('vat.return.paidAsk.saidPaid', { period: range !== null ? t('vat.return.paidAsk.range', range) : t(areQuarters(all) ? 'vat.return.paidAsk.countQuarters' : 'vat.return.paidAsk.count', { count: all.length }) });
    // Taking a word back has no way back but saying it again.
    const here = which !== 'back' && typeof done.statementId === 'string';
    if (here) said.current = { statementId: done.statementId as string, words, others: all.slice(0, -1) };
    // The row goes and the card moves up: for a moment a second tap must not land on what slid under the finger.
    setPaidSettling(true);
    window.setTimeout(() => setPaidSettling(false), PAID_SETTLE_MS);
    sayPaid(words, here);
  }, [hushPaid, paid.busy, period, sayPaid, sendPaid, t]);
  const asksInCard = canFile && period?.payment?.asks === true;

  // A failed write belongs to the attempt that failed: a dialog opened afresh starts clean, so
  // "Die Periode konnte nicht gesperrt werden" never greets a period nobody has tried to file yet.
  const openFiling = useCallback(() => {
    fileState({ open: true, failed: null, asks: false });
  }, [fileState]);

  // --- S7, the export ---------------------------------------------------------------------------
  // Called unconditionally, with the empty string standing in until a workspace and a period exist:
  // the BUTTON is what is conditional, and it renders only once the return has computed.
  // G22 (D127): the checklist run behind this period, for the strip's "exportiert am" / "bestätigt am"
  // and for completing the export item after a successful export.
  const canManageChecklists = useCan(CAP.manageChecklists);
  const checklist = useChecklistRun(workspaceId, period?.periodStart ?? null, canManageChecklists);
  const { completeExport } = checklist;
  // The recorded export decides whether the filing has to ask, so the checks are read again behind it.
  const afterExport = useCallback(async () => {
    await completeExport();
    if (alive.current) await loadChecks();
    else late();
  }, [completeExport, late, loadChecks]);
  const exportState = useVatExport({
    workspaceId,
    periodStart: period?.periodStart ?? '',
    periodEnd: period?.periodEnd ?? '',
    held: exportRun,
    onHeld: heldExport,
    onExported: afterExport,
  });

  // A new run forgets the last cross-check, so its panel closes here and does not come back by itself.
  const runExport = () => {
    setSide((current) => (current === 'round' ? null : current));
    void exportState.run();
  };

  const downloadBookings = async () => {
    if (period === null) return;
    setTableFailedFor(null);
    const { body } = await client.call('vat_bookings_export', { workspaceId, periodStart: period.periodStart, periodEnd: period.periodEnd });
    const file = body as { filename?: unknown; csv?: unknown };
    if (isErr(body) || typeof file.filename !== 'string' || typeof file.csv !== 'string') {
      setTableFailedFor(period.label);
      return;
    }
    downloadCsv(file.filename, file.csv);
  };

  /**
   * The figures changed under the page: read them again in place, with the checks, and let the settlement read its own.
   * A file exported before is not this return any more, so the journey goes back to the export (the checklist's own
   * evidence reads stale by its hash).
   */
  const readAgain = async () => {
    await Promise.all([loadReturn(true), loadChecks(), checklist.reload()]);
    setBoxActs((n) => n + 1);
  };
  const afterBoxAct = async () => {
    exportState.forget();
    if (!alive.current) {
      late();
      return false;
    }
    await readAgain();
    return true;
  };

  /** Take an entered figure out again. The key is the figure's own: it goes once, however often the click is sent. */
  const removeEntered = async (shown: EnteredBox) => {
    if (period === null) return;
    // The form signs 415 and 420; what goes back in is the figure as it was entered.
    const entry = [...(view?.entered ?? []), ...(shownRefusal?.entered ?? [])].find((e) => e.id === shown.id) ?? shown;
    setBoxRefused(null);
    const { body } = await client.call('vat_box_remove', { workspaceId, id: entry.id, idempotencyKey: `vat_box_remove:${entry.id}` });
    if (isErr(body)) {
      setBoxRefused(refusalText(t, body, { own: 'vat.return.box.error', fallback: 'vat.return.box.error.failed' }));
      return;
    }
    said.current = null;
    hushPaid();
    removed.current = boxes.includes(entry.code) ? { period: period.label, entry, key: `vat_box_undo:${entry.id}` } : null;
    const here = await afterBoxAct();
    undo.say(t('vat.return.box.removed', { ziffer: entry.code, note: entry.note, amount: money(shown.amountMinor, currency) }), removed.current !== null);
    if (!here) return;
    // The pressed icon is gone: the next one of the Ziffer takes the focus, else the menu that enters a figure.
    window.requestAnimationFrame(() => {
      const next = document.querySelector<HTMLElement>(`.vr-entered[data-ziffer="${entry.code}"] button`) ?? document.querySelector<HTMLElement>('.vr-more button, button.vr-more');
      next?.focus({ preventScroll: true });
    });
  };
  const putBack = async () => {
    const last = removed.current;
    if (last === null) return;
    removed.current = null;
    const { body } = await client.call('vat_box_add', { workspaceId, period: last.period, code: last.entry.code, amountMinor: last.entry.amountMinor, note: last.entry.note, idempotencyKey: last.key });
    if (isErr(body)) setBoxRefused(refusalText(t, body, { own: 'vat.return.box.error', fallback: 'vat.return.box.error.failed' }));
    else await afterBoxAct();
  };
  const undo = useUndo({ canUndo: () => removed.current !== null && removed.current.period === period?.label, undo: () => void putBack() });

  // The same period chosen again: the form stands whole, without its open list and panels.
  const again = useRef(closing);
  useEffect(() => {
    if (again.current === closing) return;
    again.current = closing;
    drillToken.current += 1;
    setExpanded(null);
    setDrill(null);
    setSelectedEntryId(null);
    setSide(null);
    setOnlyMissing(false);
    setEntering(false);
    setBoxRefused(null);
    if (lateLabel !== null) onPaid(lateLabel, { failed: false });
  }, [closing, lateLabel, onPaid]);

  // An act of an earlier page of this period ended while this one was already reading.
  const read = useRef(revision);
  useEffect(() => {
    if (read.current === revision) return;
    read.current = revision;
    void readAgain();
  });

  const bridge = view === null ? null : bridgeOf(view);
  const status = period === null ? null : statusOf(period, todayIso());
  const filed = status === 'filed';

  /**
   * THE HEAD CARD CARRIES THE ONE NEXT ACT IN WORDS (the page approved on 12.12.2026): the export, then the way to the
   * ePortal with «Als eingereicht markieren» beside it, then the filing alone, then the settlement (`Settlement`).
   *
   * FILING WITHOUT A TILL EXPORT IS LEGITIMATE, SO IT STAYS REACHABLE. `markVatPeriodFiled` checks no
   * export at all: it applies A03's `vat_filed` hard lock month by month, and nothing in the engine
   * ties it to `vat_export_ech0217`. That is right, because the export's own `byHand` refusals send the
   * filer to the ePortal by hand (a Ziffer eCH-0217 v2.0.0 has no field for, three or more
   * Saldosteuersätze, a non-CHF book), and a period can be filed on the portal from the paper form
   * whatever TILL did. So before step 4 the very same action, the same dialog and the same verb, sits
   * one level down in «⋯», and from step 4 on it is a button. Never both: one action, one place. A running period offers
   * it nowhere, and its next act stays the export: nobody files a period that has not ended.
   */
  const exportedForPeriod = exportState.exported || (checklist.run?.exportedAt ?? null) !== null;
  const attestedForPeriod = (checklist.run?.attestedAt ?? null) !== null;
  const offerFiling = !loading && !filed && view !== null && canFile && status !== 'open';
  const position = journeyPosition({ computed: view !== null, exported: exportedForPeriod, attested: attestedForPeriod, marked: filed, settlement: settlementState });
  const running = status === 'open';
  const act = running && position.step !== null ? 3 : position.step;
  const filingDirect = offerFiling && (act === 4 || act === 5);
  // US-A07.14: the bookings behind the form as one file, for as long as there is a form. Filing joins it before step 4.
  const boxes = canFile && period !== null ? period.boxes : [];
  // Only ever ONE of these is set. The two reads are sequential and the second cannot start until
  // the first named a period, so the return's own refusal is preferred purely for reading order.
  const shownRefusal = refusal ?? periodsRefusal;
  const moreItems: OverflowMenuItem[] = [
    // US-A07.17: only where the company enters figures itself (`vat.entered_boxes`) and the period is open.
    ...(view !== null && boxes.length > 0
      ? [{ key: 'enterBox', label: t('vat.return.box.act'), glyph: <VOCABULARY.add.glyph size={16} />, onSelect: () => { setBoxRefused(null); setEntering(true); } }]
      : []),
    ...(view !== null && period !== null && canExport
      ? [{ key: 'bookingsTable', label: t('vat.return.bookingsTable'), glyph: <VOCABULARY.download.glyph size={16} />, onSelect: () => void downloadBookings() }]
      : []),
    ...(offerFiling && !filingDirect ? [{ key: 'markFiled', label: t('vat.return.markFiled'), glyph: <LockGlyph size={16} />, onSelect: openFiling }] : []),
    ...(canFile && period?.payment?.canMark === true
      ? [...(period.payment.marked || period.payment.saidFor.length > 0
          ? [{ key: 'markUnpaid', label: t('vat.return.markUnpaid'), glyph: <VOCABULARY.undo.glyph size={16} />, onSelect: () => void markPaid('back') }]
          : []), ...(period.payment.marked ? [] : [{ key: 'markPaid', label: t('vat.return.markPaid'), glyph: <VOCABULARY.done.glyph size={16} />, onSelect: () => void markPaid('paid') }])]
      : []),
      ...(checklist.run !== null
      ? [{ key: 'checklist', label: t('vat.return.openChecklist'), glyph: <ListGlyph size={16} />, onSelect: () => navigate(`/abschluss?run=${encodeURIComponent(checklist.run?.runId ?? '')}`) }]
      : []),
    // A return TILL cannot compute has no steps on screen, and its filer still has to file: the way to the ePortal stays.
    ...(period !== null && !filed && shownRefusal !== null
      ? [{ key: 'portal', label: t('vat.return.steps.portal'), glyph: <ExternalGlyph size={16} />, onSelect: () => void window.open(t('vat.return.journey.portalUrl'), '_blank', 'noopener,noreferrer') }]
      : []),
    ...(view !== null
      ? [{ key: 'journal', label: t('vat.return.openJournal'), glyph: <VOCABULARY.open.glyph size={16} />, onSelect: () => navigate(periodEntriesHref({ from: view.periodStart, to: view.periodEnd })) }]
      : []),
    ...(settlementState?.reverse !== undefined
      ? [{ key: 'reverseSettlement', label: t('vat.settlement.reverse'), onSelect: settlementState.reverse, danger: true, disabled: !canCancel }]
      : []),
  ];
  const sections = formView === null ? [] : renderForm(formView);

  // D272: the problems the chips draw, each only when it exists.
  const feed = view?.settlement ?? null;
  const chipFacts: ChipFacts = {
    missing: checks?.withoutReceipt.count ?? 0,
    bookings: checks?.bookings ?? 0,
    openBankLines: checks?.openBankLines ?? 0,
    differenceMinor: bridge !== null && bridge.kind === 'open' ? bridge.unexplainedMinor : 0,
    feedDeviations: feed === null ? 0 : feed.missingCount + feed.doubleCount + feed.amendedCount + feed.overrideCheckCount,
    roundingMinor: exportState.crossCheck?.differenceMinor ?? null,
  };
  // The «Rundung» panel needs a cross-check to show.
  const proofCount = period === null ? 0 : period.fileCount + proofAdded;
  const shownSide = side === 'round' && !exportState.crossCheck?.differenceMinor ? null : side;
  const pressedChip: ChipId | null = onlyMissing ? 'miss' : shownSide === 'proof' ? null : shownSide;
  // The docked panel (the receipt as a panel, or a chip's panel) keeps the form on screen beside it.
  const inDrill = drill?.entries.some((e) => e.id === selectedEntryId) === true;
  const panelOpen = shownSide !== null || (selectedEntry !== null && receiptMode === 'panel');

  useLayoutEffect(() => {
    onPanel(panelOpen);
    return () => onPanel(false);
  }, [onPanel, panelOpen]);
  const net = view === null ? 0 : view.payableMinor - view.creditMinor;
  const facts: JourneyFactsView = {
    step: position.step,
    total: position.total,
    computed: view !== null,
    saldo: taxedByFlatRate(view?.method),
    filedOn: period?.filedOn ?? null,
    checked: bridge !== null && (bridge.kind === 'match' || bridge.kind === 'notApplicable'),
    open: bridge !== null && bridge.kind === 'open' ? figure(bridge.unexplainedMinor) : null,
    exported: exportedForPeriod,
    marked: filed,
    running,
    run: checklist.run,
    settlement: settlementState,
    onOpenEntry: setOpenEntryId,
  };
  const stateHint = period === null ? '' : filed
    ? `${t('vat.return.filedBanner', { period: periodTitle(period.label) })} ${t('vat.return.filedRecomputed')} ${t('vat.return.filedCorrection')}`
    : t(`vat.return.period.hint.${running ? 'open' : 'ready'}`, { date: formatDate(period.periodEnd) });

  const acts = (
    <div className="vr-acts">
      {act === 3 && view !== null && <VatExportButton working={exportState.working} onRun={runExport} />}
      {act === 4 && (
        <a className="btn vr-act vr-act--ink" href={t('vat.return.journey.portalUrl')} target="_blank" rel="noreferrer noopener">
          <ExternalGlyph size={16} />
          {t('vat.return.journey.portal')}
        </a>
      )}
      {/* Never the filled button (owner decision W3): this applies an irreversible A03 hard lock. */}
      {filingDirect && (
        <button type="button" className="btn btn--secondary vr-act" onClick={openFiling}>
          <LockGlyph size={16} />
          {t('vat.return.markFiled')}
        </button>
      )}
      <span className="vr-act-slot" ref={setSettleSlot} />
      {act !== 3 && view !== null && <VatExportButton small again={exportedForPeriod} working={exportState.working} onRun={runExport} />}
      {moreItems.length > 0 && <OverflowMenu className="vr-more" label={t('vat.return.markFiledMore')} items={moreItems} />}
    </div>
  );

  const receipt = selectedEntry === null ? null : (
    <ReceiptPanel
      key={selectedEntry.id}
      workspaceId={workspaceId}
      entry={selectedEntry}
      mode={receiptMode}
      reloadKey={receiptNonce}
      onChanged={() => receiptChanged(selectedEntry.id)}
      onWaiting={receiptWaits}
      onRefusedAway={(file) => {
        if (lateLabel !== null) onAwayFile(lateLabel, { ...file, entryId: selectedEntry.id });
      }}
      onOpenEntry={(entryId) => setOpenEntryId(entryId)}
      onClose={closeReceipt}
      ziffer={expanded}
      currency={currency}
      position={place}
      onWalk={walk}
    />
  );

  return (
    <>
      {paidLine}
      {paid.failed && (
        <p className="vr-dialog-error" role="alert">
          {t('vat.return.markPaidFailed')}
        </p>
      )}
      {/* The outcome renders in the body rather than under the toolbar: a refusal that names an ESTV
          Ziffer and a next step needs the full measure to be read, not a right-aligned column. */}
      <VatExportOutcome
        refusal={exportState.refusal}
        onReload={() => void loadReturn()}
        onInvestigate={(code) => void toggleZiffer(code)}
        onRetry={runExport}
      />
      {period !== null && tableFailedFor === period.label && (
        <p className="vr-dialog-error" role="alert">
          {t('vat.return.bookingsTableFailed')}
        </p>
      )}

      {awayFiles.map((file, i) => (
        <div className="vr-dialog-error vr-away" role="alert" key={i}>
          <span>
            {t(file.stored ? (file.entryId === null ? 'vat.return.away.period' : 'vat.return.away.stored') : 'vat.return.away.lost', { name: file.name })}{' '}
            {refusalText(t, file.why, { own: 'files.error', known: ['file_too_large', 'file_unreadable', 'entity_not_found'], keys: { receipt_already_booked: 'vat.return.away.booked', receipt_assigned: 'vat.return.away.assigned' }, fallbackText: '' })}
          </span>
          {file.entryId !== null && <IconButton icon="open" small name={t('vat.return.openEntry')} context={file.name} onClick={() => setOpenEntryId(file.entryId)} />}
          <IconButton icon="close" small context={file.name} onClick={() => lateLabel !== null && onAwayGone(lateLabel, (f) => f === file)} />
        </div>
      ))}
      {boxRefused !== null && (
        <p className="vr-dialog-error" role="alert">
          {boxRefused}
        </p>
      )}
      {undo.line}
      {entering && period !== null && view !== null && (
        <BoxEntryDialog
          workspaceId={workspaceId}
          period={period.label}
          boxes={boxes}
          saldo={taxedByFlatRate(view.method)}
          currency={currency}
          onClose={() => setEntering(false)}
          onEntered={() => {
            setEntering(false);
            void afterBoxAct();
          }}
        />
      )}

      {period === null && <div className="vr-picker-alone">{picker}</div>}

      {/* What the agent's panel can explain on this page. The page itself says it on hover and in the steps, with no marks. */}
      {view !== null && <PageExplain quiet of={act === null ? (position.total === 5 ? 'vatDone5' : 'vatDone6') : STEP_EXPLAINS[act as keyof typeof STEP_EXPLAINS]} />}
      {view !== null && running && !filed && <PageExplain quiet of="vatRunning" />}
      {bridge !== null && !(bridge.kind === 'open' && (checks?.difference?.rows.length ?? 0) > 0) && <PageExplain quiet of={RECON_EXPLAINS[bridge.kind]} />}
      {filed && view !== null && <PageExplain quiet of="vatFiled" />}

      {/* The head card (the page approved on 12.12.2026): the period and where it stands, the amount with the one next act, the
          six steps, the problems. With the docked panel open it folds to one line that never wraps. */}
      {period !== null && panelOpen && (
        <div className="vr-minihead" data-full={chipsOf(t, chipFacts).length > 2 || undefined}>
          <span className="vr-head-period">{periodTitle(period.label)}</span>
          {picker}
          {status !== null && <StateWord status={status} hint={stateHint} />}
          <DueDate workspaceId={workspaceId} period={period} canExtend={canFile} compact onChanged={() => void onListChanged()} />
          <ProblemChips facts={chipFacts} pressed={pressedChip} compact onChip={onChip} />
          {view !== null && !unitWaits && (
            <span className="vr-head-amount t-money">
              {view.empty && !running ? t('vat.return.head.nil') : net < 0 ? `${t('vat.return.head.credit')} ${figure(-net)}` : money(net, currency)}
            </span>
          )}
        </div>
      )}
      {period !== null && !panelOpen && (
        <div className="vr-card" data-settling={paidSettling || undefined}>
          <div className="vr-card-head">
            <span className="vr-head-period">{periodTitle(period.label)}</span>
            {picker}
            {status !== null && <StateWord status={status} hint={stateHint} />}
            <DueDate workspaceId={workspaceId} period={period} canExtend={canFile} onChanged={() => void onListChanged()} />
            {view !== null && (
              <Tooltip content={t('vat.return.head.method')}>
                <span className="vr-head-method" tabIndex={0}>
                  {t('vat.return.subtitle', { method: t(`vat.return.method.${view.method}`), timing: t(`vat.return.timing.${view.timing}`) })}
                </span>
              </Tooltip>
            )}
            {/* US-A07.16: what the ESTV answered, kept with the return. The count says whether something is there. */}
            {view !== null && period.recordId !== null && (canFile || proofCount > 0) && (
              <ProofMark
                name={t('vat.return.side.proof', { period: periodTitle(period.label) })}
                count={proofCount}
                onOpen={() => {
                  setSelectedEntryId(null);
                  setSide('proof');
                }}
              />
            )}
            {period.payment !== null && <PaidMark payment={period.payment} currency={currency} />}
          </div>
          <div className="vr-amount-row">
            {view !== null && !unitWaits && <HeadAmount net={net} empty={view.empty && !running} running={running} currency={currency} />}
            {acts}
          </div>
          {asksInCard && period.payment !== null && (
            <PaidQuestion label={period.label} older={period.payment.olderUnmarked} busy={paid.busy} onAnswer={(which) => void markPaid(which)} />
          )}

          {shownRefusal === null && !failed && (stepsPref === 'folded' || phone ? <JourneyLine facts={facts} /> : <JourneyStrip facts={facts} />)}

          {/* Step 6, the MWST-Saldierung (A38): its button stands with the acts, a refusal in one line here. */}
          {shownRefusal === null && view !== null && (
            <Settlement
              key={`${period.label}:${boxActs}`}
              variant="step"
              slot={settleSlot}
              workspaceId={workspaceId}
              period={period.label}
              filed={filed}
              currency={currency}
              canPost={canPost}
              onOpenEntry={(entryId) => setOpenEntryId(entryId)}
              onState={setSettlementState}
              onReading={settlementReading}
              onWritten={() => {
                if (!alive.current) late();
              }}
            />
          )}

          {view !== null && <ProblemChips facts={chipFacts} pressed={pressedChip} onChip={onChip} />}
        </div>
      )}

      {/* The list of periods failed: without it there is no period and no return, and the picker says so only when opened. */}
      {periodsFailed && periodsRefusal === null && !periodsLoading && <ErrorBanner context="read" onRetry={onRetryList} />}
      {failed && <ErrorBanner onRetry={() => void loadReturn()} />}

      {/* The skeleton covers BOTH reads. `vat_return` cannot start until `vat_periods` has said
          which period exists, so a surface that only tracked the second read would show a bare page
          for the whole first one. */}
      {(loading || periodsLoading || (unitWaits && view !== null)) && (
        <div className="vr-form">
          <Skeleton rows={8} height={32} />
          <Skeleton rows={5} height={32} />
        </div>
      )}

      {!periodsLoading && registrationOpen && (
        <Link className="btn btn--secondary btn--sm vr-registration" to="/vat">
          {t('vat.return.registrationQuestion')}
        </Link>
      )}

      {!loading && !periodsLoading && shownRefusal !== null && <RefusalPanel refusal={shownRefusal} alone={period === null} currency={currency} {...(canFile ? { onRemoveEntered: (e: EnteredBox) => void removeEntered(e) } : {})} />}

      {!loading && !periodsLoading && !unitWaits && shownRefusal === null && view !== null && (
        <>
          <div className={panelOpen ? 'vr-work vr-work--panel' : 'vr-work'}>
            <FormLineTable
              sections={sections}
              currency={currency}
              expanded={expanded}
              drill={drill}
              onToggle={(code) => void toggleZiffer(code)}
              onOpenEntry={(entryId) => setOpenEntryId(entryId)}
              saldo={taxedByFlatRate(view.method)}
              actions={receiptMode === 'inline' && inDrill ? { ...drillActions, detail: receipt } : drillActions}
              head={{ method: view.method, from: view.periodStart, to: view.periodEnd, vatNumber }}
              formRows={formRowsPref === 'all' ? 'all' : 'with_value'}
              look={formLookPref === 'list' ? 'list' : 'estv'}
              rates={new Map(view.lines.map((l) => [l.code, l.rateBp] as const))}
              labels={formLabelsPref === 'official' ? 'official' : 'short'}
              missing={missingSet}
              onlyMissing={onlyMissing}
            />
            {shownSide !== null && dock !== null && createPortal(
              <aside className="vr-receipt vr-receipt--panel vr-side" aria-label={t(`vat.return.side.${shownSide}`, { period: periodTitle(period?.label ?? '') })}>
                <header className="vr-receipt-head">
                  <span className="vr-receipt-title">{t(`vat.return.side.${shownSide}`, { period: periodTitle(period?.label ?? '') })}</span>
                  <span className="vr-receipt-actions">
                    <IconButton icon="close" small context={t('vat.return.receipt.keys')} onClick={() => setSide(null)} />
                  </span>
                </header>
                <div className="vr-receipt-body">
                  {side === 'proof' && period !== null && period.recordId !== null && (
                    <LinkedFiles
                      key={period.recordId}
                      workspaceId={workspaceId}
                      entityKind="vat_period"
                      entityId={period.recordId}
                      titleHidden
                      dropZone={proofCount === 0}
                      onChanged={() => {
                        onAwayGone(period.label, (file) => file.entryId === null);
                        onProof(period.label);
                      }}
                      onRefusedAway={(file) => onAwayFile(period.label, { ...file, entryId: null })}
                    />
                  )}
                  {side === 'diff' && bridge?.kind === 'open' && (
                    <Abstimmung bridge={bridge} currency={currency} onInvestigate={checks?.difference != null && checks.difference.rows.length > 0 ? null : () => void toggleZiffer(firstDrillable(view))} />
                  )}
                  {side === 'diff' && checks?.difference != null && (
                    <DifferenceRows
                      difference={checks.difference}
                      onOpen={(row) => {
                        setPinnedEntry({ id: row.id, date: row.date, ref: row.ref, description: row.description });
                        setSide(null);
                        setSelectedEntryId(row.id);
                      }}
                    />
                  )}
                  {side === 'round' && exportState.crossCheck !== null && (
                    <>
                      <Figures
                        rows={[
                          [t('vat.return.side.roundEstv'), exportState.crossCheck.recomputedTaxMinor],
                          [t('vat.return.side.roundBooks'), exportState.crossCheck.engineTaxMinor],
                          [t('vat.return.side.roundDiff'), exportState.crossCheck.differenceMinor],
                        ]}
                        why={t('vat.return.side.roundWhy')}
                        currency={currency}
                      />
                      <button type="button" className="btn btn--secondary vr-side-act" onClick={() => void toggleZiffer('303')}>
                        <ChevronGlyph size={16} />
                        {t('vat.return.side.roundOpen')}
                      </button>
                    </>
                  )}
                </div>
              </aside>,
              dock,
            )}
            {receipt !== null && receiptMode === 'panel' && dock !== null && createPortal(receipt, dock)}
            {receipt !== null && receiptMode === 'inline' && !inDrill && receipt}
          </div>

        </>
      )}

      {/* The layers, bottom to top in the order they stand here: the receipt's window, the filing, the booking. */}
      {receipt !== null && receiptMode === 'overlay' && !loading && view !== null && (
        <ReceiptWindow label={t('vat.return.receipt.title')} active={openEntryId === null && !waiting.asking} onClose={closeReceipt}>
          {receipt}
        </ReceiptWindow>
      )}

      {filing.open && view !== null && period !== null && (
        <MarkFiledDialog
          period={period.label}
          periodStart={period.periodStart}
          periodEnd={period.periodEnd}
          payableMinor={view.payableMinor}
          creditMinor={view.creditMinor}
          currency={currency}
          unexplainedMinor={bridge === null ? 0 : bridge.unexplainedMinor}
          asksReductions={filing.asks || checks?.asksReductions === true}
          pending={filing.pending}
          failed={filing.failed}
          onConfirm={(line) => void confirmFiling(line)}
          onCancel={() => fileState({ open: false })}
        />
      )}

      {openEntryId !== null && (
        <EntryDrawer
          key={openEntryId}
          mode="view"
          entryId={openEntryId}
          canPost={false}
          onClose={() => setOpenEntryId(null)}
          onWritten={() => setOpenEntryId(null)}
        />
      )}
    </>
  );
}

/**
 * The Ziffer the "check the VAT account entries" control opens.
 *
 * The bridge's difference lives on the OUTPUT side, so the first output Ziffer carrying entries is
 * where the operator's investigation starts. It is not a filtered list of exactly the unattributed
 * movements: the engine attributes nothing, so no such list exists to build. Sending the operator to
 * the entries behind the figure the check compared is the honest approximation, and the copy asks
 * them to check the VAT-account entries rather than promising a pre-filtered answer.
 */
function firstDrillable(view: VatReturnView): string {
  const output = view.lines.find((l) => l.taxMinor !== 0 && l.entryIds.length > 0);
  return output?.code ?? view.lines[0]?.code ?? '';
}


const drillRow = (id: string): HTMLElement | null => document.querySelector<HTMLElement>(`.vr-drill-entry[data-entry="${CSS.escape(id)}"]`);

/** Someone types there. The hidden file field keeps the focus after a file was chosen, and nobody types in that. */
function typesIn(target: EventTarget | null): boolean {
  return takesTyping(target) && !(target instanceof HTMLInputElement && target.type === 'file');
}

/** A drawer, a dialog, a question or an open popup lies over the page: the keyboard is theirs. */
function coveredByLayer(): boolean {
  if (document.querySelector('[aria-modal="true"]:not(.vr-receipt-window)') !== null) return true;
  return hasOpenPopup(document.body);
}

/** The list of a Ziffer without one of its bookings, its count and sum with it. */
function without(drill: DrillState | null, id: string): DrillState | null {
  const gone = drill?.entries.find((e) => e.id === id);
  if (drill === null || gone === undefined) return drill;
  return {
    ...drill,
    entries: drill.entries.filter((e) => e !== gone),
    total: drill.total - 1,
    ...(drill.sum === undefined ? {} : { sum: { baseMinor: drill.sum.baseMinor - (gone.baseMinor ?? 0), taxMinor: drill.sum.taxMinor === null ? null : drill.sum.taxMinor - (gone.taxMinor ?? 0) } }),
  };
}

/** The amount of the return: what it is called, then the figure. */
function HeadAmount({ net, empty, running, currency }: { net: number; empty: boolean; running: boolean; currency: Unit }) {
  const t = useT();
  if (empty) {
    return (
      <span className="vr-amount">
        <span className="vr-amount-label">{t('vat.return.head.nilLabel')}</span>
        <Tooltip content={`${t('vat.return.empty')} ${t('vat.return.emptyHint')}`}>
          <span className="vr-head-amount" tabIndex={0}>{t('vat.return.head.nil')}</span>
        </Tooltip>
      </span>
    );
  }
  const label = net < 0 ? t('vat.return.head.credit') : t('vat.return.payable');
  return (
    <span className="vr-amount">
      <span className="vr-amount-label">{running ? t('vat.return.head.toDate', { label }) : label}</span>
      <span className="vr-head-amount t-money">
        {currency !== null && <span className="vr-amount-currency">{`${currency} `}</span>}
        {figure(Math.abs(net))}
      </span>
    </span>
  );
}

/** US-A07.16: dashed while nothing hangs on the period, solid with the number once something does (the receipt mark's own language). */
function ProofMark({ name, count, onOpen }: { name: string; count: number; onOpen: () => void }) {
  const Clip = VOCABULARY.attach.glyph;
  if (count === 0) return <IconButton icon="attach" small name={name} context="" className="vr-proof--none" onClick={onOpen} />;
  return (
    <Tooltip content={name}>
      <button type="button" className="btn btn--ghost btn--sm vr-proof" aria-label={`${name}: ${count}`} onClick={onOpen}>
        <Clip size={16} aria-hidden="true" />
        <span className="t-money">{count}</span>
      </button>
    </Tooltip>
  );
}
