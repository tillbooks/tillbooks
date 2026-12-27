/**
 * A42, D203 and turnover-2, Umsatz (`/umsatz`, Bank group): the turnover of a period from the books, on a board every
 * person arranges, and the rules behind it in a second tab.
 *
 * THE BOARD (`Board.tsx`, `useBoard.ts`): «Meine Ansicht» holds the person's own charts, figures and lists; the four
 * views beside it show the turnover along a month, a source, an account or a customer and are never stored. Every value
 * opens its bookings, and they add up to it.
 *
 * THE FIGURES ARE THE BOOKS (D203 point 2): `turnover_chart_data`, posted entries on 3xxx and 2200, never a payout and
 * never the feed. THE EVENTS ARE THE IMPORT, ROLLED BACK: `settlement_review` runs the real import, so a status or a
 * check here is what the import does. A feed outage or a missing source takes away the events, never the figures.
 *
 * WHAT IS BOOKED IS WHAT WAS SEEN. A loaded file is booked with `import_settlement` and the same file; the feed with
 * `pull_settlement` over the same range and `expectReviewSha256`, which refuses `review_stale` when the feed, an answer
 * or a setting moved since the review. Buchen is there only while something is ready to book: in the head of
 * «Abrechnungen» and beside the rows behind «Zu buchen». A loaded file puts «Abrechnungen» first in every view.
 *
 * A43 §2: the file input takes JSON, CSV and XLSX, sniffed by content. A table goes through `TableIntake` (name,
 * mapping, template when none exists), which hands back ONE till-settlement/v1 document; from there the screen
 * reviews and books it exactly as a loaded JSON file, so there is no second import path.
 *
 * D206, a table read by WHOLE DAYS: the days the door left out are listed above the rows, one line each, and a first or
 * last day the import holds back (`edge_day_unconfirmed`) gets its own check: the person's answer goes to the review and
 * to Buchen as `confirmEdgeDays`, never inside the document.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';

import { useAddressState } from '../../lib/addressState';

import { useI18n, formatDate } from '../../i18n';
import { useWorkspaceId } from '../../app/workspace';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCan } from '../../lib/capabilities';
import { bookToday } from '../../lib/bookDay';
import { ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton, refusalText } from '../../components/states';
import { RefundOvers, refundOversIn, type RefundOverCredit } from '../../components/RefundOver';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { IconButton } from '../../components/IconButton';
import { useUndo } from '../../components/workspace/useUndo';
import { Select } from '../../components/Select';
import { Segmented } from '../../components/Segmented';
import { Tabs } from '../../components/Tabs';
import { PageViewMenu } from '../../components/PageViewMenu';
import { usePhone } from '../Projects/usePhone';
import { UmsatzBoard } from './Board';
import { OpenQuestions, sourceNames } from './Offen';
import { answeredToBook, useQuestions } from './questions';
import { VIEWS, type BoardChart, type View } from './boardModel';
import { BookCurrency } from './bookCurrency';
import { type PeriodUnit, CALENDAR_YEAR, AddChart, PeriodBar, periodAround, periodFromSearch, unitOfWindow, type SettlementPeriod, type ShownPeriod } from './PageTools';
import { TemplateRead } from './TemplateRead';
import { UmsatzRules } from './Rules';
import { Settled } from './Settled';
import { BookNow, Checks, DayLines, EdgeDays, EventTable, ToBookPanel, toBookOf, type Review, type ReviewRow } from './Settlements';
import { TableIntake, type DayView } from './TableIntake';
import { useBoard } from './useBoard';
import '../../components/charts/insight-chart.css';
import './Umsatz.css';

/** The refusals this screen words itself (`umsatz.refusal.<code>`). */
const KNOWN = [
  'day_mode_unconfirmed',
  'person_decides',
  'settlement_source_missing',
  'settlement_template_missing',
  'settlement_template_incomplete',
  'settlement_incomplete',
  'source_ambiguous',
  'token_missing',
  'feed_unreachable',
  'feed_unauthorized',
  'review_stale',
  'event_booked',
  'handled_outside_active',
  'invalid_settlement',
  'unsupported_schema',
] as const;

let keySeq = 0;
const newKey = (act: string) => `umsatz-${act}-${Date.now().toString(36)}-${(keySeq += 1)}`;

/**
 * The part of a loaded file the person reviewed and books: the same document with only the events dated in the
 * review's period. The engine reviews exactly this part (`periodPartOf`, the same rule), so Buchen never books
 * an event of the file outside the period shown, and the import's `review_stale` guards the rest.
 */
export function reviewedPart(content: string, period: { from: string; to: string }): unknown {
  const doc = JSON.parse(content.replace(/^\uFEFF/, '')) as Record<string, unknown>;
  const events = Array.isArray(doc.events) ? (doc.events as unknown[]) : [];
  return {
    ...doc,
    events: events.filter((e) => {
      const day = e !== null && typeof e === 'object' ? (e as Record<string, unknown>).day : undefined;
      return typeof day === 'string' && day >= period.from && day <= period.to;
    }),
  };
}

/** Bytes as base64, in slices so a large export never overflows the argument list. */
export function base64Of(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** The refusals of the review that a configuration answers (a calm line with the way there, never a retry). */
const CONFIG_STATES = new Set(['settlement_source_missing', 'settlement_template_missing', 'settlement_template_incomplete', 'source_ambiguous', 'token_missing', 'feed_unauthorized']);

/** Who may neither post nor read the books has no Umsatz; the padlock names the right that opens it. */
const NO_BOOKS: Err = { ok: false, error: 'permission_denied', capability: CAP.readBooks };

export function Umsatz() {
  const workspaceId = useWorkspaceId();
  if (workspaceId === null) return <NoWorkspaceState />;
  return <UmsatzPage workspaceId={workspaceId} />;
}

const NONE: ReadonlySet<string> = new Set();

const viewOf = (search: string): View => VIEWS.find((v) => v === new URLSearchParams(search).get('view')) ?? 'mine';

/** What `settlement_periods` and `settlement_review` say about the book; the same object while nothing changed, so nothing is drawn twice. */
function bookOf(was: { yearStart: string; currency: string }, body: unknown): { yearStart: string; currency: string } {
  const { yearStart = was.yearStart, currency = was.currency } = body as { yearStart?: string; currency?: string };
  return yearStart === was.yearStart && currency === was.currency ? was : { yearStart, currency };
}

export function UmsatzPage({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n();
  const client = useClient();
  const navigate = useNavigate();
  // Two rights, two halves: the figures need `read_books`, the review with the file, Buchen and the rules needs `post`.
  // A person with one of them keeps that half; only a person with neither is turned away.
  const mayPost = useCan(CAP.post);
  // The engine decides: a review it refuses for the right is a person who only reads, whatever the page thought.
  const [postRefused, setPostRefused] = useState(false);
  const canPost = mayPost && !postRefused;
  const canRead = useCan(CAP.readBooks);
  const phone = usePhone();
  const titleId = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const { search } = useLocation();
  // D210: `?tab=regeln` opens the rules (the Pendenzen door "Als Umsatz buchen" without a template).
  const [askedTab, setTab] = useState<'zahlen' | 'regeln'>(() => (new URLSearchParams(search).get('tab') === 'regeln' ? 'regeln' : 'zahlen'));
  // The view is in the address, so back returns to it and a link opens it.
  const view = viewOf(search);
  const [file, setFile] = useState<{ name: string; content: string } | null>(null);
  // A43: a CSV or XLSX export on its way to a document (the bytes, base64).
  const [table, setTable] = useState<{ name: string; contentBase64: string } | null>(null);
  // A43 §2, event identity: the table's events whose id is already booked, marked in the review (never swallowed):
  // the same figures, and the same id with other figures (the import refuses those event_amended).
  const [sameAsBooked, setSameAsBooked] = useState<ReadonlySet<string>>(NONE);
  const [sameIdOther, setSameIdOther] = useState<ReadonlySet<string>>(NONE);
  // D206: the days a whole-day table left out (shown above the rows), and the first or last days the person says
  // are complete (sent with the review and with Buchen, never written into the document).
  const [tableDays, setTableDays] = useState<DayView[]>([]);
  const [confirmEdgeDays, setConfirmEdgeDays] = useState<string[]>([]);
  const [fileDays, setFileDays] = useState<{ first: string; last: string } | null>(null);
  // The period the person picked; until then the URL's (`?from=&to=`, the MWST feed chip lands here with its
  // quarter), else the review's own (the setting settlement.review_period).
  // Which day the business year starts on and the currency of the book: `settlement_periods` names both.
  const [ofBook, setOfBook] = useState({ yearStart: CALENDAR_YEAR, currency: 'CHF' });
  const { yearStart } = ofBook;
  const asked = periodFromSearch(search, yearStart);
  const urlPeriod = useMemo<ShownPeriod | null>(() => asked, [asked?.from, asked?.to]); // eslint-disable-line react-hooks/exhaustive-deps
  const [period, setPeriod] = useState<ShownPeriod | null>(urlPeriod);
  const [, setAddress] = useAddressState();
  // The period a person picks goes into the address, so «Zurück» finds it. What this page wrote itself is no new link.
  const wrote = useRef<string | null>(null);
  const pickPeriod = (p: ShownPeriod | null): void => {
    setPeriod(p);
    wrote.current = p === null ? '' : `${p.from}/${p.to}`;
    // The opened list belonged to the period before.
    setAddress({ from: p?.from ?? null, to: p?.to ?? null, figure: null, value: null, series: null });
  };
  const [review, setReview] = useState<Review | null>(null);
  const [periods, setPeriods] = useState<SettlementPeriod[]>([]);
  const [loadError, setLoadError] = useState<Err | null>(null);
  const [actionError, setActionError] = useState<Err | null>(null);
  const [overs, setOvers] = useState<RefundOverCredit[]>([]);
  const [waitingOpen, setWaitingOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [reveal, setReveal] = useState<string | null>(null);
  const [clearing, setClearing] = useState<string[]>([]);
  // The company's review unit for a person who gets no review (`settlement_periods` names it).
  const [ownUnit, setOwnUnit] = useState<PeriodUnit | null>(null);
  const [tick, setTick] = useState(0);
  const board = useBoard(workspaceId, canRead);
  const showFigures = canRead && board.loadError?.error !== 'permission_denied';

  // What a source leaves to a person: the card «Offen», and its lines under Regeln.
  const questions = useQuestions(workspaceId, canRead, tick);
  const [openQuestion, setOpenQuestion] = useState<{ key: string; change: boolean } | null>(null);
  const [ruleSource, setRuleSource] = useState<string | null>(null);
  // A link to one source's rules (`?tab=regeln&system=&processor=`, the Pendenz «Rest auf altem Durchlaufkonto») opens its row.
  const linkedSource = useMemo(() => {
    const q = new URLSearchParams(search);
    const [s, p] = [q.get('system'), q.get('processor')];
    return q.get('tab') === 'regeln' && s !== null && p !== null ? `${s}|${p}` : null;
  }, [search]);

  // Without `post` there are no tabs: a link to one source's rules shows that template to read, any other link the figures.
  const tab = canPost ? askedTab : linkedSource === null ? 'zahlen' : 'regeln';
  // The rules have their own way back.
  const { say, hush, line } = useUndo({ canUndo: () => tab === 'zahlen' && board.canUndo(), undo: board.undo, top: phone && editing !== null });

  // A workspace switch resets the surface (DESIGN.md, D153).
  const shownFor = useRef(workspaceId);
  useEffect(() => {
    const switched = shownFor.current !== workspaceId;
    shownFor.current = workspaceId;
    if (!switched && wrote.current === (urlPeriod === null ? '' : `${urlPeriod.from}/${urlPeriod.to}`)) return;
    if (switched && wrote.current !== null) setAddress({ from: null, to: null });
    const linked = switched && wrote.current !== null ? null : urlPeriod;
    wrote.current = null;
    setFile(null);
    setTable(null);
    setTableDays((prev) => (prev.length === 0 ? prev : []));
    setConfirmEdgeDays((prev) => (prev.length === 0 ? prev : []));
    setFileDays(null);
    setPeriod(linked);
    setReview(null);
    setPostRefused(false);
    setOwnUnit(null);
    setActionError(null);
    setEditing(null);
    setOpenQuestion(null);
    setRuleSource(null);
    hush();
  }, [workspaceId, urlPeriod, hush, setAddress]);

  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = (loadSeq.current += 1);
    const input: Record<string, unknown> = { workspaceId };
    if (file !== null) input.content = file.content;
    if (confirmEdgeDays.length > 0) input.confirmEdgeDays = confirmEdgeDays;
    if (fileDays !== null) input.fileDays = fileDays;
    if (period !== null) {
      input.from = period.from;
      input.to = period.to;
    }
    const { body } = await client.call('settlement_review', input);
    // An answer overtaken by a newer read (another period, a file, a workspace switch) is dropped (D153).
    if (seq !== loadSeq.current) return;
    if (isErr(body)) {
      if (body.error === 'permission_denied') {
        setPostRefused(true);
        setLoadError(null);
        setReview(null);
        return;
      }
      setLoadError(body);
      setReview(null);
      return;
    }
    setLoadError(null);
    setReview(body as unknown as Review);
    // Who may only book is not answered by `settlement_periods`: the review names the book's year and currency too.
    setOfBook((was) => bookOf(was, body));
  }, [client, workspaceId, file, period, confirmEdgeDays, fileDays]);

  useEffect(() => {
    if (canPost) void load();
  }, [load, canPost]);

  // Without the review nothing names the period, so ask for the company's unit (`settlement.review_period`).
  useEffect(() => {
    if (canPost || !canRead) return undefined;
    let live = true;
    void client.call('settlement_periods', { workspaceId }).then(({ body }) => {
      const named = isErr(body) ? undefined : (body as unknown as { unit?: string }).unit;
      if (live && !isErr(body)) setOfBook((was) => bookOf(was, body));
      if (live) setOwnUnit(named === 'month' || named === 'year' ? named : 'quarter');
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, canPost, canRead]);
  const around = !canPost ? ownUnit : loadError !== null ? 'quarter' : null;

  // The period shown: the person's pick, else the review's, else the one around today (no review, or a refused one).
  const window = period ?? (review !== null ? review.period : null) ?? (around !== null ? periodAround(todayIso(), around, yearStart) : null);
  const shown: ShownPeriod | null = window === null ? null : { from: window.from, to: window.to, unit: unitOfWindow(window.from, window.to, yearStart) };
  const unit = shown === null || shown.unit === 'custom' ? 'quarter' : shown.unit;

  // Each period's booking state, for the period control (booked, to book, empty).
  useEffect(() => {
    if (!canRead || shown === null) return;
    void client.call('settlement_periods', { workspaceId, unit, around: shown.from }).then(({ body }) => {
      if (isErr(body)) return;
      setPeriods(((body as unknown as { periods?: SettlementPeriod[] }).periods ?? []) as SettlementPeriod[]);
      setOfBook((was) => bookOf(was, body));
    });
  }, [client, workspaceId, unit, shown?.from, canRead, tick]);

  // The clearing accounts, for the rules only: the figures never wait on them.
  useEffect(() => {
    if (!canPost || !canRead || tab !== 'regeln' || shown === null) return;
    void client.call('turnover_summary', { workspaceId, from: shown.from, to: shown.to, compare: 'none', top: 0 }).then(({ body }) => {
      if (!isErr(body)) setClearing((body as unknown as { accounts: { clearing: string[] } }).accounts.clearing);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, workspaceId, shown?.from, shown?.to, canPost, canRead, tab, tick]);

  const word = (e: Err): string => refusalText(t, e, { own: 'umsatz.refusal', known: KNOWN });

  /** Ignore or include at once: no reason is asked (D203 point 5); the engine keeps who and when. */
  async function toggle(row: ReviewRow) {
    if (review === null) return;
    setActionError(null);
    const ignore = row.included;
    const { body } =
      !ignore && row.includeVia === 'not_test'
        ? await client.call('resolve_settlement_event', {
            workspaceId,
            system: review.system,
            processor: review.processor,
            eventId: row.eventId,
            resolution: 'not_test',
            idempotencyKey: newKey('not-test'),
          })
        : await client.call('set_settlement_event_ignored', {
            workspaceId,
            system: review.system,
            processor: review.processor,
            eventId: row.eventId,
            ignored: ignore,
            idempotencyKey: newKey('answer'),
          });
    if (isErr(body)) {
      setActionError(body);
      return;
    }
    void load();
  }

  async function book() {
    if (review === null || review.toBook === 0 || busy) return;
    setBusy(true);
    setActionError(null);
    setOvers([]);
    const { body } =
      review.mode === 'file' && file !== null
        ? await client.call('import_settlement', {
            workspaceId,
            settlement: reviewedPart(file.content, review.period),
            ...(confirmEdgeDays.length > 0 ? { confirmEdgeDays } : {}),
            ...(fileDays !== null ? { fileDays } : {}),
            expectReviewSha256: review.reviewSha256,
            idempotencyKey: newKey('import'),
          })
        : await client.call('pull_settlement', {
            workspaceId,
            system: review.system,
            processor: review.processor,
            from: review.period.from,
            to: review.period.to,
            expectReviewSha256: review.reviewSha256,
            idempotencyKey: newKey('pull'),
          });
    if (isErr(body)) {
      setActionError(body);
      // Something moved since the review: read the period again, so the next Buchen books what is shown now.
      if (body.error === 'review_stale') await load();
      setBusy(false);
      return;
    }
    setOvers(refundOversIn(body));
    const report = body as unknown as { booked?: number; import?: { booked?: number } | null };
    say(t('umsatz.booked', { count: report.booked ?? report.import?.booked ?? 0 }));
    // The button stays busy until the new review lands, so a second click never meets the old digest.
    await load();
    setTick((n) => n + 1);
    setBusy(false);
  }

  function clearDayMarks() {
    setTableDays((prev) => (prev.length === 0 ? prev : []));
    setConfirmEdgeDays((prev) => (prev.length === 0 ? prev : []));
    setFileDays(null);
  }

  async function pickFile(list: FileList | null) {
    const picked = list?.[0];
    if (picked === undefined) return;
    pickPeriod(null);
    setActionError(null);
    setTab('zahlen');
    const bytes = new Uint8Array(await picked.arrayBuffer());
    // Sniffed by content, never by name: a JSON document starts with `{` (after a BOM or blanks).
    const head = new TextDecoder('utf-8').decode(bytes.subarray(0, 64)).replace(/^﻿/, '').trimStart();
    setSameAsBooked(NONE);
    setSameIdOther(NONE);
    // Critic r1 L3: the whole-day marks of an earlier table never stay above another file.
    clearDayMarks();
    if (head.startsWith('{')) {
      setTable(null);
      setFile({ name: picked.name, content: new TextDecoder('utf-8').decode(bytes) });
      return;
    }
    setFile(null);
    setTable({ name: picked.name, contentBase64: base64Of(bytes) });
  }

  const reread = useCallback(() => {
    if (canPost) void load();
    board.reload();
    setTick((n) => n + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, canPost, board.reload]);

  if (!canPost && !showFigures) return <PermissionDenied title={t('umsatz.title')} refusal={NO_BOOKS} />;

  const openFile = () => fileInput.current?.click();
  // The loaded file says its name where it is reviewed, and its cross takes it away.
  const loaded = (name: string) => (
    <span className="umsatz-file">
      <span className="umsatz-cut" title={name}>
        {name}
      </span>
      <IconButton
        icon="close"
        small
        name={t('umsatz.closeFile')}
        context={name}
        onClick={() => {
          setFile(null);
          setTable(null);
          pickPeriod(null);
          clearDayMarks();
        }}
      />
    </span>
  );
  const fileControl = (
    <>
      <IconButton icon="import" name={t('umsatz.loadFile')} context={t('umsatz.loadFileContext')} onClick={openFile} />
      <input
        ref={fileInput}
        type="file"
        accept=".json,.csv,.txt,.xlsx,application/json,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        hidden
        aria-hidden="true"
        tabIndex={-1}
        data-testid="umsatz-file-input"
        onChange={(e) => {
          void pickFile(e.target.files);
          e.target.value = '';
        }}
      />
    </>
  );

  const top = () => document.getElementById(titleId)?.scrollIntoView?.({ block: 'end' });
  const go = (to: View) => {
    const q = new URLSearchParams(search);
    if (to === 'mine') q.delete('view');
    else q.set('view', to);
    setEditing(null);
    navigate({ search: q.toString() }, { replace: true });
    top();
  };
  const added = (id: string, edit: boolean) => {
    if (view !== 'mine') go('mine');
    setReveal(id);
    if (edit) setEditing(id);
  };
  const add = !showFigures ? null : (
    <AddChart
      charts={board.charts ?? []}
      proposals={board.proposals}
      palette={board.palette}
      phone={phone}
      canPost={canPost}
      onAdd={(fields) => {
        const id = board.add(fields);
        added(id, fields.groupBy !== undefined && fields.groupBy !== 'none');
      }}
    />
  );
  const views = VIEWS.map((v) => ({ value: v, label: t(`umsatz.board.view.${v}`) }));
  const periodBar =
    shown === null ? null : (
      <PeriodBar
        yearStart={yearStart}
        shown={shown}
        states={periods}
        phone={phone}
        onPick={(p) => {
          setEditing(null);
          pickPeriod(p);
        }}
      />
    );

  const header = (
    <SurfaceHeader
      title={t('umsatz.title')}
      titleId={titleId}
      help={<SurfaceHelp surface="Umsatz" />}
      actions={
        <>
          {phone || tab !== 'zahlen' ? null : periodBar}
          {phone || tab !== 'zahlen' || table !== null ? null : add}
          {canPost && tab === 'zahlen' ? fileControl : null}
          {canPost && tab === 'zahlen' ? <IconButton icon="link" name={t('umsatz.start.connect')} context={t('umsatz.start.connectContext')} onClick={() => navigate('/bank-accounts')} /> : null}
          {!showFigures || tab !== 'zahlen' ? null : (
            <PageViewMenu
            keys={[]}
            allHref="/my-settings?area=turnover"
            small={false}
            reset={false}
            lead={
              <div className="page-view__choice">
                <span className="page-view__label umsatz-gear" id={`${titleId}-empty`}>
                  {t('umsatz.board.emptyFigures')}
                </span>
                <Segmented labelledBy={`${titleId}-empty`} value={board.empty} options={['show', 'hide'].map((v) => ({ value: v, label: t(`umsatz.board.empty.${v}`) }))} onChange={board.setEmpty} />
              </div>
            }
            extra={(close) => (
              <>
              <button
                type="button"
                className="umsatz-option umsatz-option--flush"
                onClick={() => {
                  close();
                  setEditing(null);
                  board.reset();
                }}
              >
                {t('umsatz.board.reset')}
              </button>
              {board.canUndo() && (
                <button
                  type="button"
                  className="umsatz-option umsatz-option--flush"
                  onClick={() => {
                    close();
                    board.undo();
                  }}
                >
                  {t('arrange.undo')}
                </button>
              )}
              </>
            )}
          />
          )}
        </>
      }
    />
  );

  if (table !== null && file === null) {
    return (
      <section className="umsatz" aria-labelledby={titleId}>
        {header}
        {loaded(table.name)}
        <TableIntake
          key={table.contentBase64.length + table.name}
          workspaceId={workspaceId}
          contentBase64={table.contentBase64}
          onDocument={(settlement, marks) => {
            setFile({ name: table.name, content: JSON.stringify(settlement) });
            setSameAsBooked(new Set(marks.same));
            setSameIdOther(new Set(marks.other));
            setTableDays(marks.days ?? []);
            setFileDays(marks.fileDays ?? null);
            setConfirmEdgeDays((prev) => (prev.length === 0 ? prev : []));
            setTable(null);
          }}
          onOtherFile={() => {
            setTable(null);
            openFile();
          }}
        />
      </section>
    );
  }

  const toBook = toBookOf(review);
  const waits = review !== null && toBook !== null && review.toBook > 0;
  // What was answered in the card «Offen» and not booked: «Zu buchen» counts it too, beside what the review shows.
  const answered = answeredToBook(questions.data, review === null || review.mode === 'none' ? null : { system: review.system ?? '', processor: review.processor ?? '' });
  const answeredCount = answered.reduce((n, a) => n + a.n.events, 0);
  const eventTable = (rows: readonly ReviewRow[], width: number, cap: number, waiting = false) => (
    <EventTable
      rows={rows}
      processor={review?.processor ?? ''}
      waiting={waiting}
      caption={review === null ? t('umsatz.events') : t('umsatz.caption', { from: formatDate(review.period.from), to: formatDate(review.period.to) })}
      width={width}
      cap={cap}
      onToggle={(row) => void toggle(row)}
      sameAsBooked={sameAsBooked}
      sameIdOther={sameIdOther}
    />
  );
  const settled = (width: number) => (shown === null ? null : <Settled workspaceId={workspaceId} window={shown} tick={tick} width={width} cap={8} caption={t('umsatz.events')} />);
  const events = (width: number, chart: BoardChart) => {
    if (!canPost) return { head: null, body: settled(width) };
    if (loadError !== null && review === null) {
      // A configuration state is a calm line with the way there; only a transient read offers a retry.
      const body = CONFIG_STATES.has(loadError.error) ? (
        <div className="umsatz-calm" role="status">
          <span>{word(loadError)}</span>
          <Link className="btn btn--ghost btn--sm" to="/bank-accounts">
            {t('umsatz.start.connect')}
          </Link>
        </div>
      ) : (
        <ErrorBanner error={loadError} message={word(loadError)} onRetry={() => void load()} context="read" />
      );
      return { head: null, body };
    }
    if (review === null) return { head: null, body: <Skeleton /> };
    // D203 point 3: no source is a calm start, never an error. The two ways in are the head's icons.
    const none = review.mode === 'none' || review.rows.length === 0;
    return {
      head:
        review.mode === 'none' ? null : (
          <>
            {file === null ? null : loaded(file.name)}
            <Checks review={review} />
            {waits && toBook !== null && !waitingOpen ? <BookNow toBook={toBook} busy={busy} onBook={() => void book()} words={width > 700} /> : null}
          </>
        ),
      body: (
        <>
          <DayLines days={tableDays} />
          <EdgeDays
            days={[...new Set(review.rows.filter((r) => r.code === 'edge_day_unconfirmed').map((r) => r.day))].sort()}
            confirmed={confirmEdgeDays}
            near={tableDays}
            onConfirm={(day) => setConfirmEdgeDays((prev) => (prev.includes(day) ? prev : [...prev, day]))}
            onUndo={(day) => setConfirmEdgeDays((prev) => prev.filter((d) => d !== day))}
          />
          {none && file === null && showFigures ? (
            // No provider answers for this period: what the book has from settlements still stands here.
            settled(width)
          ) : none ? (
            <p className="umsatz-none">{t('umsatz.empty')}</p>
          ) : eventTable(review.rows, width, file === null ? chart.top : 20)}
        </>
      ),
    };
  };


  const zahlen = (
    <>
      {actionError !== null && <ErrorBanner message={word(actionError)} />}
      <RefundOvers overs={overs} wide={!phone} />
      {!canRead ? null : (
        <OpenQuestions
          workspaceId={workspaceId}
          read={questions}
          phone={phone}
          mayAnswer={canPost}
          openKey={openQuestion}
          onOpenKey={setOpenQuestion}
          onChanged={reread}
          onRules={(source) => {
            setRuleSource(`${source.system}|${source.processor}`);
            setTab('regeln');
          }}
          say={say}
        />
      )}
      {shown === null ? (
        <Skeleton />
      ) : (
        <UmsatzBoard
          workspaceId={workspaceId}
          // Without the figures the settlements stand alone.
          board={showFigures ? board : { ...board, charts: null }}
          view={showFigures ? view : 'mine'}
          window={shown}
          tick={tick}
          phone={phone}
          toBook={toBook === null ? null : { ...toBook, count: toBook.count + answeredCount }}
          toBookPanel={(width, onClose) =>
            review === null || toBook === null ? null : <ToBookPanel review={review} toBook={toBook} answered={answered.map((a) => ({ key: a.key, name: sourceNames(questions.data)(a.source), n: a.n }))} onAnswered={(key) => setOpenQuestion({ key, change: false })} busy={busy} onBook={() => void book()} onClose={onClose} onShown={setWaitingOpen} table={(rows) => eventTable(rows, width, 8, true)} />
          }
          events={events}
          eventsFirst={file !== null || !showFigures}
          canPost={canPost}
          editing={editing}
          onEditing={setEditing}
          reveal={reveal}
          onKept={(id) => {
            added(id, true);
          }}
          say={say}
        />
      )}
    </>
  );

  return (
    <BookCurrency.Provider value={ofBook.currency}>
    <section className={`umsatz${phone ? ' umsatz--phone' : ''}`} aria-labelledby={titleId}>
      {header}
      {phone && tab === 'zahlen' ? periodBar : null}
      <div className="umsatz-tabs">
        {!canPost ? null : (
          <Tabs
            label={t('umsatz.tabs')}
            activeId={tab}
            onChange={(id) => {
              setEditing(null);
              setTab(id === 'regeln' ? 'regeln' : 'zahlen');
            }}
            tabs={[
              { id: 'zahlen', label: t('umsatz.tab.zahlen'), panel: tab === 'zahlen' ? zahlen : null },
              {
                id: 'regeln',
                label: t('umsatz.tab.regeln'),
                // Read only while the tab is open: the figures never wait on the rules.
                panel:
                  tab === 'regeln' ? (
                    <UmsatzRules
                      workspaceId={workspaceId}
                      clearing={showFigures ? clearing : null}
                      questions={questions.data}
                      first={ruleSource ?? linkedSource}
                      onAnswer={(key, change) => {
                        setOpenQuestion({ key, change });
                        setTab('zahlen');
                      }}
                      onChanged={reread}
                    />
                  ) : null,
              },
            ]}
          />
        )}
        {tab !== 'zahlen' || !showFigures ? null : (
          <span className="umsatz-views">
            {phone ? (
              <>
                <Select ariaLabel={t('umsatz.board.views')} value={view} options={views} onChange={(v) => go(v as View)} />
                {add}
              </>
            ) : (
              <Segmented label={t('umsatz.board.views')} value={view} options={views} onChange={go} />
            )}
          </span>
        )}
      </div>
      {canPost ? null : linkedSource === null ? zahlen : <TemplateRead key={linkedSource} workspaceId={workspaceId} source={linkedSource} />}
      {line}
    </section>
    </BookCurrency.Provider>
  );
}

/** Today on the book's calendar, as the engine reads it, for a page whose review was refused (engine-book-day EBD-7). */
function todayIso(): string {
  return bookToday();
}

export default Umsatz;
