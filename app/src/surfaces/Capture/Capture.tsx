/**
 * A31, Belegeingang (`/capture-inbox`): the document-capture review queue.
 *
 * WHY A NEW SURFACE. No existing screen pairs an original document view with a provenance-stamped
 * field proposal for review: `Bills` is a payables list and `Files` is a filing cabinet, and forcing
 * this onto either would distort it. The queue is the seam the whole capability exists to provide, so
 * it earns one rail item, placed with the creditor surfaces because that is where a captured supplier
 * document lands.
 *
 * EVERY FIELD CARRIES ITS PROVENANCE, glyph plus text, never colour alone (DESIGN.md, WCAG 2.2). A
 * `qr`/`swico` value is what the paper machine-readably stated; an `operator` value is a human
 * correction; the badge says which, because provenance is the audit trail the capability is FOR.
 *
 * THE ONE PRIMARY ACTION IS COMMIT: the accent is spent on Übernehmen and nowhere else. Committing
 * delegates to A17/E02, whose own capability the engine re-checks, so the button is pre-disabled with
 * a requires-bookkeeper tooltip when the actor lacks `post` rather than shown-then-rejected.
 *
 * ## ÜBERNEHMEN CREATES AND POSTS, IN ONE ACT (friction ledger F-03, J3.1, 2026-09-05)
 *
 * Measured on the golden ledger, the pane could not finish its own story: the engine refused
 * `needs_account` and the pane had no control to supply the account (C 9 against an ideal of 3, and
 * a detour over /bills for the "Buchen"). Now the pane carries the two pickers the commit needs, the
 * shared typeable combobox for the expense account (defaulted from the vendor's LAST bill, recognition
 * over recall) and a vendor picker whenever no vendor matched, and one press runs `capture_commit`
 * then `post_vendor_bill` back to back. The engine contract is unchanged: A31 still posts nothing
 * itself (its tripwire holds), the posting is A17's own verb called by this surface as the second
 * half of the person's one act, with its own idempotency key. Under an agent dial at `ask` that
 * second verb is what gets drafted; for the Studio seat it posts. A commit that succeeds but a post
 * that is refused leaves the draft bill in place and names the refusal, so nothing is lost.
 *
 * THE VORSTEUER IS DECIDED BEFORE THE ACT, NEVER DEFAULTED TO NOTHING (critic F3, 2026-09-05). The
 * engine falls back to a `tax_code` field the capture never proposes, so the one act used to post a
 * VAT-bearing bill gross with no code and no Vorsteuer leg, silently, where the two-step path had
 * left a draft a person could still correct. Now the pane carries the code as a third field and
 * defaults it the way it defaults the account: the vendor's newest POSTED bill's code (its "none"
 * counts as a decision too), else, when the capture carries a Swico `/32/` rate, the ONE active input
 * code whose effective rate on the invoice date equals it (`vat_preview`, the engine's own
 * resolution, so no statutory rate lives here; zero or several matches propose nothing, A31 §4). A
 * workspace with no VAT codes books without VAT and says so. When nothing can be defaulted the act
 * waits for the choice: the button is disabled and the consequence sentence says what is missing.
 * Whatever will post, the sentence names it ("mit Vorsteuer VST-M" / "ohne MWST").
 *
 * ## BUILT ON THE SHARED UI PRIMITIVES (D118 B2, 2026-08-24)
 *
 * The queue is the shared list (`useTableList`, D311) on `DataTable` (frame overflow, sticky header, density and the five states in
 * one place), row-click opening the selected capture; the per-row discard rides an actions column via
 * the shared `OverflowMenu`. The page header and the drop affordance are the shared `SurfaceHeader`,
 * and the review moved from a persistent second column into the shared `DetailDrawer`, which adds the
 * focus trap, Escape and scrim the bespoke split panel lacked, and gives the queue the full width
 * until a document is opened. The surface-specific styling that survives is the drop zone, the status
 * badges, the field key/value table and its provenance/confidence badges, and the commit target set.
 *
 * The FIELD-LEVEL provenance (qr / swico / operator, per value) is this capability's own concept and
 * stays; it is not the C3 `Provenance` component, which records who/agent/when for a whole record and
 * has no actor in this read model, so C3 is not adopted here. The one `ConsequenceLine` (C4) is the
 * posting half's (`post_vendor_bill`): the capture verbs themselves carry no dial consequence
 * sentence. No `FilterBar`: the queue has no search; its two columns sort and filter in their heads.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { usePageParams } from '../../lib/addressState';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useCan, CAP } from '../../lib/capabilities';
import { useT, formatMoney, formatDate } from '../../i18n';
import { DateField } from '../../components/DateField';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { EmptyState, NoWorkspaceState, PermissionDenied, refusalText } from '../../components/states';
import { DataTable } from '../../components/DataTable';
import { TableGear, useTableList, type TableColumn } from '../../components/TableList';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { DetailDrawer } from '../../components/DetailDrawer';
import { BelegPreview } from '../../components/BelegPreview';
import { useBookAgain } from '../../components/BookAgain';
import { FigureTrustLine } from '../../components/FigureTrust';
import { STALE_FIGURE_ERRORS, confirmEntryOf, hasUnshowableText, engineFieldsOfRead, type ConfirmEntry } from '../../lib/expectedFigures';
import { Select } from '../../components/Select';
import { Field } from '../../components/Field';
import { FileDrop } from '../../components/FileDrop';
import { Status, type StatusKind } from '../../components/Status';
import { AccountCombobox, Combobox, type ComboboxOption } from '../../components/AccountCombobox';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { COMMIT_TARGET_CLASS, useCommitAck } from '../../lib/motion';
import { detectSwissQrText } from './qrDetect';
import { BelegeingangLine } from './BelegeingangLine';
import './Capture.css';
import { bookDayOf } from '../../lib/bookDay';
import { billHref } from '../../lib/addresses';

interface CaptureField {
  id?: string;
  key: string;
  value: unknown;
  provenance: string;
  confidence: string;
  superseded: boolean;
  /** A31 §0a: set when a supplied QR payload wrote this row (the value was decoded, not typed). */
  qrPayloadId?: string | null;
  /**
   * Why a superseded row is history. `discarded_with_bill`: a value typed for the PREVIOUS bill that a
   * different bill reset (owner decision 01.10.2026, "corrections belong to their bill").
   */
  supersededReason?: string | null;
}
/** One issue of the strict QR decoder (`qrbill/decode.ts`): the code is localised, the line shown. */
interface QrIssue {
  code: string;
  line: number | null;
}
interface CaptureRow {
  id: string;
  status: string;
  qrPresent: boolean;
  swicoPresent: boolean;
  createdAt: string;
  targetKind: string | null;
  targetId: string | null;
  fields?: CaptureField[];
  /** A41.1 (D184): the open or "Ohne Beleg" bank lines this receipt fits (list_captures), nearest first. */
  bankLineCandidates?: { bankTxnId: string; state: string; bookingDate: string; amountMinor: number; currency: string; counterparty: string | null }[];
  /**
   * A41.3 re-cut v2 (I-F): whether the live figures may back an unattended booking (`confirmed`: a person's
   * "Zahlen bestätigen"; `qr`: the receipt's Swiss QR code), null when not. Absent on an engine without it.
   */
  figuresTrust?: 'confirmed' | 'qr' | null;
  /** The document's sha256 and the engine fields (`get_capture`): what a confirmation sends back as it was read. */
  sha256?: string;
  engineFields?: Record<string, unknown>;
  /**
   * Round 5 of the approval race (R4-F1): the stamp of the live fields `get_capture` showed. The commit sends it as
   * `expectedCaptureFingerprint`, so fields another writer re-extracted since are refused `figures_changed`.
   */
  captureFingerprint?: string;
}

/** A41.1: "Passt zu Bankzeile vom 12.10.2026, CHF 89.90", with a link to that line (empty: nothing). */
function BankLineHint({ candidates }: { candidates: NonNullable<CaptureRow['bankLineCandidates']> }) {
  const t = useT();
  if (candidates.length === 0) return null;
  const first = candidates[0]!;
  return (
    <p className="capture__bankline" data-bank-line={first.bankTxnId}>
      {candidates.length === 1
        ? t('capture.bankLine.one', { date: formatDate(first.bookingDate), amount: formatMoney(Math.abs(first.amountMinor), first.currency) })
        : t('capture.bankLine.several', { count: candidates.length })}{' '}
      <Link className="link-inline" to={`/bank?line=${encodeURIComponent(first.bankTxnId)}`}>
        {t('capture.bankLine.open')}
      </Link>
    </p>
  );
}

function newKey(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `cap-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
}

/** Read a selected File as base64, without the data-URL prefix. */
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('read_failed'));
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

/** One line of the engine's proposed split of a two-rate bill (`needs_split.proposedSplit`). */
export interface SplitLine {
  rate: number;
  netMinor: number | null;
  grossMinor: number | null;
  suggestedTaxCode: string | null;
}

/** The proposal as the engine sends it; a line it cannot read is left out, never invented. */
export function parseSplit(raw: unknown): SplitLine[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((line) => {
    if (line === null || typeof line !== 'object') return [];
    const { rate, netMinor, grossMinor, suggestedTaxCode } = line as Record<string, unknown>;
    if (typeof rate !== 'number') return [];
    return [
      {
        rate,
        netMinor: typeof netMinor === 'number' ? netMinor : null,
        grossMinor: typeof grossMinor === 'number' ? grossMinor : null,
        suggestedTaxCode: typeof suggestedTaxCode === 'string' ? suggestedTaxCode : null,
      },
    ];
  });
}

/** A money field ({minor,currency}): its cell takes the shared `.t-money` (tabular, never wraps). */
function isMoneyValue(field: CaptureField): boolean {
  const v = field.value;
  return v !== null && typeof v === 'object' && 'minor' in (v as Record<string, unknown>);
}

/**
 * `figures_disagree`: the first failed check's difference, in the capture's currency, for the refusal sentence.
 * Any other refusal gets no params.
 */
function figuresDisagreeParams(body: { error: string }, fields: readonly CaptureField[]): { params?: Record<string, string> } {
  if (body.error !== 'figures_disagree') return {};
  const failed = (body as { failed?: unknown }).failed;
  const first = Array.isArray(failed) ? (failed[0] as { deltaMinor?: unknown } | undefined) : undefined;
  if (first === undefined || typeof first.deltaMinor !== 'number') return {};
  return { params: { delta: formatMoney(Math.abs(first.deltaMinor), currencyIn(fields)) } };
}

/** The currency an amount is in: its own, else the one the receipt states, else francs. */
function currencyIn(fields: readonly CaptureField[], own?: unknown): string {
  const live = (key: string): unknown => fields.find((f) => !f.superseded && f.key === key)?.value;
  const stated = [own, (live('amount') as { currency?: unknown } | null | undefined)?.currency, live('currency')];
  return (stated.find((c) => typeof c === 'string' && c.trim() !== '') as string | undefined) ?? 'CHF';
}

/** Render a money field ({minor,currency}) or a plain value through the shared P11 helpers. */
function renderValue(field: CaptureField, fields: readonly CaptureField[]): string {
  const v = field.value;
  if (v !== null && typeof v === 'object' && 'minor' in (v as Record<string, unknown>)) {
    const money = v as { minor: number; currency?: string };
    return formatMoney(money.minor, currencyIn(fields, money.currency));
  }
  if ((field.key === 'invoice_date' || field.key === 'due_date') && typeof v === 'string') {
    return formatDate(v);
  }
  if (field.key === 'vendor_address' && v !== null && typeof v === 'object') {
    // The structured creditor address as one postal line: "Talweg 7, 3000 Bern, CH".
    const a = v as { street?: string; buildingNumber?: string; postalCode?: string; town?: string; country?: string };
    const street = [a.street, a.buildingNumber].filter((x) => typeof x === 'string' && x !== '').join(' ');
    const place = [a.postalCode, a.town].filter((x) => typeof x === 'string' && x !== '').join(' ');
    return [street, place, a.country ?? ''].filter((x) => x !== '').join(', ');
  }
  return typeof v === 'string' ? v : JSON.stringify(v);
}

/** The tax-code kinds a purchase may carry: mirrors `purchaseTaxCodes` in `Bills/model.ts`. */
const PURCHASE_TAX_KINDS: readonly string[] = ['input', 'import', 'reverse_charge'];

interface PurchaseTaxCode {
  code: string;
  kind: string;
  rateBp: number;
  label: string | null;
}

/**
 * A Swico `/32/` rate ("8.1", "2.6") as basis points, by string decomposition (never a float):
 * "8.1" -> 810, "7.7" -> 770, "2.6" -> 260. Null for anything that is not a plain decimal.
 */
export function rateToBp(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(raw.trim());
  if (m === null) return null;
  const frac = (m[2] ?? '').padEnd(2, '0');
  return Number(m[1]) * 100 + Number(frac);
}

/** What the vendor was booked with last time: the newest bill's account, the newest POSTED bill's code. */
interface VendorUsual {
  accountId: string | null;
  /** `undefined` when the vendor has no posted bill; `null` when the newest posted bill carried no VAT. */
  taxCode: string | null | undefined;
}

/** The tax choice the pane sends: '' undecided (the act waits), 'none' books without VAT, else a code. */
const TAX_NONE = 'none';

/**
 * sp-exp-capture-studio (D240): an expense category as `expense_category_list` answers it, the subset the
 * "Spesen" target reads. A km or meal category is priced by quantity and carries no VAT (sp-km-no-vat).
 */
interface ExpenseCategory {
  id: string;
  label: string;
  defaultTaxCode: string | null;
  unit: string;
}

const captureKey = (row: CaptureRow): string => row.id;
const NO_CAPTURES: CaptureRow[] = [];

/** The shared Status vocabulary for a capture's state (K-22): waiting for a look, taken over, dropped. */
function captureStatusKind(status: string): StatusKind {
  if (status === 'committed') return 'success';
  if (status === 'discarded') return 'inactive';
  return 'warn';
}

export function Capture() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const canDrop = useCan(CAP.manageFiles);
  const canCommitBill = useCan(CAP.post);
  // A41.5: the original document's preview reads its bytes (F7: `read_master_data` AND `read_file_content`).
  const canReadMaster = useCan(CAP.readMasterData);
  const canReadContent = useCan(CAP.readFileContent);
  const canReadBytes = canReadMaster && canReadContent;
  const [params, setParams] = usePageParams();
  const selectedId = params.get('capture');

  const [rows, setRows] = useState<CaptureRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Err | null>(null);
  const [denied, setDenied] = useState(false);
  const [detail, setDetail] = useState<{ capture: CaptureRow; documentId: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [target, setTarget] = useState<'vendor_bill' | 'expense_line'>('vendor_bill');
  const [busy, setBusy] = useState(false);
  // F-03 (J3.1): the two pickers the commit needs, and the ledger they pick from.
  const [accounts, setAccounts] = useState<{ id: string; number: string; name: string }[]>([]);
  const [vendors, setVendors] = useState<ComboboxOption[]>([]);
  const [expenseAccountId, setExpenseAccountId] = useState('');
  const [vendorId, setVendorId] = useState('');
  // Critic F3: the purchase-side tax codes (null until `vat_codes` answered), the choice the act will
  // send, and the capture a person chose the code for by hand (a hand-picked code is never re-defaulted).
  const [taxCodes, setTaxCodes] = useState<PurchaseTaxCode[] | null>(null);
  const [taxChoice, setTaxChoice] = useState('');
  const taxHandPicked = useRef<string | null>(null);
  // sp-exp-capture-studio (D240): the "Spesen" target's category, from the workspace's category master.
  const [categories, setCategories] = useState<ExpenseCategory[]>([]);
  const [category, setCategory] = useState('');
  const usualCache = useRef(new Map<string, Promise<VendorUsual>>());
  // The Commit moment (D122 D-I): the queue row the commit just moved to "Übernommen" lands with
  // the decaying tint once the queue has refetched.
  const [justCommittedId, setJustCommittedId] = useState<string | null>(null);
  const [posted, setPosted] = useState<{ captureId: string; billId: string; posted: boolean } | null>(null);
  /**
   * D237 (kr-use-capture-date): the document shows no invoice date and the engine asked for one
   * (`needs_bill_date`), so the drawer asks for it instead of failing; the next commit sends it as the
   * target's `billDate`. Held with the capture it belongs to.
   */
  const [dateAsk, setDateAsk] = useState<{ captureId: string; date: string } | null>(null);
  /** D237 (kr-use-capture-multirate): a two-rate bill, refused `needs_split` with the engine's proposal. */
  const [splitAsk, setSplitAsk] = useState<{ captureId: string; proposal: SplitLine[] } | null>(null);
  // A31 §0a: the QR payload a person reads in (pasted from a phone scanner, or found by the browser in
  // an image capture at drop time), and what the strict decoder said about the last attempt.
  const [qrText, setQrText] = useState('');
  const [qrFound, setQrFound] = useState<{ captureId: string; text: string } | null>(null);
  const [qrOutcome, setQrOutcome] = useState<{ kind: 'errors' | 'warnings' | 'done'; issues: QrIssue[] } | null>(null);

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    setDenied(false);
    // One answer holds 500 receipts and says where to read on: the list shows every one, the oldest too. By id, because a
    // receipt that arrives between two pages moves the later one by a row.
    const read = new Map<string, CaptureRow>();
    for (let offset: number | null = 0; offset !== null; ) {
      const response = await client.call('list_captures', { workspaceId, ...(offset > 0 ? { offset } : {}) });
      if (isErr(response.body)) {
        if (response.body.error === 'permission_denied' || response.status === 403) setDenied(true);
        else setError(response.body);
        setLoading(false);
        return;
      }
      const page = response.body as { captures?: CaptureRow[]; nextOffset?: number | null };
      for (const row of page.captures ?? []) read.set(row.id, row);
      offset = typeof page.nextOffset === 'number' && page.nextOffset > offset ? page.nextOffset : null;
    }
    setRows([...read.values()]);
    setLoading(false);
  }, [client, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  // The pickers' sources, read once per workspace. Supplementary reads: a failure narrows to an empty
  // picker (the engine's needs_account / needs_vendor still names the gap), never to a dead surface.
  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    void (async () => {
      const [acc, con, vat, cat] = await Promise.all([
        client.call('list_accounts', { workspaceId }),
        client.call('list_contacts', { workspaceId }),
        client.call('vat_codes', { workspaceId }),
        client.call('expense_category_list', { workspaceId }),
      ]);
      if (!live) return;
      if (!isErr(cat.body)) {
        const rows = ((cat.body as { categories?: { id: string; label?: string; defaultTaxCode?: string | null; unit?: string; archived?: boolean }[] }).categories ?? [])
          .filter((c) => c.archived !== true)
          .map((c) => ({ id: c.id, label: c.label ?? c.id, defaultTaxCode: c.defaultTaxCode ?? null, unit: c.unit ?? 'amount' }));
        setCategories(rows);
      }
      // No codes (MWST not configured, or the read refused) means the bill books without VAT, stated.
      const codes = isErr(vat.body)
        ? []
        : ((vat.body as { taxCodes?: { code: string; kind: string; rateBp?: number; label?: string | null; active?: boolean }[] }).taxCodes ?? [])
            .filter((c) => c.active !== false && PURCHASE_TAX_KINDS.includes(c.kind))
            .map((c) => ({ code: c.code, kind: c.kind, rateBp: typeof c.rateBp === 'number' ? c.rateBp : 0, label: c.label ?? null }));
      setTaxCodes(codes);
      if (!isErr(acc.body)) {
        const rows = ((acc.body as { accounts?: { id: string; number: string; name: string; archived?: boolean }[] }).accounts ?? [])
          .filter((a) => a.archived !== true)
          .map((a) => ({ id: a.id, number: a.number, name: a.name }));
        setAccounts(rows);
      }
      if (!isErr(con.body)) {
        const rows = ((con.body as { contacts?: { id: string; name: string; partyRole?: string }[] }).contacts ?? [])
          .filter((c) => c.partyRole === 'vendor' || c.partyRole === 'both')
          .map((c) => ({ id: c.id, label: c.name }));
        setVendors(rows);
      }
    })();
    usualCache.current.clear();
    return () => {
      live = false;
    };
  }, [client, workspaceId]);

  /**
   * What the vendor was booked with last time (J3.1 step 2: "the expense account defaults to the
   * vendor's last one", and critic F3: the code too). ONE `list_vendor_bills` read filtered to the
   * vendor, newest bill date first, cached per vendor while the surface lives: the account comes off
   * the newest bill, the code off the newest POSTED bill (a draft's code is not yet a decision).
   */
  const usualFor = useCallback(
    (vendor: string): Promise<VendorUsual> => {
      const cached = usualCache.current.get(vendor);
      if (cached !== undefined) return cached;
      const pending = (async (): Promise<VendorUsual> => {
        const response = await client.call('list_vendor_bills', { workspaceId, vendorId: vendor });
        if (isErr(response.body)) return { accountId: null, taxCode: undefined };
        type Bill = { billDate?: string; expenseAccountId?: string; createdAt?: string; status?: string; taxCode?: string | null };
        const bills = [...((response.body as { bills?: Bill[] }).bills ?? [])].sort((a, b) =>
          `${b.billDate ?? ''}${b.createdAt ?? ''}`.localeCompare(`${a.billDate ?? ''}${a.createdAt ?? ''}`),
        );
        const newest = bills[0];
        const newestPosted = bills.find((b) => b.status === 'posted');
        return {
          accountId: typeof newest?.expenseAccountId === 'string' && newest.expenseAccountId !== '' ? newest.expenseAccountId : null,
          taxCode: newestPosted === undefined ? undefined : typeof newestPosted.taxCode === 'string' && newestPosted.taxCode !== '' ? newestPosted.taxCode : null,
        };
      })();
      usualCache.current.set(vendor, pending);
      return pending;
    },
    [client, workspaceId],
  );
  const lastAccountFor = useCallback(async (vendor: string) => (await usualFor(vendor)).accountId, [usualFor]);

  /**
   * The code the act will post with, or '' when the person has to say (critic F3). In order: no codes
   * at all books without VAT; the vendor's newest posted bill's code (its "none" included); the ONE
   * active input code whose effective rate on the invoice date equals the capture's Swico rate, read
   * through `vat_preview` so the engine resolves the rate (a zero-rate seed code like VST-M means the
   * Normalsatz of the supply date, and that arithmetic stays the engine's); else nothing.
   */
  const defaultTaxFor = useCallback(
    async (vendor: string, fields: readonly CaptureField[]): Promise<string> => {
      if (taxCodes === null) return '';
      if (taxCodes.length === 0) return TAX_NONE;
      if (vendor !== '') {
        const usual = await usualFor(vendor);
        if (usual.taxCode === null) return TAX_NONE;
        if (typeof usual.taxCode === 'string' && taxCodes.some((c) => c.code === usual.taxCode)) return usual.taxCode;
      }
      const live = (key: string) => fields.find((f) => f.key === key && !f.superseded)?.value;
      const wantBp = rateToBp(live('vat_rate'));
      if (wantBp === null) return '';
      const supplyDate = typeof live('invoice_date') === 'string' ? (live('invoice_date') as string) : undefined;
      const inputs = taxCodes.filter((c) => c.kind === 'input');
      const rates = await Promise.all(
        inputs.map(async (c) => {
          const preview = await client.call('vat_preview', {
            workspaceId,
            amountMinor: 10000,
            amountIsGross: false,
            taxCode: c.code,
            ...(supplyDate !== undefined ? { supplyDate } : {}),
          });
          return isErr(preview.body) ? null : (preview.body as { rateBp?: number }).rateBp ?? null;
        }),
      );
      const matches = inputs.filter((_, i) => rates[i] === wantBp);
      const only = matches[0];
      return matches.length === 1 && only !== undefined ? only.code : '';
    },
    [client, workspaceId, taxCodes, usualFor],
  );

  const loadDetail = useCallback(
    async (captureId: string) => {
      const response = await client.call('get_capture', { workspaceId, captureId });
      if (isErr(response.body)) {
        setDetail(null);
        return;
      }
      const body = response.body as unknown as { capture: CaptureRow; fields: CaptureField[]; documentId: string; captureFingerprint?: unknown };
      setDetail({
        capture: {
          ...body.capture,
          fields: body.fields,
          ...(typeof body.captureFingerprint === 'string' ? { captureFingerprint: body.captureFingerprint } : {}),
        },
        documentId: body.documentId,
      });
      const dt = body.fields.find((f) => f.key === 'doc_type' && !f.superseded);
      if (dt?.value === 'expense') setTarget('expense_line');
      // Seed the two pickers from the proposal: the matched vendor, the proposed account, and when
      // no account was proposed, the vendor's last one.
      const live = (key: string) => body.fields.find((f) => f.key === key && !f.superseded)?.value;
      const proposedVendor = typeof live('vendor_contact_id') === 'string' ? (live('vendor_contact_id') as string) : '';
      const proposedAccount = typeof live('expense_account_id') === 'string' ? (live('expense_account_id') as string) : '';
      setVendorId(proposedVendor);
      if (taxHandPicked.current !== body.capture.id) {
        taxHandPicked.current = null;
        setTaxChoice('');
        setCategory('');
      }
      if (proposedAccount !== '') setExpenseAccountId(proposedAccount);
      else if (proposedVendor !== '') setExpenseAccountId((await lastAccountFor(proposedVendor)) ?? '');
      else setExpenseAccountId('');
    },
    [client, workspaceId, lastAccountFor],
  );

  /** A41.3: "Zahlen bestätigen", a person's act (`confirm_capture_figures`, human-only in the engine). */
  const onConfirmFigures = useCallback(
    async (entry: ConfirmEntry) => {
      if (workspaceId === null) return;
      setBusy(true);
      setNotice(null);
      const response = await client.call('confirm_capture_figures', { workspaceId, captures: [entry], idempotencyKey: newKey() });
      setBusy(false);
      if (isErr(response.body)) {
        // The figures moved since this drawer showed them: show them again, ask again (never retry).
        if (STALE_FIGURE_ERRORS.has(response.body.error)) {
          await loadDetail(entry.captureId);
          setNotice(t('figureTrust.changed'));
          return;
        }
        setNotice(refusalText(t, response.body, { own: 'capture.error' }));
        return;
      }
      await loadDetail(entry.captureId);
    },
    [client, workspaceId, t, loadDetail],
  );

  // Critic F3: the code follows the vendor and the capture until a person picks it by hand for THIS
  // capture. Re-resolved whenever the vendor or the code list changes.
  useEffect(() => {
    if (detail === null || detail.capture.status !== 'needs_review' || taxCodes === null) return;
    const captureId = detail.capture.id;
    if (taxHandPicked.current === captureId) return;
    // sp-exp-capture-studio: a Spesen line takes its category's default code, the way the editor in
    // Personal does (no codes at all, a km or meal category, or a category without one: no VAT). No
    // category yet: the act waits for it, and the code with it.
    if (target === 'expense_line') {
      const cat = categories.find((c) => c.id === category);
      if (cat === undefined) setTaxChoice('');
      else if (taxCodes.length === 0 || cat.unit !== 'amount' || cat.defaultTaxCode === null) setTaxChoice(TAX_NONE);
      else setTaxChoice(taxCodes.some((c) => c.code === cat.defaultTaxCode) ? cat.defaultTaxCode : '');
      return;
    }
    let live = true;
    void (async () => {
      const code = await defaultTaxFor(vendorId, detail.capture.fields ?? []);
      if (live && taxHandPicked.current !== captureId) setTaxChoice(code);
    })();
    return () => {
      live = false;
    };
  }, [detail, vendorId, taxCodes, defaultTaxFor, target, category, categories]);

  // A vendor picked by hand brings its last account along, unless an account is already chosen.
  const onPickVendor = useCallback(
    async (id: string) => {
      setVendorId(id);
      if (id === '' || expenseAccountId !== '') return;
      const last = await lastAccountFor(id);
      if (last !== null) setExpenseAccountId(last);
    },
    [expenseAccountId, lastAccountFor],
  );

  useEffect(() => {
    if (selectedId !== null) void loadDetail(selectedId);
    else setDetail(null);
  }, [selectedId, loadDetail]);

  // A different capture opens with an empty QR field, unless the browser found a code in its image.
  // Keyed on the selection alone: reading the find through a ref keeps a successful read-in (which
  // clears the find) from wiping the outcome it just reported.
  const qrFoundRef = useRef(qrFound);
  qrFoundRef.current = qrFound;
  useEffect(() => {
    const found = qrFoundRef.current;
    setQrOutcome(null);
    setQrText(found !== null && found.captureId === selectedId ? found.text : '');
  }, [selectedId]);

  const onReadQr = useCallback(async () => {
    if (detail === null || workspaceId === null) return;
    const captureId = detail.capture.id;
    setBusy(true);
    setNotice(null);
    try {
      const fromImage = qrFound !== null && qrFound.captureId === captureId && qrFound.text === qrText;
      const response = await client.call('capture_extract', {
        workspaceId,
        captureId,
        // The person reads the payload in, so the values land as their assertion (operator); the
        // payload record keeps which reader produced the text.
        source: 'operator',
        qrPayload: qrText,
        decoder: fromImage ? 'studio-barcode-detector' : 'pasted',
        idempotencyKey: newKey(),
      });
      if (isErr(response.body)) {
        const body = response.body as unknown as { error: string; errors?: QrIssue[] };
        if (body.error === 'qr_payload_invalid') setQrOutcome({ kind: 'errors', issues: body.errors ?? [] });
        else setNotice(refusalText(t, response.body, { own: 'capture.error' }));
        return;
      }
      const warnings = (response.body as unknown as { qrPayload?: { warnings?: QrIssue[] } }).qrPayload?.warnings ?? [];
      setQrOutcome({ kind: warnings.length > 0 ? 'warnings' : 'done', issues: warnings });
      setQrFound(null);
      setQrText('');
      await load();
      await loadDetail(captureId);
    } finally {
      setBusy(false);
    }
  }, [client, detail, workspaceId, qrFound, qrText, load, loadDetail, t]);

  const select = useCallback(
    (id: string | null) => {
      const next = new URLSearchParams(params);
      if (id === null) next.delete('capture');
      else next.set('capture', id);
      setParams(next, { replace: true });
    },
    [params, setParams],
  );

  const onDrop = useCallback(
    async (file: File) => {
      if (workspaceId === null) return;
      setBusy(true);
      setNotice(null);
      try {
        const contentBase64 = await fileToBase64(file);
        const response = await client.call('capture_document', {
          workspaceId,
          contentBase64,
          mime: file.type || 'application/pdf',
          filename: file.name,
          idempotencyKey: newKey(),
        });
        if (isErr(response.body)) {
          setNotice(refusalText(t, response.body, { own: 'capture.error' }));
          return;
        }
        const body = response.body as unknown as { captureId: string | null; duplicate: boolean; booked?: boolean };
        // N02 (critic round 2): a receipt a booking already holds is not queued again.
        if (body.booked === true || body.captureId === null) {
          setNotice(t('capture.alreadyBooked'));
          await load();
          return;
        }
        if (body.duplicate) setNotice(t('capture.duplicate'));
        // A31 §0a item 12: an image whose QR code the browser can read pre-fills the paste field. A
        // pre-fill only: the person reads it in, so nothing machine-found is written unasked.
        const found = await detectSwissQrText(file);
        if (found !== null) {
          setQrFound({ captureId: body.captureId, text: found });
          setQrText(found);
        }
        await load();
        select(body.captureId);
      } finally {
        setBusy(false);
      }
    },
    [client, workspaceId, load, select, t],
  );

  const liveFields = useMemo(
    () => (detail?.capture.fields ?? []).filter((f) => !f.superseded && f.key !== 'doc_type'),
    [detail],
  );
  // The corrections a different bill discarded: history the reviewer must see before committing, so a
  // value they typed never vanishes silently when they read in the right bill.
  const discardedFields = useMemo(
    () => (detail?.capture.fields ?? []).filter((f) => f.superseded && f.supersededReason === 'discarded_with_bill' && f.key !== 'doc_type'),
    [detail],
  );

  // A41.3 re-cut v3: a capture whose receipt a person assigned to a bank line is refused `receipt_assigned`;
  // the dialog names the line, "Lösen", then the person commits again (never on its own).
  const { ask: askAssigned, dialog: assignedDialog } = useBookAgain();
  const commitRef = useRef<(retryKey?: string) => Promise<void>>(async () => undefined);
  const onCommit = useCallback(async (retryKey?: string) => {
    if (detail === null || workspaceId === null) return;
    setBusy(true);
    setNotice(null);
    try {
      const captureId = detail.capture.id;
      const askedDate = dateAsk !== null && dateAsk.captureId === captureId && dateAsk.date !== '' ? dateAsk.date : null;
      const response = await client.call('capture_commit', {
        workspaceId,
        captureId,
        target: {
          kind: target,
          ...(target === 'vendor_bill' && vendorId !== '' ? { vendorId } : {}),
          ...(target === 'vendor_bill' && expenseAccountId !== '' ? { expenseAccountId } : {}),
          // sp-exp-capture-studio: the Spesen line names its category and NO employee or claim: the
          // engine puts it on the caller's own newest open draft (one is made when none is open).
          ...(target === 'expense_line' && category !== '' ? { category } : {}),
          // The decided Vorsteuer: a code, or null for a receipt that carries no VAT. Never absent, so
          // the engine's fall-back to a field the capture never proposes is never taken.
          ...(taxChoice !== '' ? { taxCode: taxChoice === TAX_NONE ? null : taxChoice } : {}),
          // kr-use-capture-date: the invoice date the person named after the engine asked for it.
          ...(target === 'vendor_bill' && askedDate !== null ? { billDate: askedDate } : {}),
        },
        // Keyed on the capture, so a double press (or a retry after a refused post) replays the
        // commit and gets the ORIGINAL target back instead of a second draft. The person's act again after
        // "Lösen" is a new attempt under its own key: the refused one committed nothing.
        // A named date is a new question (the refused commit wrote nothing), so its own key.
        // Round 5 (R4-F1): the stamp of the fields shown, so a re-extraction since is refused, never drafted.
        ...(typeof detail.capture.captureFingerprint === 'string' ? { expectedCaptureFingerprint: detail.capture.captureFingerprint } : {}),
        idempotencyKey: `capture-commit:${captureId}${retryKey ?? ''}${askedDate !== null ? `:date-${askedDate}` : ''}`,
      });
      if (isErr(response.body)) {
        // kr-use-capture-date: no invoice date on the paper: ask for it here, never book today's.
        // Round 5 (R4-F1): the fields moved since the person read them: say so and show what stands now.
        if (response.body.error === 'figures_changed') {
          setNotice(t('capture.figuresChanged'));
          await loadDetail(captureId);
          return;
        }
        if (response.body.error === 'needs_bill_date') {
          setDateAsk({ captureId, date: askedDate ?? '' });
          setNotice(null);
          return;
        }
        // kr-use-capture-multirate: one paper, two rates: the engine's proposed split, as a list.
        if (response.body.error === 'needs_split') {
          setSplitAsk({ captureId, proposal: parseSplit(response.body.proposedSplit) });
        }
        if (
          askAssigned(response.body, async () => {
            await commitRef.current(`:again-${crypto.randomUUID()}`);
            return null;
          })
        )
          return;
        setNotice(refusalText(t, response.body, { own: 'capture.error', ...figuresDisagreeParams(response.body, detail.capture.fields ?? []) }));
        return;
      }
      const body = response.body as unknown as { targetKind: string; targetId: string; approvalFingerprint?: unknown };
      let didPost = false;
      if (body.targetKind === 'vendor_bill' && canCommitBill) {
        // The second half of the one act: A17's own posting verb, its own key, keyed on the capture
        // as well so a replay of the same act never posts twice. It carries the stamp of the draft the
        // commit just made from what the person reviewed, so a bill another writer changed in between is
        // refused approval_version_mismatch and books nothing (round 4).
        const stamp = typeof body.approvalFingerprint === 'string' ? { expectedFingerprint: body.approvalFingerprint } : {};
        const post = await client.call('post_vendor_bill', {
          workspaceId,
          vendorBillId: body.targetId,
          idempotencyKey: `capture-post:${captureId}`,
          ...stamp,
        });
        if (isErr(post.body)) {
          setNotice(post.body.error === 'approval_version_mismatch' ? t('bills.error.approvalVersionMismatch') : t('capture.postRefused'));
        } else didPost = (post.body as { status?: string }).status !== 'pending';
      }
      // The act just wrote the vendor's newest bill, so what "usual" means for this vendor changed:
      // drop the cached read so the vendor's next capture in this session defaults to the account
      // and code that were just posted (re-critic R2).
      if (vendorId !== '') usualCache.current.delete(vendorId);
      setPosted({ captureId, billId: body.targetId, posted: didPost });
      setJustCommittedId(captureId);
      await load();
      await loadDetail(captureId);
    } finally {
      setBusy(false);
    }
  }, [client, detail, workspaceId, target, vendorId, expenseAccountId, category, taxChoice, canCommitBill, load, loadDetail, t, askAssigned, dateAsk]);
  commitRef.current = onCommit;

  const onDiscard = useCallback(
    async (captureId: string) => {
      if (workspaceId === null) return;
      setBusy(true);
      try {
        await client.call('capture_discard', { workspaceId, captureId, idempotencyKey: newKey() });
        await load();
        if (selectedId === captureId) select(null);
      } finally {
        setBusy(false);
      }
    },
    [client, workspaceId, load, selectedId, select],
  );

  useCommitAck(justCommittedId, rows);

  const columns = useMemo<TableColumn<CaptureRow>[]>(
    () => [
      {
        key: 'createdAt',
        header: t('capture.col.received'),
        kind: 'date',
        name: true,
        value: (row) => bookDayOf(row.createdAt),
        render: (row) => <span className="t-num">{formatDate(bookDayOf(row.createdAt))}</span>,
      },
      {
        key: 'status',
        header: t('capture.col.status'),
        kind: 'status',
        value: (row) => t(`capture.status.${row.status}`),
        render: (row) => <Status kind={captureStatusKind(row.status)} label={t(`capture.status.${row.status}`)} />,
      },
    ],
    [t],
  );
  // `load` reads page after page until every receipt is here, so the list holds them all.
  const list = useTableList<CaptureRow>({ id: 'captures', columns, rows: rows ?? NO_CAPTURES, rowKey: captureKey, loads: 'all', defaultSort: { key: 'createdAt', dir: 'desc' } });

  if (workspaceId === null) return <NoWorkspaceState />;
  if (denied) return <PermissionDenied title={t('capture.route.title')} />;

  // The document's currency, for the proposed split's figures.
  const currencyOfDetail = currencyIn(liveFields);

  // K-13: the shared FileDrop in the header slot, the Studio's own "Beleg wählen" button, never the
  // browser's English "Choose File / No file chosen" in Arial.
  const dropAction = canDrop ? (
    <FileDrop
      variant="button"
      id="capture-file-input"
      label={t('capture.action.choose')}
      disabled={busy}
      onFiles={(files) => {
        const file = files[0];
        if (file !== undefined) void onDrop(file);
      }}
    />
  ) : undefined;

  return (
    <section className="capture" aria-labelledby="capture-title">
      <SurfaceHeader
        title={t('capture.route.title')}
        titleId="capture-title"
        {...(loading || error !== null ? {} : list.count)}
        help={<SurfaceHelp surface="Capture" />}
        actions={
          <>
            {dropAction}
            <TableGear />
          </>
        }
      />

      {/* N02 (D183): where receipts saved into the watched folder come from, and what last happened. */}
      {workspaceId !== null ? <BelegeingangLine workspaceId={workspaceId} /> : null}

      {notice !== null ? (
        <p className="capture__notice" role="status">
          {notice}
        </p>
      ) : null}

      <DataTable
        list={list}
        caption={t('capture.route.title')}
        loading={loading}
        error={error ?? undefined}
        onRetry={() => void load()}
        skeletonRows={4}
        onRowClick={(row) => select(row.id)}
        rowActions={(row) =>
          row.status === 'needs_review'
            ? [{ key: 'discard', label: t('capture.action.discard'), onSelect: () => void onDiscard(row.id), danger: true }]
            : []
        }
        rowActionsLabel={(row) => t('capture.rowActions', { row: formatDate(bookDayOf(row.createdAt)) })}
        rowLabel={(row) => `${formatDate(bookDayOf(row.createdAt))}, ${t(`capture.status.${row.status}`)}`}
        // K-24: the record open in the drawer is the current row (the selection pill), not a local
        // class with its own fill.
        isRowCurrent={(row) => row.id === selectedId}
        rowClassName={(row) => (row.id === justCommittedId ? COMMIT_TARGET_CLASS : undefined)}
        emptyState={
          <EmptyState
            title={t('capture.empty.queue')}
            hint={t('capture.empty.queueHint')}
            // UI pass 25.11.2026: the way forward is the same file picker as the header's "Beleg wählen".
            action={canDrop ? { label: t('capture.action.choose'), onClick: () => document.getElementById('capture-file-input')?.click() } : undefined}
          />
        }
      />

      {detail !== null ? (
        <DetailDrawer
          open
          onClose={() => select(null)}
          title={t('capture.review.title')}
          closeLabel={t('capture.action.back')}
          headerExtra={
            <Status
              kind={captureStatusKind(detail.capture.status)}
              label={t(`capture.status.${detail.capture.status}`)}
            />
          }
          footer={
            detail.capture.status === 'needs_review' ? (
              // K-08: the shared button ladder. Taking the bill over AND posting it is the commit of a
              // money write, so the tinted money-commit button under the consequence line above;
              // taking it over as a draft is the drawer's plain primary.
              <button
                type="button"
                className={target === 'vendor_bill' && canCommitBill ? 'btn btn--accent' : 'btn btn--primary'}
                data-money-commit={target === 'vendor_bill' && canCommitBill ? 'post_vendor_bill' : undefined}
                disabled={
                  busy ||
                  (target === 'vendor_bill' &&
                    (!canCommitBill ||
                      vendorId === '' ||
                      expenseAccountId === '' ||
                      taxChoice === '' ||
                      (dateAsk !== null && dateAsk.captureId === detail.capture.id && dateAsk.date === ''))) ||
                  (target === 'expense_line' && (category === '' || taxChoice === ''))
                }
                title={target === 'vendor_bill' && !canCommitBill ? t('capture.commit.requires') : undefined}
                onClick={() => void onCommit()}
              >
                {target === 'vendor_bill' && canCommitBill ? t('capture.action.commitAndPost') : t('capture.action.commit')}
              </button>
            ) : undefined
          }
        >
          {/* A41.5: the header's promise, the original document beside its fields (the browser's own viewer). */}
          {workspaceId !== null && canReadBytes ? (
            <BelegPreview key={detail.documentId} workspaceId={workspaceId} files={[{ fileId: detail.documentId, filename: '' }]} title={t('capture.original.ref')} compact />
          ) : (
            <p className="capture__docref">
              {t('capture.original.ref')}: {detail.documentId}
            </p>
          )}
          {/* A41.3 re-cut v2 (I-F): the figures' trust in glyph and words, "Zahlen bestätigen" while not trusted. */}
          {detail.capture.status === 'needs_review' && detail.capture.figuresTrust !== undefined && (
            <FigureTrustLine
              trust={detail.capture.figuresTrust}
              amountProvenance={liveFields.find((f) => f.key === 'amount')?.provenance ?? null}
              busy={busy}
              {...(hasUnshowableText(engineFieldsOfRead(detail.capture.engineFields) ?? {}) ? { blockedReason: t('figureTrust.unshowable') } : {})}
              onConfirm={(() => {
                // The engine fields of this very detail read, which the drawer's field table renders row by row.
                const entry = confirmEntryOf(detail.capture.id, detail.capture.sha256, detail.capture.engineFields);
                return canReadMaster && liveFields.some((f) => f.key === 'amount') && entry !== null ? () => void onConfirmFigures(entry) : null;
              })()}
            />
          )}
          <BankLineHint candidates={rows?.find((r) => r.id === detail.capture.id)?.bankLineCandidates ?? []} />

          <div className="capture__fields">
            {liveFields.length === 0 ? (
              <EmptyState
                title={t('capture.empty.fields')}
                hint={detail.capture.qrPresent ? t('capture.empty.fieldsHintManual') : t('capture.empty.fieldsHintNoqr')}
                // The way forward: the QR content field below (open while nothing is read).
                action={{ label: t('capture.qr.paste'), onClick: () => document.getElementById('capture-qr-text')?.focus() }}
              />
            ) : (
              <table>
                <tbody>
                  {liveFields.map((f) => (
                    <tr key={f.key}>
                      <th scope="row">{t(`capture.field.${f.key}`)}</th>
                      <td dir="ltr" className={isMoneyValue(f) ? 'capture__val t-money' : 'capture__val'}>{renderValue(f, liveFields)}</td>
                      <td>
                        <span
                          className="capture__prov"
                          aria-label={
                            typeof f.qrPayloadId === 'string'
                              ? `${t(`capture.provenance.${f.provenance}`)}, ${t('capture.provenance.viaQr')}`
                              : t(`capture.provenance.${f.provenance}`)
                          }
                        >
                          {t(`capture.provenance.${f.provenance}`)}
                          {typeof f.qrPayloadId === 'string' ? ` · ${t('capture.provenance.viaQr')}` : ''}
                        </span>{' '}
                        <span className="capture__conf">{t(`capture.confidence.${f.confidence}`)}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {discardedFields.length > 0 ? (
              <section className="capture__discarded" aria-labelledby="capture-discarded-title">
                <h3 id="capture-discarded-title" className="capture__discardedTitle">
                  {t('capture.discarded.title')}
                </h3>
                <p className="capture__discardedHint">{t('capture.discarded.hint')}</p>
                <ul>
                  {discardedFields.map((f, i) => (
                    <li key={f.id ?? `${f.key}-${i}`}>
                      <span>{t(`capture.field.${f.key}`)}</span>{' '}
                      <span className={isMoneyValue(f) ? 'capture__val t-money' : 'capture__val'}>{renderValue(f, liveFields)}</span>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </div>

          {detail.capture.status === 'needs_review' && canDrop ? (
            // A31 §0a: read the bill's QR code in when the file did not carry it as text. Open by
            // default only when there is nothing to review yet or the browser found a code.
            <details
              key={detail.capture.id}
              className="capture__qr"
              open={liveFields.length === 0 || (qrFound !== null && qrFound.captureId === detail.capture.id)}
            >
              <summary>{t('capture.qr.title')}</summary>
              <div className="capture__qrBody">
                {qrFound !== null && qrFound.captureId === detail.capture.id ? (
                  <p className="capture__qrNote" role="status">
                    {t('capture.qr.found')}
                  </p>
                ) : null}
                <Field label={t('capture.qr.label')} explain="qrText">
                  <textarea
                    id="capture-qr-text"
                    className="field capture__qrText"
                    rows={6}
                    spellCheck={false}
                    value={qrText}
                    aria-invalid={qrOutcome?.kind === 'errors'}
                    onChange={(event) => {
                      setQrText(event.target.value);
                      if (qrOutcome !== null) setQrOutcome(null);
                    }}
                  />
                </Field>
                {qrOutcome !== null ? (
                  <div className="capture__qrOutcome" role={qrOutcome.kind === 'errors' ? 'alert' : 'status'}>
                    <p>
                      {qrOutcome.kind === 'errors'
                        ? t('capture.error.qr_payload_invalid')
                        : qrOutcome.kind === 'warnings'
                          ? t('capture.qr.warningsTitle')
                          : t('capture.qr.done')}
                    </p>
                    {qrOutcome.issues.length > 0 ? (
                      <ul>
                        {qrOutcome.issues.map((issue, n) => (
                          <li key={`${issue.code}-${n}`}>
                            {issue.line !== null ? `${t('capture.qr.line', { line: issue.line })}: ` : ''}
                            {t(`capture.qr.issue.${issue.code}`)}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                ) : null}
                <button type="button" className="btn btn--secondary" disabled={busy || qrText.trim() === ''} onClick={() => void onReadQr()}>
                  {t('capture.qr.read')}
                </button>
              </div>
            </details>
          ) : null}

          {detail.capture.status === 'needs_review' ? (
            <>
              <fieldset className="capture__target">
                <legend>{t('capture.target.legend')}</legend>
                <label>
                  <input type="radio" name="target" checked={target === 'vendor_bill'} onChange={() => setTarget('vendor_bill')} />
                  {t('capture.target.bill')}
                </label>
                <label>
                  <input type="radio" name="target" checked={target === 'expense_line'} onChange={() => setTarget('expense_line')} />
                  {t('capture.target.expense')}
                </label>
              </fieldset>
              {/* F-03 (J3.1): the two answers the commit needs, asked HERE rather than refused after
                  the press. The vendor picker appears only when no vendor matched; the account is
                  pre-filled from the vendor's last bill and typeable by number. */}
              {target === 'vendor_bill' && (
                <div className="capture__pickers">
                  {vendorId === '' && (
                    <Field label={t('capture.pick.vendor')}>
                      <Combobox
                        id="capture-vendor"
                        ariaLabel={t('capture.pick.vendor')}
                        options={vendors}
                        value={vendorId}
                        onChange={(id) => void onPickVendor(id)}
                        placeholder={t('capture.pick.vendorPlaceholder')}
                        noMatchLabel={t('capture.pick.noVendor')}
                      />
                    </Field>
                  )}
                  <Field label={t('capture.pick.account')}>
                    <AccountCombobox
                      id="capture-account"
                      ariaLabel={t('capture.pick.account')}
                      accounts={accounts}
                      value={expenseAccountId}
                      onChange={setExpenseAccountId}
                      placeholder={t('capture.pick.accountPlaceholder')}
                      noMatchLabel={t('capture.pick.noAccount')}
                    />
                  </Field>
                  {/* Critic F3: the Vorsteuer, decided here and named below, never defaulted to nothing.
                      With no purchase codes at all there is nothing to pick and the bill books without
                      VAT, which the sentence states. */}
                  {taxCodes !== null && taxCodes.length > 0 && (
                    <Field label={t('capture.pick.tax')}>
                      <Select
                        id="capture-tax"
                        value={taxChoice}
                        onChange={(value) => {
                          taxHandPicked.current = detail.capture.id;
                          setTaxChoice(value);
                        }}
                        options={[
                          { value: '', label: t('capture.pick.taxChoose') },
                          { value: TAX_NONE, label: t('capture.pick.taxNone') },
                          ...taxCodes.map((c) => ({
                            value: c.code,
                            label: c.label !== null && c.label !== '' ? `${c.code}, ${c.label}` : c.code,
                          })),
                        ]}
                        ariaLabel={t('capture.pick.tax')}
                      />
                    </Field>
                  )}
                  {dateAsk !== null && dateAsk.captureId === detail.capture.id && (
                    <Field label={t('capture.pick.billDate')} id="capture-bill-date" info={t('capture.pick.billDateWhy')}>
                      <DateField
                        draft
                        value={dateAsk.date || null}
                        autoFocus
                        onChange={(iso) => setDateAsk({ captureId: detail.capture.id, date: iso ?? '' })}
                      />
                    </Field>
                  )}
                  {splitAsk !== null && splitAsk.captureId === detail.capture.id && splitAsk.proposal.length > 0 && (
                    <section className="capture__split" aria-labelledby="capture-split-title">
                      <h3 id="capture-split-title" className="capture__discardedTitle">
                        {t('capture.split.title')}
                      </h3>
                      <ul>
                        {splitAsk.proposal.map((line) => (
                          <li key={line.rate}>
                            <span>{t('capture.split.rate', { rate: line.rate })}</span>
                            {line.suggestedTaxCode !== null && <span>{line.suggestedTaxCode}</span>}
                            <span className="t-money">{line.netMinor === null ? '' : formatMoney(line.netMinor, currencyOfDetail)}</span>
                            <span className="t-money">{line.grossMinor === null ? '' : formatMoney(line.grossMinor, currencyOfDetail)}</span>
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}
                  {canCommitBill && (
                    <p className="capture__consequence">
                      {taxChoice === ''
                        ? t('capture.commit.consequenceNeedsTax')
                        : taxChoice === TAX_NONE
                          ? t('capture.commit.consequenceNoTax')
                          : t('capture.commit.consequenceWithTax', { code: taxChoice })}
                    </p>
                  )}
                  {canCommitBill && <ConsequenceLine verb="post_vendor_bill" />}
                </div>
              )}
              {/* sp-exp-capture-studio (D240): the Spesen line's category and the same Vorsteuer picker the
                  bill has; the code shows only where one can apply (not on a km or meal category). */}
              {target === 'expense_line' && (
                <div className="capture__pickers">
                  <Field label={t('capture.pick.category')}>
                    <Select
                      id="capture-category"
                      value={category}
                      onChange={(value) => {
                        setCategory(value);
                        if (taxHandPicked.current === detail.capture.id) taxHandPicked.current = null;
                      }}
                      placeholder={t('capture.pick.categoryChoose')}
                      options={categories.map((c) => ({ value: c.id, label: c.label }))}
                      ariaLabel={t('capture.pick.category')}
                    />
                  </Field>
                  {taxCodes !== null && taxCodes.length > 0 && categories.find((c) => c.id === category)?.unit === 'amount' && (
                    <Field label={t('capture.pick.tax')}>
                      <Select
                        id="capture-expense-tax"
                        value={taxChoice}
                        onChange={(value) => {
                          taxHandPicked.current = detail.capture.id;
                          setTaxChoice(value);
                        }}
                        options={[
                          { value: '', label: t('capture.pick.taxChoose') },
                          { value: TAX_NONE, label: t('capture.pick.taxNone') },
                          ...taxCodes.map((c) => ({
                            value: c.code,
                            label: c.label !== null && c.label !== '' ? `${c.code}, ${c.label}` : c.code,
                          })),
                        ]}
                        ariaLabel={t('capture.pick.tax')}
                      />
                    </Field>
                  )}
                </div>
              )}
            </>
          ) : (
            <p className="capture__committed" role="status">
              {posted !== null && posted.captureId === detail.capture.id && detail.capture.targetKind === 'vendor_bill'
                ? t(posted.posted ? 'capture.committed.posted' : 'capture.committed.drafted')
                : t(`capture.status.${detail.capture.status}`)}
              {detail.capture.targetKind === 'vendor_bill' && detail.capture.targetId !== null ? (
                <>
                  {' '}
                  <Link className="link-inline" to={billHref(detail.capture.targetId)}>{t('capture.committed.openBill')}</Link>
                </>
              ) : detail.capture.targetId !== null ? (
                `: ${detail.capture.targetId}`
              ) : (
                ''
              )}
            </p>
          )}
        </DetailDrawer>
      ) : null}
      {assignedDialog}
    </section>
  );
}
