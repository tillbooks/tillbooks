/**
 * The BillEditor drawer: capture a supplier bill, see exactly what it will book, and post it.
 *
 * THIS IS ALSO THE EXPENSE FORM A06 POSTS THROUGH (A17 §Stack-landing), which is why it is one drawer
 * and not two: an "expense" and a "supplier bill" are the same accounting event with the same three
 * questions (what did it cost, what Vorsteuer does it carry, which account does it belong to).
 *
 * EVERY FIGURE ON SCREEN IS THE ENGINE'S. The net / MWST / gross split is `vat_preview`'s answer for
 * exactly the amount and code in the fields, re-asked whenever either changes. Nothing here multiplies
 * a rate: A14 §4 rule 3 ("the GUI holds raw typed input and nothing else") is a money-path rule, and
 * A17 is on the money path. While the preview is in flight the figures DIM rather than showing the
 * last good ones as current, which is the same honesty `PaymentAllocator` holds to.
 *
 * THE PICKERS OFFER ONLY WHAT THE ENGINE WILL ACCEPT, so three of A17's rejections cannot be produced
 * from this surface at all:
 *
 *   - the vendor picker lists contacts with the vendor role, so `needs_vendor {party_role}` is
 *     unreachable (and the empty state says how to create one rather than leaving a dead select);
 *   - the account picker lists expense and asset accounts MINUS the four the engine books itself
 *     (2000 / 1170 / 1171 / 2200), so neither `not_an_expense_or_asset_account` nor `reserved_account`
 *     is reachable;
 *   - the MWST picker lists input-side codes only, so `needs_input_tax_code` is unreachable.
 *
 * That is A19's own "prevent at the control" rule, and it is worth stating because the alternative
 * (offer everything, explain the rejection afterwards) is what makes a form feel like a guessing game.
 *
 * TWO BUTTONS, AND ONLY ONE OF THEM IS THE ACCENT. **Buchen** posts (`record_expense`, one call, one
 * transaction). **Als Entwurf speichern** writes the draft and books nothing (`create_vendor_bill`).
 * The accent is spent on Buchen and on nothing else on this surface, per DESIGN.md's one-accent law.
 *
 * SALDO IS REPORTED, NEVER REFUSED. Under MWSTG Art. 37 the flat rate already imputes input tax, so
 * the expense books GROSS and nothing is separately reclaimed. `vat_preview` says `deductible:false`
 * and the preview panel says so in words, because an operator who expected a Vorsteuer line and does
 * not get one is entitled to know why before they post rather than after they file.
 *
 * ## BUILT ON THE SHARED DetailDrawer (D118 B2)
 *
 * The bespoke `BillDrawer` shell is gone: this is the shared `DetailDrawer`, which brings the focus
 * trap, Escape, the scrim, and the header/body/footer split the hand-rolled panel lacked. The write
 * actions moved from an inline row into the drawer's pinned `footer` (primary last, at the right
 * edge); a void bill has no actions, so its footer is omitted and the header close is the only exit.
 * The form, the posting preview, the A24 courtesy note and the D02 match panel stay in the scrolling
 * body unchanged. No provenance line (C3): the A17 read model names no actor, origin or trace, only
 * `createdAt`/`postedAt`, so there is nothing real to show. No `ConsequenceLine` (C4): every A17
 * write verb (`record_expense`, `post_vendor_bill`, `void_vendor_bill`, `create_vendor_bill`,
 * `attach_receipt`) carries a null `dialCapability`, so there is no engine consequence sentence.
 *
 * ## THE COMPOSER'S D152 RULES, APPLIED TO THE BILL (brand/DESIGN.md "Cognitive load")
 *
 * The order is what the paper bill says, then what TILL infers from it: Lieferant, Rechnungsdatum,
 * Rechnungsnummer, Betrag, Konto, and only then the inferred fields. Nothing new is asked of the engine
 * and no verb, payload key or guard changed: the inferred values are ordinary field values, on screen
 * and editable before the commit, sent exactly as a person who typed them by hand would have sent them.
 *
 *  - MWST COMES FROM THE ACCOUNT. Choosing the Konto sets the code to that account's default when the
 *    workspace offers it as a purchase code (`defaultCodeFor`, the composer's own function), and the
 *    Vorsteuer control appears only on an account that can carry one (`isTaxBearing`, the composer's
 *    predicate: an Erfolgskonto or an asset account 12xx or 14xx to 17xx, Vorräte and Anlagevermögen, owner D152
 *    point 5 as widened on 04.10.2026). "Keine MWST"
 *    stays one pick away and posts exactly what an empty code always posted (no `taxCode` key).
 *  - KOSTENSTELLE AND PROJEKT ONLY WHERE THE ACCOUNT ALLOWS THEM (`costCenterAllowed`, the composer's
 *    rule), behind "+ Kostenstelle" and "+ Projekt". A changed account clears both and resets the code,
 *    exactly as the composer's `withSatzAccount` does: a value chosen for one account never rides
 *    silently onto another, and a control that is not on screen never carries a value. A stored value
 *    is always on screen, so it can be seen before it posts.
 *  - FÄLLIG COMES FROM THE VENDOR'S ZAHLUNGSFRIST, else the workspace default (D163, the Firmenprofil's
 *    Standard-Zahlungsfrist, read from `get_company_profile`), else the bill date: `defaultDueDate`, the
 *    engine's own derivation, mirrored and held to it by a root test. Shown once a vendor is chosen and
 *    editable. Clearing it sends no `dueDate`, which is what a blank field always sent, and the hint
 *    under the empty field names the date the engine will then store.
 *  - The explanations sit behind (i) buttons (the shared Tooltip, `aria-describedby`): the Fälligkeit's
 *    source, why a posted bill is frozen, why Saldo books no Vorsteuer. The split is one line.
 *
 * A DRAFT IS EDITED IN PLACE (D237, round 2): its fields stay live and "Speichern" sends them to
 * `update_vendor_bill_draft`, the currency and rate included; Buchen saves an edited draft first, so what
 * posts is what is on screen. A POSTED bill is read-only and keeps its one live field, the Beleg
 * (`attach_receipt`); its coding is corrected without a storno under Mehr (`BillCorrections`).
 *
 * THE SECOND PERSON (D237, US-A17.17). When `bills.approval_threshold_minor` is above 0, a draft read by
 * someone other than its drafter offers "Freigeben und buchen" (`approve_vendor_bill`) and "Zurückschicken"
 * with a required reason (`reject_vendor_bill`); a send-back's reason shows on the draft. The drafter is
 * the actor of the bill's `create` event; the engine's own `approval_by_drafter` decides either way.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { useKept, useKeptDay, useKeptForm } from '../../lib/useKeptForm';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatDate, formatMoney } from '../../i18n';
import { DateField } from '../../components/DateField';
import { ErrorBanner, Skeleton, refusalText } from '../../components/states';
import { Note } from './BillPanel';
import { IconButton } from '../../components/IconButton';
import { Field } from '../../components/Field';
import { focusFirstInvalid } from '../../components/useFocusTrap';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Select } from '../../components/Select';
import { useIdempotencyKey } from '../../lib/idempotency';
import { useSetting } from '../../lib/useSetting';
import { useCan, useCapabilities, CAP } from '../../lib/capabilities';
import { termsWords } from '../../lib/paymentTerms';
import { optionalReason, useAskReason } from '../../lib/useAskReason';
// kr-head-preview-ccy: the base equivalent of a foreign bill is the ENGINE's own conversion (the
// function `postEntry` books a foreign side total with), imported, never a second multiplication here.
import { convertMinor, parseRate } from '../../../../src/core/fx/rateMath.js';
// The composer's own D152 rules, imported rather than restated, so the bill and the Buchungssatz can
// never disagree about which account carries MWST or which code an account brings with it.
import { bankLedgerIdsOf, markBankLedgers } from '../Journal/composerPayload';
import { defaultCodeFor } from '../Journal/composerModel';
import { PlusGlyph } from '../Journal/glyphs';
// D02: the 3-way-match panel, a self-contained D02-owned affordance embedded here for a posted bill.
// A17's detail is not refactored, only given this one mount (spec §6, cross-ref D02 §6).
import { BillMatchPanel } from '../Purchasing/BillMatchPanel';
import { LandedCostFromBill } from '../LandedCosts/LandedCostFromBill';
import { useNewOwnFields } from '../Customization/NewOwnFields';
import { LinkedFiles } from '../Files/LinkedFiles';
import { EvvSlot } from '../GoodsReceipt/EvvSlot'; // D236 ek-ch-evv (area 06's seam): the eVV of a posted bill.
import { BillHistory, parseHistory } from './BillHistory';
import { BillCorrections } from './BillCorrections';
import { CodingChip } from './CodingChip';
import { TypoMark, useBillTypos } from './billTypo';
import {
  defaultDueDate,
  dueDateBasis,
  expenseAccounts,
  minorToInput,
  parseAmountToMinor,
  parseVatPreview,
  purchaseTaxCodes,
  todayIso,
  type AccountOption,
  type CostCenterOption,
  type ProjectOption,
  type TaxCodeOption,
  type VatPreview,
  type VendorBill,
  type VendorOption,
} from './model';
import { holdMoved } from './holdCheck';

export interface BillEditorProps {
  /** The bill being viewed, or null to capture a new one. An existing bill is read-only. */
  bill: VendorBill | null;
  onClose: () => void;
  /**
   * Called after a successful write with the bill it concerned (the posted bill's id, or the id
   * the engine answered for a capture), so the list lands THAT row with the Commit moment (D122
   * D-I). Nothing when the answer named no bill.
   */
  onSaved: (billId?: string) => void;
  /**
   * Open another bill in the drawer: the bill an `idempotency_key_conflict` names, so a person whose
   * capture already landed (its answer lost) reviews THAT bill instead of capturing a second one.
   */
  onOpenBill?: (billId: string) => void;
  /**
   * A change that keeps the drawer open landed (a saved draft, a correction of a posted bill): the list
   * re-reads, and the drawer shows the bill as the engine now holds it.
   */
  onChanged?: (billId: string) => void;
  /** A49: "Gutschrift erfassen" from this bill, its credit form with the bill prefilled. */
  onCreateCredit?: (billId: string) => void;
  /** D340: what stayed with the bill this draft replaces, by the engine's names. */
  leftBehind?: readonly string[];
}

/**
 * kr-head-currency: the currencies a bill can be captured in from the Studio (US-A17.1). The book's
 * own currency is always first; the engine converts any of them at the rate the bill carries or the
 * rate on file for its date, and refuses `needs_fx_rate` when there is none.
 */
export const BILL_CURRENCIES = ['CHF', 'EUR', 'USD'] as const;

interface Options {
  /** The book's own currency (`get_company_profile.baseCurrency`): a bill in it converts nothing. */
  baseCurrency: string;
  /**
   * kr-head-currency (form group `currency`, `auto`): the workspace has a bank account or a vendor in
   * another currency than the book's, so the currency and rate fields are offered on every capture.
   * A book with none sees no currency group (US-A17.9 Empty).
   */
  foreignBook: boolean;
  /**
   * US-A17.8: every open account, for the Ausbuchung of a migrated bill (the offset is any account,
   * the opening balance account first), never only the expense accounts the capture offers.
   */
  allAccounts: { id: string; number: string; name: string }[];
  vendors: VendorOption[];
  /**
   * D163: the workspace default Zahlungsfrist (`get_company_profile.defaultPaymentTermsDays`), or null
   * when none is set. A vendor with no terms of its own falls due after it, in the engine and here.
   */
  workspaceTermsDays: number | null;
  workspaceTermsRule: string | undefined;
  accounts: AccountOption[];
  taxCodes: TaxCodeOption[];
  costCenters: CostCenterOption[];
  projects: ProjectOption[];
}

/** How stored terms are counted, as the engine names it: absent for plain days. */
function ruleOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** A whole, non-negative day count, or null: the only shape a Zahlungsfrist can take. */
function termsOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** An (i) beside a value: the sentence that explains it, on hover and focus, named by `aria-describedby`. */
function InfoTip({ label, children }: { label: string; children: ReactNode }) {
  return <IconButton icon="info" small name={label} context={children} />;
}

export function BillEditor({ bill, onClose, onSaved, onOpenBill, onChanged, onCreateCredit, leftBehind = [] }: BillEditorProps) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();

  /**
   * A24, and the same courtesy `EntryDrawer` extends: every A17 write gates on `post` (the draft
   * included, because an actor who can draft has already decided what will be booked), so the write
   * controls below are PRE-disabled with the reason in words rather than shown and then rejected.
   * `useCan` fails open while `whoami` is unresolved: the engine's `ctxAction` gate is the one that
   * decides, and it does not consult this line.
   */
  const canPost = useCan(CAP.post);
  const holdsCancel = useCan(CAP.cancelBookings);
  // Discarding a draft cancels no booking.
  const canVoid = canPost && (bill?.status === 'draft' || holdsCancel);
  /**
   * kr-list-void: Stornieren (and Entwurf verwerfen, the same verb on a draft) asks first, in place in
   * the drawer, and offers an optional reason exactly when the workspace setting `audit.ask_reason` is
   * `optional` (D204: never mandatory, never in front of the button). The reason goes to
   * `void_vendor_bill` as `reason`.
   */
  const askReason = useAskReason();
  const [confirmVoid, setConfirmVoid] = useState(false);
  const [voidReason, setVoidReason] = useState('');
  /**
   * US-A17.8 (kr-use-migrated-void): a bill carried forward at the cutover posted nothing of its own,
   * so its storno is the Ausbuchung against 2000 (`write_off_migrated_vendor_bill`): the offset account
   * and the reason the verb requires. Chosen from `origin`, or when the engine answers
   * `migrated_needs_writeoff` to a plain storno.
   */
  const [writeOffNeeded, setWriteOffNeeded] = useState(false);
  const [offsetAccountId, setOffsetAccountId] = useState('');
  /**
   * US-A18.13 (kr-pay-hold-bill): the Zahlungssperre. `holdOpen` shows the one reason field the verb
   * requires (a hold names why, so whoever releases it knows); releasing asks nothing.
   */
  const canPay = useCan(CAP.pay);
  const [holdOpen, setHoldOpen] = useState(false);
  const [holdReason, setHoldReason] = useState('');

  // A draft is edited in place (`update_vendor_bill_draft`); a posted or void bill is read-only. See the header.
  const readOnly = bill !== null && bill.status !== 'draft';
  const isDraft = bill !== null && bill.status === 'draft';
  // US-D00.14a: a draft with lines keeps its account, amount and VAT code on them; the head shows them, and sends none.
  const hasLines = (bill?.lineCount ?? 0) > 0;
  const lineOwned = readOnly || hasLines;

  const kept = useKeptForm(workspaceId, 'bills.new', {
    on: bill === null,
    // The person calls it another bill, lets it go or takes it back: what was said about the earlier save goes with it.
    onAct: () => {
      setFailure(null);
      setCaptured(null);
    },
  });
  const [vendorId, setVendorId] = useKept(kept, 'vendorId', bill?.vendorId ?? '');
  const [billDate, setBillDate] = useKeptDay(kept, 'billDate', bill?.billDate ?? todayIso());
  /**
   * The Fälligkeit the person (or the stored bill) set, or null while it follows the vendor's
   * Zahlungsfrist. An empty string is a cleared field and sends no `dueDate`, as a blank field always did.
   */
  const [dueOverride, setDueOverride] = useKept<string | null>(kept, 'dueOverride', bill === null ? null : (bill.dueDate ?? ''));
  const [vendorReference, setVendorReference] = useKept(kept, 'vendorReference', bill?.vendorReference ?? '');
  const [amount, setAmount] = useKept(
    kept,
    'amount',
    bill === null ? '' : minorToInput(bill.amountIsGross ? bill.grossMinor : bill.netMinor),
  );
  const [amountIsGross, setAmountIsGross] = useKept(kept, 'amountIsGross', bill?.amountIsGross ?? true);
  /**
   * US-A17.7 (kr-use-null-code): the MWST code the person chose, `none` being "keine MWST" chosen on
   * purpose, and '' nothing chosen yet (the engine refuses that with `needs_tax_code`). A stored bill
   * without a code reads as `none`, which is what it booked.
   */
  const [taxCode, setTaxCode] = useKept(kept, 'taxCode', bill === null ? '' : (bill.taxCode ?? 'none'));
  const [expenseAccountId, setExpenseAccountId] = useKept(kept, 'expenseAccountId', bill?.expenseAccountId ?? '');
  const [costCenterId, setCostCenterId] = useKept(kept, 'costCenterId', bill?.costCenterId ?? '');
  const [projectId, setProjectId] = useKept(kept, 'projectId', bill?.projectId ?? '');
  const [receiptRef, setReceiptRef] = useKept(kept, 'receiptRef', bill?.receiptRef ?? '');
  /**
   * D237 (kr-head-supply-date, kr-head-note): the rarer head fields behind one "Mehr Angaben" toggle, open when the
   * bill already carries one. An empty field sends nothing (the supply date then follows the bill date).
   */
  const [supplyOverride, setSupplyOverride] = useKept(kept, 'supplyOverride', bill?.supplyDate !== null && bill?.supplyDate !== undefined && bill.supplyDate !== bill.billDate ? bill.supplyDate : '');
  const [billTitle, setBillTitle] = useKept(kept, 'billTitle', bill?.title ?? '');
  const [note, setNote] = useKept(kept, 'note', bill?.note ?? '');
  const [moreOpen, setMoreOpen] = useState(supplyOverride !== '' || billTitle !== '' || note !== '');
  /**
   * kr-head-currency: the currency the person picked, or null while it follows the vendor's own
   * currency (else the book's). `fxRate` is the rate shown; `rateTyped` says the person typed it, and
   * only a typed rate is sent: an untouched field shows the rate the engine itself resolves for the
   * bill date, so what is shown is what the engine books either way.
   */
  const [currencyChoice, setCurrencyChoice] = useKept<string | null>(kept, 'currencyChoice', bill === null ? null : bill.currency);
  /** The currency an untouched field showed for this vendor: found again the bill keeps it, whatever the vendor has by then. */
  const [shownCurrency, setShownCurrency] = useKept<{ vendorId: string; currency: string } | null>(kept, 'shownCurrency', null);
  const [typedRate, setTypedRate] = useKept(kept, 'fxRate', bill?.fxRate ?? '');
  // A draft's stored rate is the person's own and is kept (and re-sent) as typed.
  const [rateTyped, setRateTyped] = useKept(kept, 'rateTyped', bill !== null && bill.status === 'draft' && bill.fxRate !== null);
  // The rate on file is read again for the entry on screen and never kept with it: it is nobody's typing.
  const [fileRate, setFileRate] = useState(bill?.fxRate ?? '');
  const fxRate = rateTyped ? typedRate : fileRate;
  const [rateAsOf, setRateAsOf] = useState<string | null>(null);
  // "+ Kostenstelle", "+ Projekt" and "+ Beleg" were pressed: the control shows, empty.
  const [costCenterOpen, setCostCenterOpen] = useState(false);
  const [projectOpen, setProjectOpen] = useState(false);
  const [receiptOpen, setReceiptOpen] = useState(false);
  // The control a "+" just opened takes the focus, so the keyboard lands where the button was.
  const [focusId, setFocusId] = useState<string | null>(null);
  useEffect(() => {
    if (focusId === null) return;
    document.getElementById(focusId)?.focus();
    setFocusId(null);
  }, [focusId]);
  // A stored bill shows and changes its own fields where it stands open, each with a click.
  const own = useNewOwnFields(workspaceId, 'vendor_bill', kept, 'name', bill === null);
  const ownNow = useRef(own);
  ownNow.current = own;
  const formRef = useRef<HTMLDivElement>(null);
  const [invalidTick, setInvalidTick] = useState(0);
  useEffect(() => {
    if (invalidTick > 0 && formRef.current !== null) focusFirstInvalid(formRef.current);
  }, [invalidTick]);

  const [options, setOptions] = useState<Options | null>(null);
  const [optionsError, setOptionsError] = useState<Err | null>(null);
  const [preview, setPreview] = useState<VatPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Err | null>(null);
  /**
   * The bill this capture already created, when the engine says so: a key conflict names it, or a success
   * answered for a capture whose earlier attempt (with other fields) may have landed. The drawer then says
   * "Diese Rechnung ist schon erfasst." and offers to open THAT bill instead of closing or capturing again.
   */
  const [captured, setCaptured] = useState<string | null>(null);
  /** The field sets of capture attempts whose answer was lost, with the key each was sent under: they may have landed. */
  const uncertainCaptures = useRef(new Map<string, unknown>());

  /**
   * False once the drawer is gone. The list remounts the drawer on a workspace switch (it is keyed by
   * the workspace), so an answer that arrives after that speaks nowhere: it neither closes the new
   * workspace's drawer nor re-reads its list.
   */
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const amountMinor = parseAmountToMinor(amount);

  /**
   * A POSTED bill's coding follows the engine: after a correction (`BillCorrections`) the list re-reads
   * and the drawer shows the account, cost centre, code and reference the bill now carries.
   */
  useEffect(() => {
    if (bill === null || bill.status === 'draft') return;
    setVendorReference(bill.vendorReference ?? '');
    setTaxCode(bill.taxCode ?? 'none');
    setExpenseAccountId(bill.expenseAccountId);
    setCostCenterId(bill.costCenterId ?? '');
  }, [bill]);

  /**
   * D237 (US-A17.17): the second person. The threshold is the workspace setting (0, the default, is off);
   * the drafter is the actor of the bill's `create` event. Read only for a draft.
   */
  const { whoami } = useCapabilities();
  const actor = whoami?.actor ?? null;
  const [threshold, setThreshold] = useState(0);
  /**
   * D237 (kr-line-retention): the Garantierückbehalt field, offered only when the workspace names a retention
   * account (`bills.retention_account`, empty is off). Empty sends nothing; the engine prices and freezes it.
   */
  const [retentionOn, setRetentionOn] = useState(false);
  const [retention, setRetention] = useKept(kept, 'retention', bill !== null && bill.retentionMinor > 0 ? (bill.retentionMinor / 100).toFixed(2) : '');
  // One typed into a new bill always shows and always travels, also when the setting could not be read: it never leaves the bill unsaid.
  const retentionShown = retentionOn || (bill === null && kept.stands('retention', retention.trim() !== ''));
  const retentionMinor = retention.trim() === '' ? null : parseAmountToMinor(retention);
  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    void client.call('settings_get', { workspaceId, key: 'bills.retention_account' }).then((response) => {
      if (!live || isErr(response.body)) return;
      const setting = (response.body as { setting?: { key?: unknown; value?: unknown } }).setting;
      setRetentionOn(setting?.key === 'bills.retention_account' && typeof setting.value === 'string' && setting.value.trim() !== '');
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  /**
   * D340 (bills-vat): the VAT as the paper prints it, in one string tied to the figures it was typed beside. When the
   * amount, its reading, the code or the day of supply moves, the tie breaks and the computed VAT stands again, as the engine rules.
   */
  const [vatMax, setVatMax] = useState(0);
  const [vatOpen, setVatOpen] = useState(false);
  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    void client.call('settings_get', { workspaceId, key: 'bills.vat_change_max_rappen' }).then((response) => {
      if (!live || isErr(response.body)) return;
      const setting = (response.body as { setting?: { key?: unknown; value?: unknown } }).setting;
      setVatMax(setting?.key === 'bills.vat_change_max_rappen' && typeof setting.value === 'number' ? setting.value : 0);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  const [drafter, setDrafter] = useState<string | null>(null);
  useEffect(() => {
    if (workspaceId === null || bill === null || bill.status !== 'draft') return undefined;
    let live = true;
    void client.call('settings_get', { workspaceId, key: 'bills.approval_threshold_minor' }).then((response) => {
      if (!live || isErr(response.body)) return;
      const value = (response.body as { setting?: { value?: unknown } }).setting?.value;
      setThreshold(typeof value === 'number' && value > 0 ? value : 0);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, bill]);
  useEffect(() => {
    if (workspaceId === null || bill === null || bill.status !== 'draft' || threshold === 0) return undefined;
    let live = true;
    void client.call('get_vendor_bill_history', { workspaceId, vendorBillId: bill.id }).then((response) => {
      if (!live || isErr(response.body)) return;
      setDrafter(parseHistory(response.body).find((event) => event.kind === 'create')?.actor ?? null);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, bill, threshold]);
  const approvalOn = isDraft && threshold > 0;
  // The second person is anyone but the drafter; while either is unknown the engine decides.
  const secondPerson = approvalOn && !(actor !== null && drafter !== null && actor === drafter);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (workspaceId === null) return;
      const [contacts, accounts, codes, centers, projects, banks, profile] = await Promise.all([
        client.call('list_contacts', { workspaceId }),
        client.call('list_accounts', { workspaceId }),
        client.call('vat_codes', { workspaceId }),
        client.call('list_cost_centers', { workspaceId }),
        client.call('project_list', { workspaceId }),
        // Each Bankkonto's own ledger account never offers MWST (critic L2). Not a required read: a failed
        // one marks none, and the capture still works.
        client.call('list_bank_accounts', { workspaceId }),
        // D163: the workspace default Zahlungsfrist. A REQUIRED read: without it the Fälligkeit shown
        // (and the date the hint promises for an empty field) could differ from what the engine stores.
        client.call('get_company_profile', { workspaceId }),
      ]);
      if (cancelled) return;
      for (const response of [contacts, accounts, codes, centers, projects, profile]) {
        if (isErr(response.body)) {
          setOptionsError(response.body);
          return;
        }
      }
      const rawContacts = (contacts.body as { contacts?: unknown }).contacts;
      const rawAccounts = (accounts.body as { accounts?: unknown }).accounts;
      const rawCodes = (codes.body as { taxCodes?: unknown }).taxCodes;
      const rawCenters = (centers.body as { costCenters?: unknown }).costCenters;
      const rawProjects = (projects.body as { projects?: unknown }).projects;
      const rawProfile = (profile.body as { profile?: { defaultPaymentTermsDays?: unknown; defaultPaymentTermsRule?: unknown; baseCurrency?: unknown } }).profile;
      const book = typeof rawProfile?.baseCurrency === 'string' && rawProfile.baseCurrency !== '' ? rawProfile.baseCurrency : 'CHF';
      const rawBanks = isErr(banks.body) ? [] : (banks.body as { bankAccounts?: unknown }).bankAccounts;
      const otherCurrency = (value: unknown) => typeof value === 'string' && value !== '' && value !== book;
      const foreignBook =
        (Array.isArray(rawBanks) ? rawBanks : []).some((b) => otherCurrency((b as { currency?: unknown }).currency)) ||
        (Array.isArray(rawContacts) ? rawContacts : []).some((c) => otherCurrency((c as { defaultCurrency?: unknown }).defaultCurrency));
      setOptions({
        baseCurrency: book,
        foreignBook,
        allAccounts: (Array.isArray(rawAccounts) ? rawAccounts : [])
          .map((a) => a as { id?: unknown; number?: unknown; name?: unknown; archived?: unknown })
          .filter((a) => a.archived !== true)
          .map((a) => ({ id: String(a.id ?? ''), number: String(a.number ?? ''), name: String(a.name ?? '') }))
          .filter((a) => a.id !== ''),
        workspaceTermsDays: termsOf(rawProfile?.defaultPaymentTermsDays),
        workspaceTermsRule: ruleOf(rawProfile?.defaultPaymentTermsRule),
        // The VENDOR role, and `both` with it: a party can be a customer and a supplier, and A17
        // accepts either. A customer-only contact is filtered out here rather than refused later.
        vendors: (Array.isArray(rawContacts) ? rawContacts : [])
          .map((c) => c as { id?: unknown; name?: unknown; partyRole?: unknown; paymentTermsDays?: unknown; paymentTermsRule?: unknown; defaultCurrency?: unknown })
          .filter((c) => c.partyRole === 'vendor' || c.partyRole === 'both')
          .map((c) => ({
            id: String(c.id ?? ''),
            name: String(c.name ?? ''),
            paymentTermsDays: termsOf(c.paymentTermsDays),
            paymentTermsRule: ruleOf(c.paymentTermsRule),
            defaultCurrency: typeof c.defaultCurrency === 'string' && c.defaultCurrency !== '' ? c.defaultCurrency : null,
          }))
          .filter((c) => c.id !== ''),
        accounts: markBankLedgers(expenseAccounts(
          (Array.isArray(rawAccounts) ? rawAccounts : [])
            .map(
              (a) =>
                a as {
                  id?: unknown;
                  number?: unknown;
                  name?: unknown;
                  type?: unknown;
                  vatCodeDefault?: unknown;
                  costCenterAllowed?: unknown;
                },
            )
            .map((a) => ({
              id: String(a.id ?? ''),
              number: String(a.number ?? ''),
              name: String(a.name ?? ''),
              type: String(a.type ?? ''),
              vatCodeDefault: typeof a.vatCodeDefault === 'string' && a.vatCodeDefault !== '' ? a.vatCodeDefault : null,
              costCenterAllowed: a.costCenterAllowed === true,
            }))
            .filter((a) => a.id !== ''),
        ), isErr(banks.body) ? new Set<string>() : bankLedgerIdsOf(banks.body)),
        taxCodes: purchaseTaxCodes(
          (Array.isArray(rawCodes) ? rawCodes : [])
            .map((c) => c as { code?: unknown; kind?: unknown; label?: unknown })
            .map((c) => ({
              code: String(c.code ?? ''),
              kind: String(c.kind ?? ''),
              label: String(c.label ?? c.code ?? ''),
            }))
            .filter((c) => c.code !== ''),
        ),
        // Optional on the bill and optional in the workspace: a workspace with no cost centres gets
        // no picker at all rather than a dead select with one empty choice.
        costCenters: (Array.isArray(rawCenters) ? rawCenters : [])
          .map((c) => c as { id?: unknown; code?: unknown; name?: unknown })
          .map((c) => ({ id: String(c.id ?? ''), code: String(c.code ?? ''), name: String(c.name ?? '') }))
          .filter((c) => c.id !== ''),
        // The B03 cost dimension, the cost-centre rule exactly: optional on the bill and optional
        // in the workspace, so no projects means no picker rather than a dead select.
        projects: (Array.isArray(rawProjects) ? rawProjects : [])
          .map((p) => p as { id?: unknown; code?: unknown; name?: unknown })
          .map((p) => ({ id: String(p.id ?? ''), code: String(p.code ?? ''), name: String(p.name ?? '') }))
          .filter((p) => p.id !== ''),
      });
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [client, workspaceId]);

  /**
   * The live split, asked of the ENGINE.
   *
   * `vat_preview` is a read verb with no side effect, so it is safe to fire on every change, and it is
   * the same `computeLineTax` `record_expense` will run: the figure on screen before the click is the
   * figure in the books after it, by construction rather than by agreement. Only the NEWEST question's
   * answer is shown: an older answer that arrives late (a slower read for the amount typed before) is
   * dropped, so the line never shows the split of a figure that is no longer in the field.
   *
   * PRICED AT THE LEISTUNGSDATUM THE ENGINE WILL USE (critic M1): `post_vendor_bill` prices a stored bill at
   * `supply_date ?? bill_date`, so an existing bill asks at its own stored supply date (an agent's draft may
   * carry one across a rate change); a new capture sends none, so the engine prices it at the bill date.
   */
  const supplyDate = supplyOverride !== '' ? supplyOverride : (bill?.supplyDate ?? billDate);
  const vatBeside = JSON.stringify([amountMinor, amountIsGross, taxCode, supplyDate]);
  const [vatTyped, setVatTyped] = useState<{ text: string; beside: string } | null>(() =>
    bill?.taxStated === true ? { text: (bill.taxAmountMinor / 100).toFixed(2), beside: vatBeside } : null,
  );
  const statedVat = vatTyped !== null && vatTyped.beside === vatBeside && vatTyped.text.trim() !== '' ? parseAmountToMinor(vatTyped.text) : null;
  const previewSeq = useRef(0);
  const loadPreview = useCallback(async () => {
    const seq = ++previewSeq.current;
    if (workspaceId === null || amountMinor === null || amountMinor <= 0) {
      setPreview(null);
      setPreviewing(false);
      return;
    }
    setPreviewing(true);
    const response = await client.call('vat_preview', {
      workspaceId,
      amountMinor,
      amountIsGross,
      // "keine MWST" previews as no code at all; the bill itself sends `none`.
      ...(taxCode === '' || taxCode === 'none' ? {} : { taxCode }),
      supplyDate,
      ...(statedVat === null ? {} : { statedTaxMinor: statedVat }),
    });
    if (!alive.current || seq !== previewSeq.current) return;
    // A typed VAT the engine refuses keeps the line (and the field) on screen; saving says why it is refused.
    if (!isErr(response.body)) setPreview(parseVatPreview(response.body));
    else if (statedVat === null) setPreview(null);
    setPreviewing(false);
  }, [client, workspaceId, amountMinor, amountIsGross, taxCode, supplyDate, statedVat]);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview]);

  const vendor = options?.vendors.find((v) => v.id === vendorId);
  const account = options?.accounts.find((a) => a.id === expenseAccountId);

  // kr-head-currency: the bill's currency, inferred from the vendor until the person picks one.
  const baseCurrency = options?.baseCurrency ?? 'CHF';
  const currencyChoices = [baseCurrency, ...BILL_CURRENCIES.filter((c) => c !== baseCurrency)];
  const vendorCurrency = vendor?.defaultCurrency ?? null;
  const currency =
    currencyChoice ??
    (shownCurrency !== null && shownCurrency.vendorId === vendorId
      ? shownCurrency.currency
      : vendorCurrency !== null && currencyChoices.includes(vendorCurrency)
        ? vendorCurrency
        : baseCurrency);
  const vendorRead = vendor !== undefined;
  useEffect(() => {
    if (bill === null && kept.held && vendorRead && shownCurrency?.vendorId !== vendorId) setShownCurrency({ vendorId, currency });
  }, [bill, kept.held, vendorRead, shownCurrency, vendorId, currency, setShownCurrency]);
  const foreign = currency !== baseCurrency;
  const rateScaled = foreign ? parseRate(fxRate) : null;

  /**
   * The rate on file for a NEW foreign bill's date, shown in the field (D152 rule 1) until the person
   * types their own. `get_exchange_rate` is the engine's own resolution, so the figure is the one
   * Buchen would use; a `needs_fx_rate` answer leaves the field empty for the person to fill.
   */
  const rateSeq = useRef(0);
  useEffect(() => {
    const seq = ++rateSeq.current;
    if (readOnly || workspaceId === null || !foreign || rateTyped) return;
    setFileRate('');
    setRateAsOf(null);
    void client.call('get_exchange_rate', { workspaceId, currency, date: billDate }).then((response) => {
      if (!alive.current || seq !== rateSeq.current) return;
      if (isErr(response.body)) return;
      const answer = response.body as { rate?: unknown; rateAsOf?: unknown };
      if (typeof answer.rate === 'string') setFileRate(answer.rate);
      if (typeof answer.rateAsOf === 'string') setRateAsOf(answer.rateAsOf);
    });
  }, [client, workspaceId, readOnly, foreign, currency, billDate, rateTyped]);
  // The vendor's Zahlungsfrist, else the workspace default (D163), else none: the engine's own
  // derivation either way (`defaultDueDate`).
  const vendorTerms = vendor?.paymentTermsDays ?? null;
  const workspaceTerms = options?.workspaceTermsDays ?? null;
  const termsRules = { contact: vendor?.paymentTermsRule, workspace: options?.workspaceTermsRule };
  const dueBasis = dueDateBasis(vendorTerms, workspaceTerms, termsRules);
  const derivedDue = vendorId === '' ? '' : defaultDueDate(billDate, vendorTerms, workspaceTerms, termsRules);
  const dueDate = dueOverride ?? derivedDue;
  // A cleared Fällig sends no `dueDate`, and the engine then stores its own default (critic L1): that date
  // is said under the empty field, so what is shown is what is stored. `defaultDueDate` is the one mirror.
  const blankDueHint =
    bill === null && vendorId !== '' && dueDate === '' && derivedDue !== ''
      ? derivedDue === billDate
        ? t('bills.due.blankBillDate', { date: formatDate(derivedDue) })
        : dueBasis.source === 'workspace'
          ? t('bills.due.blankFromDefault', { date: formatDate(derivedDue) })
          : t('bills.due.blankFromTerms', { date: formatDate(derivedDue) })
      : null;
  // D340 (bills-typo): what looks mistyped in the form as it stands, by field; empty while the check is off.
  const typos = useBillTypos(workspaceId, !readOnly, {
    billDate,
    dueDate,
    supplyDate: supplyOverride,
    typedRate: foreign && rateTyped && rateScaled !== null ? fxRate.trim() : '',
    currency,
    today: todayIso(),
  });
  // The (i) beside Fällig: which rule the date comes from, in one sentence.
  const dueSourceText =
    dueBasis.rule !== 'days'
      ? t(dueBasis.source === 'contact' ? 'bills.due.fromTermsRule' : 'bills.due.fromDefaultRule', { terms: termsWords(t, dueBasis.days, dueBasis.rule) })
      : dueBasis.source === 'contact'
      ? dueBasis.days > 0
        ? t('bills.due.fromTerms', { days: dueBasis.days })
        : t('bills.due.immediate')
      : dueBasis.source === 'workspace'
        ? dueBasis.days > 0
          ? t('bills.due.fromDefault', { days: dueBasis.days })
          : t('bills.due.defaultImmediate')
        : t('bills.due.noTerms');

  const fields = useMemo(
    () => ({
      vendorId,
      billDate,
      ...(dueDate === '' ? {} : { dueDate }),
      ...(vendorReference === '' ? {} : { vendorReference }),
      amountMinor: amountMinor ?? 0,
      amountIsGross,
      ...(taxCode === '' ? {} : { taxCode }),
      ...(statedVat !== null ? { taxAmountMinor: statedVat } : bill?.taxStated === true ? { taxAmountMinor: null } : {}),
      expenseAccountId,
      ...(costCenterId === '' ? {} : { costCenterId }),
      ...(projectId === '' ? {} : { projectId }),
      ...(receiptRef === '' ? {} : { receiptRef }),
      ...(supplyOverride === '' ? {} : { supplyDate: supplyOverride }),
      ...(billTitle.trim() === '' ? {} : { title: billTitle.trim() }),
      ...(note.trim() === '' ? {} : { note: note.trim() }),
      // kr-head-currency: a base-currency bill sends no currency (the engine's default, as before); a
      // foreign one names it, and the rate only when the person typed one.
      ...(foreign ? { currency } : {}),
      ...(foreign && rateTyped && fxRate.trim() !== '' ? { fxRate: fxRate.trim() } : {}),
      // kr-line-retention: a typed retention, or a cleared one on a draft that had one.
      ...(retentionShown && retentionMinor !== null ? { retentionMinor } : retentionOn && retention.trim() === '' && (bill?.retentionMinor ?? 0) > 0 ? { retentionMinor: 0 } : {}),
    }),
    [vendorId, billDate, dueDate, vendorReference, amountMinor, amountIsGross, taxCode, expenseAccountId, costCenterId, projectId, receiptRef, supplyOverride, billTitle, note, foreign, currency, rateTyped, fxRate, retentionOn, retentionShown, retentionMinor, retention, bill, statedVat],
  );

  /**
   * ONE key per DRAWER for the one act of capturing this paper bill (critic H1, round 2 L-b), shared by "Als
   * Entwurf speichern" and "Buchen" and kept for every save, retry and edit until a definite success closes
   * the drawer. It is NOT re-derived from the fields: a lost save followed by an edit would otherwise mint a
   * fresh key, and the next Buchen would book the same invoice a second time.
   *
   *  - Under the same key, a write by the OTHER verb meets the engine's holder check and is refused
   *    `idempotency_key_conflict`, naming the bill: the drawer says so and opens that bill for review.
   *  - A write by the SAME verb after a lost answer is replayed by the engine (`rememberIdempotent`), with
   *    the FIRST attempt's figures. When the fields changed since an attempt whose answer was lost, that
   *    success is therefore not trusted to describe what is on screen: the drawer says the bill exists and
   *    opens it, rather than closing on a figure the person edited away (`uncertainCaptures`).
   *  - A definite refusal stores nothing (`createVendorBill` and `recordExpense` refuse before their memo, or
   *    roll the memo back with the transaction), so the same key stays valid for the corrected retry.
   *
   * The key belongs to the entry (`lib/keptEntry.ts`): it is kept with a capture left half-typed, so a save whose answer was lost
   * and that is sent again from the refilled drawer is still the same act. The three keys below are acts on a stored bill.
   */
  const postKey = useIdempotencyKey(['post', bill?.id ?? null]);
  const voidKey = useIdempotencyKey(['void', bill?.id ?? null]);
  const receiptKey = useIdempotencyKey(['receipt', bill?.id ?? null, receiptRef]);

  const complete = vendorId !== '' && expenseAccountId !== '' && amountMinor !== null && amountMinor > 0;

  /**
   * The Konto changed: the code becomes the new account's default (or none), and the cost centre and
   * the project are cleared and closed. The composer's `withSatzAccount` rule, on the bill's one account.
   */
  const chooseAccount = useCallback(
    (id: string) => {
      if (options === null || id === expenseAccountId) return;
      setExpenseAccountId(id);
      setTaxCode(defaultCodeFor(options.accounts.find((a) => a.id === id), options.taxCodes));
      setCostCenterId('');
      setProjectId('');
      setCostCenterOpen(false);
      setProjectOpen(false);
    },
    [options, expenseAccountId],
  );

  /**
   * The draft's edit, as `update_vendor_bill_draft` takes it: every field the capture sends (the Beleg
   * aside: `attach_receipt` owns it), and the currency always named, so a switch back to the book's own
   * currency is a change the engine sees. `savedDraft` is the question last saved (or as loaded).
   */
  const draftFields = useMemo(() => {
    const { receiptRef: _receipt, ...rest } = fields as Record<string, unknown>;
    if (hasLines) for (const owned of ['amountMinor', 'taxCode', 'taxAmountMinor', 'expenseAccountId']) delete rest[owned];
    return { ...rest, currency };
  }, [fields, currency, hasLines]);
  const draftQuestion = JSON.stringify(draftFields);
  const [savedDraft, setSavedDraft] = useState<string | null>(null);
  useEffect(() => {
    if (isDraft && options !== null && savedDraft === null) setSavedDraft(draftQuestion);
  }, [isDraft, options, savedDraft, draftQuestion]);
  const draftDirty = isDraft && savedDraft !== null && savedDraft !== draftQuestion;
  const draftKey = useIdempotencyKey(['draft', bill?.id ?? null, draftQuestion]);
  const approveKey = useIdempotencyKey(['approve', bill?.id ?? null]);
  const rejectKey = useIdempotencyKey(['reject', bill?.id ?? null, rejectReason.trim()]);

  /**
   * The approval fingerprint of the figures this drawer SHOWS (critic 18.12.2026, F2). Stamped once, when the
   * form fields are filled from the bill (the drawer mounts per bill id, and its fields are `useState`
   * initialisers that never resync), and replaced only by the echo of a CHECKED save. A refreshed `bill` prop
   * (the list re-read after another writer's edit) is NEVER adopted: its fingerprint belongs to figures this
   * drawer does not show, so the engine refuses approval_version_mismatch and the approver reopens the bill.
   *
   * Critic round 2, R2-F1: `update_vendor_bill_draft` is a patch, so a field the drawer does not send (the
   * Eingangsdatum, the QR reference, the lines, the payee IBAN in its own table) keeps whatever a second writer
   * stored, and an unchecked echo would carry that change in under a fresh-looking stamp. So every save sends
   * this stamp as `expectedFingerprint` (a compare-and-set in the engine's write transaction): the echo of a
   * save the engine took is the shown bill plus this drawer's own edit, and only then is it adopted. A refused
   * save (`approval_version_mismatch`) keeps the old stamp and shows the mismatch sentence: reopen and check.
   * A ref, because Freigeben reads it right after `await saveDraft()` in the same click, before any re-render.
   */
  const shownFingerprint = useRef<string | null>(bill?.approvalFingerprint ?? null);

  /** Save the draft's edit. True when the engine took it (the drawer stays open on the saved draft). */
  const saveDraft = useCallback(async (): Promise<boolean> => {
    if (workspaceId === null || bill === null) return false;
    setSaving(true);
    setFailure(null);
    const stamp = shownFingerprint.current;
    const response = await client.call('update_vendor_bill_draft', {
      workspaceId,
      vendorBillId: bill.id,
      ...draftFields,
      ...(stamp !== null ? { expectedFingerprint: stamp } : {}),
      idempotencyKey: draftKey,
    });
    if (!alive.current) return false;
    setSaving(false);
    if (isErr(response.body)) {
      if (response.body.error === 'needs_fx_rate' || (response.body.error === 'invalid_input' && response.body.field === 'fxRate')) {
        setFocusId('bill-fx-rate');
      }
      setFailure(response.body);
      return false;
    }
    // The engine checked this write against `stamp`, so the echo is what the drawer showed plus its own edit.
    const echoed = (response.body as { vendorBill?: { approvalFingerprint?: unknown } | null }).vendorBill?.approvalFingerprint;
    shownFingerprint.current = typeof echoed === 'string' ? echoed : null;
    setSavedDraft(draftQuestion);
    onChanged?.(bill.id);
    return true;
  }, [client, workspaceId, bill, draftFields, draftKey, draftQuestion, onChanged]);

  const asksHoldReason = useSetting(workspaceId, 'bills.hold_reason') === 'typed';
  const holdKey = useIdempotencyKey(['hold', bill?.id ?? null, holdOpen ? holdReason : bill?.holdReason ?? null]);
  const writeOffKey = useIdempotencyKey(['writeoff', bill?.id ?? null, offsetAccountId]);

  const write = useCallback(
    async (
      action:
        | 'create_vendor_bill'
        | 'record_expense'
        | 'post_vendor_bill'
        | 'void_vendor_bill'
        | 'attach_receipt'
        | 'write_off_migrated_vendor_bill'
        | 'set_vendor_bill_hold'
        | 'approve_vendor_bill'
        | 'reject_vendor_bill',
      input: Record<string, unknown>,
    ) => {
      if (workspaceId === null) return;
      setSaving(true);
      setFailure(null);
      setCaptured(null);
      const capture = action === 'create_vendor_bill' || action === 'record_expense';
      const { idempotencyKey: sentKey, ...sentFields } = input;
      const sent = JSON.stringify(sentFields);
      const response = await client.call(action, { workspaceId, ...input });
      // The drawer is gone (closed, or remounted for another workspace): the answer speaks nowhere.
      if (!alive.current) return;
      setSaving(false);
      if (isErr(response.body)) {
        const refusal = response.body;
        if (capture && refusal.error === 'idempotency_key_conflict' && typeof refusal.vendorBillId === 'string') {
          setCaptured(refusal.vendorBillId);
          return;
        }
        // An answer that never came (or one this drawer does not know) may hide a write that landed.
        if (capture && !DEFINITE_REFUSALS.has(refusal.error)) uncertainCaptures.current.set(sent, sentKey);
        // A carried-forward bill refuses the plain storno: the confirm turns into the Ausbuchung.
        if (action === 'void_vendor_bill' && refusal.error === 'migrated_needs_writeoff') setWriteOffNeeded(true);
        // US-A17.9: a missing rate names the rate field, and the keyboard lands in it.
        if (refusal.error === 'needs_fx_rate' || (refusal.error === 'invalid_input' && refusal.field === 'fxRate')) {
          setFocusId('bill-fx-rate');
        }
        if (capture && ownNow.current.refused(refusal)) {
          setInvalidTick((n) => n + 1);
          return;
        }
        // EVERY TYPED VALUE SURVIVES A REJECTION, deliberately: the write may have landed and lost its
        // response, so the operator has to be able to read what they sent, correct it and click again.
        setFailure(refusal);
        return;
      }
      const answered = response.body as { vendorBillId?: unknown; bill?: { id?: unknown } };
      const ackId =
        typeof input.vendorBillId === 'string'
          ? input.vendorBillId
          : typeof answered.vendorBillId === 'string'
            ? answered.vendorBillId
            : typeof answered.bill?.id === 'string'
              ? answered.bill.id
              : undefined;
      // A success under a key whose earlier attempt carried OTHER fields and lost its answer may be the
      // engine replaying that earlier write: say the bill exists and open it, never close on it.
      if (capture && ackId !== undefined && [...uncertainCaptures.current].some(([other, key]) => key === sentKey && other !== sent)) {
        onSaved(ackId);
        setCaptured(ackId);
        return;
      }
      onSaved(ackId);
      onClose();
    },
    [client, workspaceId, onSaved, onClose],
  );

  const lift = async (of: VendorBill) => {
    if (workspaceId === null) return;
    setSaving(true);
    const moved = await holdMoved(client, workspaceId, of);
    if (!alive.current) return;
    if (moved !== null) {
      setSaving(false);
      setFailure(moved);
      return;
    }
    await write('set_vendor_bill_hold', { vendorBillId: of.id, hold: false, idempotencyKey: holdKey });
  };

  // Without the supplier's number (a bill made from an order) the title says whose bill it is and of when, never its id.
  const ref = bill?.vendorReference ?? [vendor?.name, bill === null ? undefined : formatDate(bill.billDate)].filter(Boolean).join(', ');
  // D237 (kr-head-own-number): a posted bill carries its own voucher number in the title.
  const title =
    bill === null
      ? t('bills.editor.newTitle')
      : bill.entryNumber !== null
        ? t('bills.editor.titleNumbered', { ref, number: bill.entryNumber })
        : t('bills.editor.title', { ref });

  if (optionsError !== null) {
    return (
      <DetailDrawer open onClose={onClose} title={title} closeLabel={t('bills.close')}>
        <ErrorBanner error={optionsError} message={t('bills.error.options')} />
      </DetailDrawer>
    );
  }

  if (options === null) {
    return (
      <DetailDrawer open onClose={onClose} title={title} closeLabel={t('bills.close')}>
        <Skeleton rows={6} />
      </DetailDrawer>
    );
  }

  const noVendors = options.vendors.length === 0;
  const noAccounts = options.accounts.length === 0;

  // D152 rule 2: a control appears only where it can apply, and nothing hidden carries a value. The
  // MWST code is the exception (US-A17.7, kr-use-null-code): every bill names its code on purpose,
  // "keine MWST" included, so the select is ALWAYS shown and never defaults silently.
  const showTax = true;
  const allowsDimensions = account?.costCenterAllowed === true;
  const showCostCenter = costCenterId !== '' || (allowsDimensions && costCenterOpen && options.costCenters.length > 0);
  const offerCostCenter = !readOnly && !showCostCenter && allowsDimensions && options.costCenters.length > 0;
  const showProject = projectId !== '' || (allowsDimensions && projectOpen && options.projects.length > 0);
  const offerProject = !readOnly && !showProject && allowsDimensions && options.projects.length > 0;
  const showDue = vendorId !== '' || dueDate !== '';
  // The Beleg is the one live field of a POSTED bill (`attach_receipt`); elsewhere it waits behind "+ Beleg".
  const receiptLive = bill === null || bill.status === 'posted';
  const showReceipt = kept.stands('receipt', receiptRef !== '') || receiptOpen || (bill !== null && bill.status === 'posted');
  const offerReceipt = bill === null && !showReceipt;
  // kr-head-currency (form group `currency`, `auto`): shown for a foreign bill, and on every capture in a
  // book with a bank account or a vendor in another currency; a CHF-only book asks nothing new.
  const showCurrency = foreign || (!readOnly && options.foreignBook);
  // US-A17.9: the refusal that named the rate marks the field it named.
  const rateRefused = failure !== null && (failure.error === 'needs_fx_rate' || (failure.error === 'invalid_input' && failure.field === 'fxRate'));
  // US-A17.8: a carried-forward bill voids by an Ausbuchung (its `origin`, or the engine said so).
  const migrated = bill !== null && bill.status === 'posted' && (bill.origin === 'migrated' || writeOffNeeded);
  // The opening balance account is the offset a bill carried forward in error takes (A17 §US-A17.8).
  const offsetDefault = options.allAccounts.find((a) => a.number === '9100')?.id ?? '';
  const offset = offsetAccountId === '' ? offsetDefault : offsetAccountId;
  // US-A18.13: a posted bill still open can be held; a held one released.
  const held = bill !== null && typeof bill.holdReason === 'string' && bill.holdReason !== '';
  const holdable = bill !== null && bill.status === 'posted' && bill.openMinor > 0 && !held && (bill.liveBatchId ?? null) === null;
  /**
   * kr-head-preview-ccy: the base equivalent of a foreign bill. A booked bill shows the figure the
   * engine stored (`baseGrossMinor`); a capture shows the engine's own conversion (`convertMinor`, the
   * function `postEntry` books a foreign side total with) of the previewed gross at the rate in the
   * field. No rate, or one that does not parse, shows no equivalent rather than a guess.
   */
  const baseGross =
    !foreign || preview === null
      ? null
      : bill !== null && bill.baseGrossMinor !== null
        ? bill.baseGrossMinor
        : rateScaled !== null
          ? convertMinor(preview.grossMinor, rateScaled)
          : null;

  // The pinned action row, assembled per lifecycle state. A void bill has no actions, so its footer
  // is omitted entirely and the drawer's own close control (the header) is the only way out. The
  // primary action sits LAST so it lands at the right edge (drawer-foot is flex-end, design law).
  const sendVoid = (vendorBillId: string) => {
    const reason = askReason ? optionalReason(voidReason) : undefined;
    void write('void_vendor_bill', { vendorBillId, ...(reason === undefined ? {} : { reason }), idempotencyKey: voidKey });
  };
  const sendWriteOff = (vendorBillId: string) => {
    void write('write_off_migrated_vendor_bill', {
      vendorBillId,
      offsetAccountId: offset,
      reason: voidReason.trim(),
      idempotencyKey: writeOffKey,
    });
  };
  const sendCapture = (action: 'create_vendor_bill' | 'record_expense') => {
    if (!own.ready()) return setInvalidTick((n) => n + 1);
    void write(action, { ...fields, ...own.send(), idempotencyKey: kept.key() });
  };
  const footer: ReactNode =
    bill !== null && confirmVoid && migrated ? (
      <>
        <button type="button" className="btn btn--ghost" disabled={saving} onClick={() => setConfirmVoid(false)}>
          {t('bills.voidConfirm.cancel')}
        </button>
        <button
          type="button"
          className="btn btn--danger"
          disabled={saving || !canPost || offset === '' || voidReason.trim() === ''}
          title={!canPost ? t('bills.needsPostRight') : undefined}
          onClick={() => sendWriteOff(bill.id)}
        >
          {t('bills.writeOff.action')}
        </button>
      </>
    ) : bill !== null && holdOpen && holdable ? (
      <>
        <button type="button" className="btn btn--ghost" disabled={saving} onClick={() => setHoldOpen(false)}>
          {t('bills.voidConfirm.cancel')}
        </button>
        <button
          type="button"
          className="btn btn--secondary"
          disabled={saving || !canPay || holdReason.trim() === ''}
          onClick={() =>
            void write('set_vendor_bill_hold', { vendorBillId: bill.id, hold: true, reason: holdReason.trim(), idempotencyKey: holdKey })
          }
        >
          {t('bills.hold.action')}
        </button>
      </>
    ) : bill !== null && confirmVoid && (bill.status === 'draft' || bill.status === 'posted') ? (
      <>
        <button type="button" className="btn btn--ghost" disabled={saving} onClick={() => setConfirmVoid(false)}>
          {t('bills.voidConfirm.cancel')}
        </button>
        <button
          type="button"
          className="btn btn--danger"
          disabled={saving || !canVoid}
          title={!canVoid ? t('bills.requiresBookkeeper') : undefined}
          onClick={() => sendVoid(bill.id)}
        >
          {bill.status === 'draft' ? t('bills.voidConfirm.discardAction') : t('bills.voidConfirm.voidAction')}
        </button>
      </>
    ) : bill === null ? (
      <>
        <button
          type="button"
          className="btn btn--ghost"
          disabled={!complete || saving || !canPost}
          title={!canPost ? t('bills.requiresBookkeeper') : undefined}
          onClick={() => sendCapture('create_vendor_bill')}
        >
          {t('bills.saveDraft')}
        </button>
        <button
          type="button"
          className="btn btn--primary"
          disabled={!complete || saving || !canPost}
          title={!canPost ? t('bills.requiresBookkeeper') : undefined}
          onClick={() => sendCapture('record_expense')}
        >
          {t('bills.post')}
        </button>
      </>
    ) : bill.status === 'draft' && rejectOpen ? (
      <>
        <button type="button" className="btn btn--ghost" disabled={saving} onClick={() => setRejectOpen(false)}>
          {t('bills.voidConfirm.cancel')}
        </button>
        <button
          type="button"
          className="btn btn--secondary"
          disabled={saving || !canPost || rejectReason.trim() === ''}
          onClick={() =>
            void write('reject_vendor_bill', { vendorBillId: bill.id, reason: rejectReason.trim(), idempotencyKey: rejectKey })
          }
        >
          {t('bills.approval.rejectAction')}
        </button>
      </>
    ) : bill.status === 'draft' ? (
      <>
        <button
          type="button"
          className="btn btn--ghost"
          disabled={saving || !canPost}
          title={!canPost ? t('bills.requiresBookkeeper') : undefined}
          onClick={() => {
            setHoldOpen(false);
            setRejectOpen(false);
            setConfirmVoid(true);
          }}
        >
          {t('bills.discard')}
        </button>
        {secondPerson && (
          <button
            type="button"
            className="btn btn--ghost"
            disabled={saving || !canPost}
            onClick={() => {
              setConfirmVoid(false);
              setRejectOpen(true);
              setFocusId('bill-reject-reason');
            }}
          >
            {t('bills.approval.reject')}
          </button>
        )}
        <button
          type="button"
          className="btn btn--secondary"
          disabled={saving || !canPost || !draftDirty || !complete}
          title={!canPost ? t('bills.requiresBookkeeper') : undefined}
          onClick={() => void saveDraft()}
        >
          {t('bills.draft.save')}
        </button>
        <button
          type="button"
          className="btn btn--primary"
          disabled={saving || !canPost || !complete}
          title={!canPost ? t('bills.requiresBookkeeper') : undefined}
          onClick={() =>
            void (async () => {
              // An edited draft is saved first, so what posts is what is on screen.
              if (draftDirty && !(await saveDraft())) return;
              // The fingerprint of what this drawer showed (the open, or the last CHECKED save echo): the engine
              // posts that bill or refuses approval_version_mismatch, never a bill another writer changed in
              // between. Freigeben and the plain Buchen below the threshold send it alike (round 4).
              const fingerprint = shownFingerprint.current;
              const stamp = fingerprint !== null ? { expectedFingerprint: fingerprint } : {};
              if (secondPerson) void write('approve_vendor_bill', { vendorBillId: bill.id, idempotencyKey: approveKey, ...stamp });
              else void write('post_vendor_bill', { vendorBillId: bill.id, idempotencyKey: postKey, ...stamp });
            })()
          }
        >
          {secondPerson ? t('bills.approval.approve') : t('bills.post')}
        </button>
      </>
    ) : bill.status === 'posted' ? (
      <>
        <button
          type="button"
          className="btn btn--ghost"
          disabled={saving || receiptRef === (bill.receiptRef ?? '') || !canPost}
          title={!canPost ? t('bills.requiresBookkeeper') : undefined}
          onClick={() =>
            void write('attach_receipt', { vendorBillId: bill.id, receiptRef, idempotencyKey: receiptKey })
          }
        >
          {t('bills.saveReceipt')}
        </button>
        {holdable && (
          <button
            type="button"
            className="btn btn--ghost"
            disabled={saving || !canPay}
            title={!canPay ? t('bills.needsPayRight') : undefined}
            onClick={() => {
              // `bills.hold_reason = none`: the press holds, with who and when; under `typed` the reason comes first.
              if (!asksHoldReason) {
                void write('set_vendor_bill_hold', { vendorBillId: bill.id, hold: true, idempotencyKey: holdKey });
                return;
              }
              setConfirmVoid(false);
              setHoldOpen(true);
              setFocusId('bill-hold-reason');
            }}
          >
            {t('bills.hold.open')}
          </button>
        )}
        <button
          type="button"
          className="btn btn--ghost"
          disabled={saving || !canVoid}
          title={!canVoid ? t('bills.requiresBookkeeper') : undefined}
          onClick={() => {
            setHoldOpen(false);
            setConfirmVoid(true);
          }}
        >
          {t('bills.void')}
        </button>
      </>
    ) : undefined;

  // A stored value the pickers no longer offer (an archived centre) still shows, and says that it left the list; a code or a
  // currency is its own word. Of a new bill the picker says it by itself, and does not offer it again.
  const withStored = (list: { value: string; label: string }[], stored: string, label = bill === null ? null : t('shell.kept.gone')) =>
    label !== null && stored !== '' && !list.some((o) => o.value === stored) ? [...list, { value: stored, label }] : list;

  return (
    <DetailDrawer open onClose={onClose} title={title} closeLabel={t('bills.close')} footer={footer} {...(bill === null ? { kept } : {})}>
      {captured !== null && (
        // The capture already landed: say so in one sentence and open THAT bill, worded neutrally because
        // it may be a draft or a posted bill (critic L-a). Never auto-post it by id: its stored fields may
        // differ from what is on screen, so the person reviews it first.
        <div className="bill-conflict" role="alert">
          <p>{t('bills.error.alreadyCaptured')}</p>
          {onOpenBill !== undefined && (
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => onOpenBill(captured)}>
              {t('bills.conflict.open')}
            </button>
          )}
        </div>
      )}
      {failure !== null && <ErrorBanner error={failure} message={billErrorMessage(t, failure)} />}
      {leftBehind.length > 0 && <Note text={t('bills.panel.leftBehind', { items: leftBehind.map((k) => t(`bills.leftBehind.${k}`)).join(', ') })} />}

      {confirmVoid && bill !== null && migrated && (
        // US-A17.8: the carried-forward bill's storno is the Ausbuchung: one entry Dr 2000 against the
        // account named here, so the open list and 2000 move together. The verb requires the reason.
        <div className="bill-void-confirm" role="group" aria-labelledby="bill-void-question">
          <p id="bill-void-question" className="bill-void-question">
            {t('bills.writeOff.question')}
          </p>
          <Field label={t('bills.writeOff.offset')}>
            <Select
              value={offset}
              onChange={setOffsetAccountId}
              options={[
                ...(offset === '' ? [{ value: '', label: t('bills.chooseAccount') }] : []),
                ...options.allAccounts.map((a) => ({ value: a.id, label: `${a.number} ${a.name}` })),
              ]}
              ariaLabel={t('bills.writeOff.offset')}
            />
          </Field>
          <Field label={t('bills.writeOff.reason')} id="bill-void-reason">
            <input
              className="field"
              value={voidReason}
              maxLength={500}
              onChange={(event) => setVoidReason(event.target.value)}
            />
          </Field>
        </div>
      )}

      {holdOpen && holdable && (
        // US-A18.13: the hold's one field, in place; the footer carries Abbrechen and Sperren.
        <div className="bill-void-confirm" role="group" aria-labelledby="bill-hold-question">
          <p id="bill-hold-question" className="bill-void-question">
            {t('bills.hold.question')}
          </p>
          <Field label={t('bills.hold.reason')} id="bill-hold-reason">
            <input
              className="field"
              value={holdReason}
              maxLength={500}
              onChange={(event) => setHoldReason(event.target.value)}
            />
          </Field>
        </div>
      )}

      {/* D342: papers hold a bill by themselves; its row lets it through with a reason. */}
      {held && bill !== null && bill.heldByPapers !== true && (
        <p className="bill-frozen" role="status">
          <span>{bill.holdReasonGiven === false ? t('bills.hold.heldPlain') : t('bills.hold.held', { reason: bill.holdReason ?? '' })}</span>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            disabled={saving || !canPay}
            title={!canPay ? t('bills.needsPayRight') : undefined}
            onClick={() => void lift(bill)}
          >
            {t('bills.hold.release')}
          </button>
        </p>
      )}

      {confirmVoid && bill !== null && !migrated && (
        // kr-list-void: the question in one line, in place; the footer carries Abbrechen and the act.
        <div className="bill-void-confirm" role="group" aria-labelledby="bill-void-question">
          <p id="bill-void-question" className="bill-void-question">
            {bill.status === 'draft' ? t('bills.voidConfirm.discardQuestion') : t('bills.voidConfirm.voidQuestion')}
          </p>
          {askReason && (
            <Field label={t('bills.voidConfirm.reason')} id="bill-void-reason">
              <input
                className="field"
                value={voidReason}
                maxLength={500}
                onChange={(event) => setVoidReason(event.target.value)}
              />
            </Field>
          )}
        </div>
      )}

      {isDraft && bill !== null && typeof bill.rejectedReason === 'string' && bill.rejectedReason !== '' && (
        // US-A17.17 (kr-appr-reject): the reason the second person sent the draft back with.
        <p className="bill-frozen" role="status">
          <span>{t('bills.approval.rejected', { reason: bill.rejectedReason })}</span>
        </p>
      )}

      {rejectOpen && isDraft && (
        <div className="bill-void-confirm" role="group" aria-labelledby="bill-reject-question">
          <p id="bill-reject-question" className="bill-void-question">
            {t('bills.approval.rejectQuestion')}
          </p>
          <Field label={t('bills.approval.rejectReason')} id="bill-reject-reason">
            <input className="field" value={rejectReason} maxLength={500} onChange={(event) => setRejectReason(event.target.value)} />
          </Field>
        </div>
      )}

      {readOnly && bill !== null && (
        <div className="bill-frozen bill-frozen--wrap">
          <span role="status">{t(`bills.frozen.${bill.status}`)}</span>
          {bill.corrected === true && <span className="bill-corrected">{t('bills.fix.corrected')}</span>}
          {bill.status === 'posted' && <InfoTip label={t('bills.frozen.info')}>{t('bills.frozen.postedWhy')}</InfoTip>}
          {bill.status === 'posted' && (
            <BillCorrections
                bill={bill}
                accounts={options.accounts}
                costCenters={options.costCenters}
                taxCodes={options.taxCodes}
                canPost={canPost}
                errorText={(error) => billErrorMessage(t, error)}
                onChanged={(id) => onChanged?.(id)}
                {...(onCreateCredit === undefined ? {} : { onCreateCredit })}
              />
          )}
        </div>
      )}

      {noVendors && !readOnly && (
        <p className="bill-cta">
          {t('bills.needsVendor.body')}{' '}
          <Link className="link-inline" to="/contacts">{t('bills.needsVendor.action')}</Link>
        </p>
      )}

      <div className="bill-form form-stack" ref={formRef}>
        <Field label={t('bills.vendor')}>
          <Select
            value={vendorId}
            disabled={readOnly || noVendors}
            onChange={setVendorId}
            options={withStored(
              [{ value: '', label: t('bills.chooseVendor') }, ...options.vendors.map((v) => ({ value: v.id, label: v.name }))],
              vendorId,
            )}
            ariaLabel={t('bills.vendor')}
          />
        </Field>

        {bill === null && vendorId !== '' && workspaceId !== null && (
          <CodingChip
            workspaceId={workspaceId}
            vendorId={vendorId}
            currentAccountId={expenseAccountId}
            onAccept={(suggestion) => {
              // The person took the proposal: the account (and with it the composer's reset), then the
              // suggested code and, where the account allows one, the cost centre.
              chooseAccount(suggestion.expenseAccountId);
              setTaxCode(suggestion.taxCode ?? 'none');
              if (suggestion.costCenterId !== null) setCostCenterId(suggestion.costCenterId);
            }}
          />
        )}

        <div className="bill-pair">
          <Field label={t('bills.billDate')} id="bill-date" {...(typos.billDate === undefined ? {} : { hint: <TypoMark unusual={typos.billDate} /> })}>
            <DateField draft value={billDate || null} disabled={readOnly} onChange={(iso) => setBillDate(iso ?? '')} />
          </Field>

          <Field label={t('bills.vendorReference')} id="bill-reference">
            <input
              className="field"
              value={vendorReference}
              disabled={readOnly}
              onChange={(event) => setVendorReference(event.target.value)}
            />
          </Field>
        </div>

        {own.belowName}

        <div className="bill-more-head">
          <IconButton
            icon={moreOpen ? 'hide' : 'show'}
            small
            name={t('bills.more.toggle')}
            context={t('bills.more.context')}
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen((v) => !v)}
          />
        </div>
        {moreOpen && (
          <div className="bill-more">
            <Field label={t('bills.more.supplyDate')} id="bill-supply-date" {...(typos.supplyDate === undefined ? {} : { hint: <TypoMark unusual={typos.supplyDate} /> })}>
              <DateField draft value={supplyOverride || null} disabled={readOnly} onChange={(iso) => setSupplyOverride(iso ?? '')} />
            </Field>
            <Field label={t('bills.more.title')} id="bill-title">
              <input className="field" value={billTitle} maxLength={200} disabled={readOnly} onChange={(event) => setBillTitle(event.target.value)} />
            </Field>
            <Field label={t('bills.more.note')} id="bill-note">
              <textarea className="field" value={note} maxLength={2000} rows={2} disabled={readOnly} onChange={(event) => setNote(event.target.value)} />
            </Field>
          </div>
        )}

        {(retentionShown || (bill !== null && bill.retentionMinor > 0)) && (
          <Field label={t('bills.retention')} id="bill-retention">
            <input
              className="field t-num"
              inputMode="decimal"
              value={retention}
              disabled={readOnly}
              placeholder="0.00"
              aria-invalid={(retention.trim() !== '' && retentionMinor === null) || undefined}
              onChange={(event) => setRetention(event.target.value)}
            />
          </Field>
        )}

        <div className="bill-pair">
          <Field label={t('bills.amount')} id="bill-amount" {...(hasLines && !readOnly ? { info: t('bills.onLines') } : {})}>
            <input
              className="field t-num"
              inputMode="decimal"
              value={amount}
              disabled={lineOwned}
              onChange={(event) => setAmount(event.target.value)}
            />
          </Field>

          {/*
            THE NET/GROSS TOGGLE RE-ASKS THE ENGINE, it does not recompute. A06 preserves the ENTERED
            amount verbatim and derives the other two from it, so which one was typed changes the
            rounding: flipping this is a different question, not a different presentation of one answer.
          */}
          <fieldset className="bill-toggle" disabled={readOnly}>
            <legend className="visually-hidden">{t('bills.amountIs')}</legend>
            <label htmlFor="bill-is-gross">
              <input
                id="bill-is-gross"
                type="radio"
                name="bill-amount-is"
                checked={amountIsGross}
                onChange={() => setAmountIsGross(true)}
              />
              {t(hasLines ? 'bills.linesGross' : 'bills.gross')}
            </label>
            <label htmlFor="bill-is-net">
              <input
                id="bill-is-net"
                type="radio"
                name="bill-amount-is"
                checked={!amountIsGross}
                onChange={() => setAmountIsGross(false)}
              />
              {t(hasLines ? 'bills.linesNet' : 'bills.net')}
            </label>
          </fieldset>
        </div>

        {/*
          kr-head-currency: the currency and, for a foreign one, the rate (base per one unit). Shown when
          the bill is foreign (the vendor's own currency, or the person's pick) or after "+ Währung"; a
          base-currency bill asks nothing new (D152 rule 2).
        */}
        {showCurrency && (
          <div className="bill-pair">
            <Field label={t('bills.currency')}>
              <Select
                id="bill-currency"
                value={currency}
                disabled={readOnly}
                onChange={(value) => {
                  setCurrencyChoice(value);
                  setRateTyped(false);
                }}
                options={withStored(
                  currencyChoices.map((c) => ({ value: c, label: c })),
                  currency,
                  currency,
                )}
                ariaLabel={t('bills.currency')}
              />
            </Field>
            {foreign && (
              <div className="form-row">
                <span className="field-label-row">
                  <label htmlFor="bill-fx-rate">{t('bills.fxRate', { base: baseCurrency, currency })}</label>
                  {!readOnly && !rateTyped && rateAsOf !== null && (
                    <InfoTip label={t('bills.fxRateInfo')}>{t('bills.fxRateFromFile', { date: formatDate(rateAsOf) })}</InfoTip>
                  )}
                </span>
                <input
                  id="bill-fx-rate"
                  className="field t-num"
                  inputMode="decimal"
                  value={fxRate}
                  disabled={readOnly}
                  aria-invalid={rateRefused || (fxRate.trim() !== '' && rateScaled === null) ? true : undefined}
                  aria-describedby={typos.fxRate === undefined ? undefined : 'bill-fx-rate-typo'}
                  onChange={(event) => {
                    setTypedRate(event.target.value);
                    setRateTyped(true);
                  }}
                />
                <TypoMark unusual={typos.fxRate} id="bill-fx-rate-typo" />
              </div>
            )}
          </div>
        )}

        <Field label={t('bills.expenseAccount')}>
          <Select
            value={expenseAccountId}
            disabled={lineOwned || noAccounts}
            onChange={chooseAccount}
            options={withStored(
              [
                { value: '', label: t('bills.chooseAccount') },
                ...options.accounts.map((a) => ({ value: a.id, label: `${a.number} ${a.name}` })),
              ],
              expenseAccountId,
            )}
            ariaLabel={t('bills.expenseAccount')}
          />
        </Field>

        {(showTax || showDue) && (
          <div className="bill-pair">
            {showTax && (
              <Field label={t('bills.vatCode')}>
                {/* US-A17.7: "keine MWST" is the first CHOICE, never the silent default; nothing is
                    chosen until the account brings its code or the person picks one. */}
                <Select
                  id="bill-tax-code"
                  invalid={failure !== null && failure.error === 'needs_tax_code' && taxCode === ''}
                  value={taxCode}
                  disabled={lineOwned}
                  onChange={setTaxCode}
                  options={withStored(
                    [
                      ...(taxCode === '' ? [{ value: '', label: t('bills.chooseVat') }] : []),
                      { value: 'none', label: t('bills.noVat') },
                      ...options.taxCodes.map((c) => ({ value: c.code, label: c.label })),
                    ],
                    taxCode,
                    taxCode,
                  )}
                  ariaLabel={t('bills.vatCode')}
                />
              </Field>
            )}

            {showDue && (
              <div className="form-row">
                <span className="field-label-row">
                  <label htmlFor="bill-due">{t('bills.dueDate')}</label>
                  {bill === null && vendorId !== '' && (
                    <InfoTip label={t('bills.due.info')}>
                      {dueSourceText}
                    </InfoTip>
                  )}
                </span>
                <DateField
                  draft
                  id="bill-due"
                  value={dueDate || null}
                  disabled={readOnly}
                  aria-describedby={blankDueHint !== null ? 'bill-due-blank' : typos.dueDate !== undefined ? 'bill-due-typo' : undefined}
                  onChange={(iso) => setDueOverride(iso ?? '')}
                />
                <TypoMark unusual={typos.dueDate} id="bill-due-typo" />
                {blankDueHint !== null && (
                  <span id="bill-due-blank" className="bill-hint">
                    {blankDueHint}
                  </span>
                )}
              </div>
            )}
          </div>
        )}

        {showCostCenter && (
          <Field label={t('bills.costCenter')}>
            <Select
              id="bill-cost-center"
              value={costCenterId}
              disabled={readOnly}
              onChange={setCostCenterId}
              options={withStored(
                [
                  { value: '', label: t('bills.noCostCenter') },
                  ...options.costCenters.map((c) => ({ value: c.id, label: `${c.code} ${c.name}` })),
                ],
                costCenterId,
              )}
              ariaLabel={t('bills.costCenter')}
            />
          </Field>
        )}

        {showProject && (
          <Field label={t('bills.project')}>
            <Select
              id="bill-project"
              value={projectId}
              disabled={readOnly}
              onChange={setProjectId}
              options={withStored(
                [
                  { value: '', label: t('bills.noProject') },
                  ...options.projects.map((p) => ({ value: p.id, label: `${p.code} ${p.name}` })),
                ],
                projectId,
              )}
              ariaLabel={t('bills.project')}
            />
          </Field>
        )}

        {showReceipt && (
          <Field label={t('bills.receipt')} id="bill-receipt">
            <input
              className="field"
              value={receiptRef}
              disabled={!receiptLive}
              onChange={(event) => setReceiptRef(event.target.value)}
            />
          </Field>
        )}

        {(offerCostCenter || offerProject || offerReceipt) && (
          <div className="bill-adds">
            {offerCostCenter && (
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => {
                  setCostCenterOpen(true);
                  setFocusId('bill-cost-center');
                }}>
                <PlusGlyph size={16} />
                {t('bills.addCostCenter')}
              </button>
            )}
            {offerProject && (
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => {
                  setProjectOpen(true);
                  setFocusId('bill-project');
                }}>
                <PlusGlyph size={16} />
                {t('bills.addProject')}
              </button>
            )}
            {offerReceipt && (
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => {
                  setReceiptOpen(true);
                  setFocusId('bill-receipt');
                }}>
                <PlusGlyph size={16} />
                {t('bills.addReceipt')}
              </button>
            )}
          </div>
        )}

        {own.group}
      </div>

      {/*
        THE POSTING SPLIT, IN ONE LINE (D152 rule 4). Present figures only: while a preview is in flight
        the line dims rather than presenting the previous answer as current, and with no answer at all it
        renders nothing instead of `CHF 0.00`.
      */}
      <p className={previewing ? 'bill-split bill-split--pending' : 'bill-split'} aria-live="polite">
        {preview !== null && (
          <>
            <span>
              {t('bills.net')} <span className="t-money">{formatMoney(preview.netMinor, currency)}</span>
            </span>
            <span aria-hidden="true"> · </span>
            <span className="bill-split-group">
              {t('bills.vat')}{' '}
              {vatOpen && `${currency} `}
              {vatOpen ? (
                <input
                  className="field t-num bill-split-vat"
                  inputMode="decimal"
                  aria-label={t('bills.vatPaper')}
                  value={vatTyped !== null && vatTyped.beside === vatBeside ? vatTyped.text : (preview.taxMinor / 100).toFixed(2)}
                  autoFocus
                  onChange={(event) => setVatTyped({ text: event.target.value, beside: vatBeside })}
                  onBlur={() => setVatOpen(false)}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter') return;
                    event.preventDefault();
                    setVatOpen(false);
                  }}
                />
              ) : (
                <>
                  <span className="t-money">{formatMoney(preview.taxMinor, currency)}</span>
                  {statedVat !== null && <span className="bill-split-base"> {t('bills.vatStated')}</span>}
                </>
              )}
              {vatMax > 0 && !vatOpen && !readOnly && !hasLines && preview.kind === 'input' && preview.deductible && preview.taxMinor !== 0 && (
                <IconButton icon="edit" small name={t('bills.vatPaper')} context={t('bills.vatPaperMax', { max: vatMax })} onClick={() => setVatOpen(true)} />
              )}
            </span>
            {preview.taxMinor !== 0 && !preview.deductible && (
              <InfoTip label={t('bills.preview.saldoInfo')}>{t('bills.preview.saldo')}</InfoTip>
            )}
            <span aria-hidden="true"> · </span>
            <span>
              {t('bills.gross')} <span className="t-money">{formatMoney(preview.grossMinor, currency)}</span>
            </span>
            {baseGross !== null && (
              <>
                <span aria-hidden="true"> · </span>
                <span className="bill-split-base">
                  {t('bills.preview.inBase')} <span className="t-money">{formatMoney(baseGross, baseCurrency)}</span>
                </span>
              </>
            )}
          </>
        )}
      </p>

      {/* A24 (spec §6): the write controls are pre-disabled with the reason in words for an actor
          lacking `post`, never shown enabled and then rejected on submit. */}
      {!canPost && (
        <p className="bill-requires" role="status">
          <span aria-hidden="true">! </span>
          {t('bills.requiresBookkeeper')}
        </p>
      )}

      {bill !== null && bill.status === 'posted' && bill.vendorId !== null && bill.vendorId !== undefined && (
        <BillMatchPanel billId={bill.id} vendorId={bill.vendorId} />
      )}
      {/* D236 ek-lc-from-bill (area 06's one seam here): open the landed-cost voucher with this bill picked. */}
      {bill !== null && <LandedCostFromBill billId={bill.id} status={bill.status} reference={bill.vendorReference ?? null} />}
      {bill !== null && bill.status === 'posted' && workspaceId !== null && <EvvSlot workspaceId={workspaceId} entityKind="vendor_bill" entityId={bill.id} canWrite={canPost} onError={setFailure} />}

      {/* E00: the shared Dateien panel, for a bill that already exists (a draft being captured has no
          id to attach a scanned invoice against yet). The ONE attachment UI, parameterised by the OP3
          pair, never a bespoke copy in this drawer. */}
      {bill !== null && workspaceId !== null && (
        <LinkedFiles workspaceId={workspaceId} entityKind="vendor_bill" entityId={bill.id} />
      )}

      {/* kr-head-history: what happened to this bill, from the engine's chronicle. */}
      {bill !== null && workspaceId !== null && <BillHistory workspaceId={workspaceId} vendorBillId={bill.id} />}
    </DetailDrawer>
  );
}

/**
 * The engine's refusals that are DEFINITE: the write was checked and nothing was stored. Any other failure
 * (a lost answer, `transport_error`, a code this drawer does not know) may hide a write that landed.
 */
const DEFINITE_REFUSALS: ReadonlySet<string> = new Set([
  'needs_tax_code',
  'possible_duplicate',
  'needs_bill_date',
  'invalid_payment_reference',
  'needs_vendor',
  'needs_account',
  'needs_input_tax_code',
  'period_locked',
  'already_settled',
  'already_posted',
  'already_void',
  'needs_fx_rate',
  'invalid_fx_rate',
  'archived_tax_code',
  'tax_code_not_valid_yet',
  'vat_build_failed',
  'receipt_already_booked',
  'permission_denied',
  'invalid_input',
  'invalid_reference',
  'not_found',
  'idempotency_key_conflict',
  'own_fields_missing',
  'invalid_value',
  'value_too_large',
]);

/**
 * kr-list-errors: the catalogue key for a bill refusal, per code AND per the engine's own detail
 * (`reason`, `field`, `role`), so every refusal the bill verbs return reads as what happened and the
 * fix. Every code `src/core/purchase/vendorBill.ts` returns is here, plus the ones its downstream
 * returns through it (A02's period lock, §H-FX's missing rate, A24, A05's archived code, E00's
 * receipt guard). Undefined for a code this drawer has no sentence for.
 */
function billRefusalKey(error: Err): string | undefined {
  const reason = typeof error.reason === 'string' ? error.reason : '';
  const field = typeof error.field === 'string' ? error.field : '';
  switch (error.error) {
    // The capture key already holds a bill (a draft or a posted one): said neutrally.
    case 'idempotency_key_conflict':
      return 'bills.error.alreadyCaptured';
    case 'unsupported':
      return reason === 'bill_with_lines' || reason === 'between_400_and_405' ? 'bills.kerr.severalCodes' : undefined;
    case 'needs_vendor':
      if (reason === 'party_role') return 'bills.error.vendorRole';
      if (reason === 'merged') return 'bills.error.vendorMerged';
      if (reason === 'archived') return 'bills.error.vendorArchived';
      if (reason === 'unknown') return 'bills.error.vendorUnknown';
      return 'bills.error.needsVendor';
    case 'needs_account':
      if (error.role === 'payable') return 'bills.error.payableAccountMissing';
      if (error.role === 'vatAccount') return 'bills.error.vatAccountMissing';
      if (reason === 'archived') return 'bills.error.accountArchived';
      return 'bills.error.needsAccount';
    case 'needs_input_tax_code':
      return 'bills.error.needsInputTaxCode';
    // D237 (US-A17.7): the chokepoint, naming the field and the fix.
    case 'needs_tax_code':
      return 'bills.error.needsTaxCode';
    case 'possible_duplicate':
      return 'bills.error.possibleDuplicate';
    case 'migrated_needs_writeoff':
      return 'bills.error.migratedNeedsWriteoff';
    case 'nothing_open':
      return 'bills.error.nothingOpen';
    case 'not_migrated':
      return 'bills.error.notMigrated';
    case 'in_payment_run':
      return 'bills.error.inPaymentRun';
    case 'needs_reason':
      return 'bills.error.needsReason';
    case 'not_a_draft':
      return 'bills.error.notADraft';
    case 'needs_bill_date':
      return 'bills.error.needsBillDate';
    case 'invalid_payment_reference':
      return 'bills.error.invalidPaymentReference';
    case 'archived_tax_code':
      return 'bills.error.archivedTaxCode';
    case 'vat_change_too_large':
      return 'bills.error.vatChangeTooLarge';
    case 'vat_change_not_possible':
      return 'bills.error.vatChangeNotPossible';
    case 'tax_code_not_valid_yet':
      return 'bills.error.taxCodeNotValidYet';
    case 'vat_build_failed':
      return 'bills.error.vatBuildFailed';
    case 'posting_verification_failed':
    case 'unbalanced':
      return 'bills.error.postingCheckFailed';
    case 'period_locked':
      return 'bills.error.periodLocked';
    case 'already_settled':
      return 'bills.error.alreadySettled';
    case 'already_posted':
      return 'bills.error.alreadyPosted';
    case 'already_void':
      return 'bills.error.alreadyVoid';
    case 'not_found':
      return 'bills.error.notFound';
    case 'needs_fx_rate':
      return 'bills.error.needsFxRate';
    case 'invalid_fx_rate':
      return 'bills.error.invalidFxRate';
    case 'receipt_already_booked':
      return 'bills.error.receiptAlreadyBooked';
    case 'invalid_reference':
      return field === 'projectId' ? 'bills.error.projectUnknown' : 'bills.error.costCenterUnknown';
    case 'invalid_input':
      if (reason === 'nothing_to_change') return 'bills.error.nothingToChange';
      if (field === 'reason') return 'bills.error.needsReason';
      if (field === 'amountMinor') return 'bills.error.invalidAmount';
      if (field === 'fxRate') return 'bills.error.invalidFxRate';
      if (field === 'currency') return 'bills.error.invalidCurrency';
      if (field === 'taxCode') return 'bills.error.invalidTaxCode';
      if (field === 'amountIsGross') return 'bills.error.invalidAmountIs';
      return undefined;
    case 'permission_denied':
      return 'bills.error.permissionDenied.write';
    // D237 round 2: the second person, and the corrections of a posted bill.
    case 'needs_approval':
      return 'bills.error.needsApproval';
    case 'approval_by_drafter':
      return 'bills.error.approvalByDrafter';
    // The bill changed between the read and the approval (another writer on the same book).
    case 'approval_version_mismatch':
      return 'bills.error.approvalVersionMismatch';
    case 'person_only':
      return 'bills.error.personOnly';
    case 'changes_payable':
      return 'bills.error.changesPayable';
    case 'old_code_in_use':
      return 'bills.kerr.oldCodeInUse';
    case 'nothing_to_move':
      return 'bills.error.nothingToMove';
    default:
      return undefined;
  }
}

/**
 * The refusals that are no refusal at all: the request never reached the engine or its answer was
 * lost. These alone keep the retry sentence ("versuch es nochmals", US-A17.11 Boundary).
 */
const TRANSPORT_FAILURES: ReadonlySet<string> = new Set(['transport_error', 'network_error', 'timeout', 'server_error']);

/**
 * One sentence per rejection, naming the field and the fix (kr-list-errors, US-A17.11). Worded through
 * the shared `refusalText`, so a newer-book or after-save refusal keeps its shared sentence, and a code
 * this drawer has no sentence for falls to the shared `errors.<code>`. A refusal no catalogue words
 * shows its CODE in a neutral line ("TILL lehnt ab (code)"), never "versuch es nochmals": a retry will
 * not change a refusal. Only a transport failure keeps the retry sentence.
 */
export function billErrorMessage(t: (key: string, vars?: Record<string, string | number>) => string, error: Err): string {
  if (TRANSPORT_FAILURES.has(error.error)) return t('bills.error.transport');
  const key = billRefusalKey(error);
  return refusalText(t, error, {
    ...(key === undefined ? {} : { keys: { [error.error]: key } }),
    params: {
      currency: typeof error.currency === 'string' ? error.currency : '',
      date: typeof error.date === 'string' ? formatDate(error.date) : '',
      number: typeof error.number === 'string' ? error.number : '',
      max: typeof error.maxMinor === 'number' ? error.maxMinor : '',
      batch: typeof error.batchId === 'string' ? error.batchId : '',
    },
    fallbackText: t('bills.error.unmapped', { code: error.error }),
  });
}
