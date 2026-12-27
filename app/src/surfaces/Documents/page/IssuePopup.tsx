/**
 * Ausstellen (P5): below its button, what happens in facts, the missing account number where it is missing, and the
 * two acts. Nothing is sent with the issue but the version on screen: the engine issues the draft it holds.
 */
import { useEffect, useLayoutEffect, useRef, useState, type Ref, type RefObject } from 'react';

import { FloatingCard } from '../../../components/FloatingCard';
import { CalendarGlyph, HashGlyph, InvoiceGlyph, PersonGlyph, PlusGlyph, ShieldGlyph, VOCABULARY, WarnTriangleGlyph } from '../../../components/icons';
import { refusalText } from '../../../components/states';
import { Tooltip } from '../../../components/Tooltip';
import { formatDate, useT } from '../../../i18n';
import type { Err } from '../../../lib/client';
import type { QrGapLine } from '../invoice';
import { EntryPreview } from '../EntryPreview';
import { QrGapText } from '../InvoiceEditor';
import { FIXABLE_GAP_KEYS, IssueError, REASON_MAX, QR_FIX_ERROR_KEYS, useIssueReason } from '../IssueDialog';
import { askedFields, hasQrFixNeeds, planQrFix, QrCompletion, type QrFixBlock, type QrFixCall, type QrFixNeeds, type QrFixValues } from '../QrCompletion';
import { TextField } from './bound';
import { amountText } from './figures';
import { ContainersStrip, type AddProps } from './MissingContainers';
import { usePage } from './pageContext';
import { ADDRESS_THERE, IBAN_THERE, VAT_NUMBER_THERE } from './useBook';
import { typedAt } from './useDraft';

/** One press of Ausstellen, from the first thing it stores to the answer. Closing the popup takes it back until it books. */
export interface IssueRun {
  readonly taken: boolean;
}

export interface IssuePopupProps {
  open: boolean;
  /** It opens after an answer, and the person has gone on: the cursor stays where it is. */
  quiet: boolean;
  anchor: RefObject<HTMLButtonElement | null>;
  posts: boolean;
  creditNote: boolean;
  /** An offer: it goes to the customer, and nothing is booked. */
  quote?: boolean;
  /** The last day of an offer, where it has one. */
  validUntil: string | null;
  /** What an offer holds beside its total, where it holds any. */
  options: number | null;
  /** They would cost VAT, and their amount stands without it. */
  optionsNet: boolean;
  nextNumber: string | null;
  /** Issued elsewhere while the popup is open: its number. */
  already: string | null;
  currency: string;
  /** The figures of the version that will be issued; null while the paper is still being read, or for a person who may not read them. */
  figures: { totalMinor: number; taxMinor: number } | null;
  /** The stored draft whose booking stands here (US-A11.35); null for what books nothing. */
  books: { documentId: string; version: string } | null;
  /** They are on their way: nothing is booked before they are on screen. */
  pending: boolean;
  /** What stands in the way outside this popup, and the way there: it is said here, and nothing is issued over it. */
  waits: { why: string; go: () => void } | null;
  /** It stood in the way already when the popup was opened. */
  waited: boolean;
  /** The goods lack containers (J02 US-J02.10): said here with the act; `stops` when the company issues none like that. */
  containers?: (AddProps & { count: number; stops: boolean; onStopped: () => void }) | null;
  /** They stay out although the page asks again. */
  out: boolean;
  /** The window of an invoice or credit note says whom it goes to and when it falls due. */
  customer?: string | null;
  dueDate?: string | null;
  /** A due date that has passed already. */
  overdue: string | null;
  /** What the paper of this version lacks. */
  paper: string[];
  gaps: QrGapLine[];
  /** The company's own VAT number is missing on this paper and can be filled in here. */
  vat: ((vatNumber: string, stored: () => void, taken: () => boolean) => Promise<Err | null>) | null;
  fix: { needs: QrFixNeeds; initial: QrFixValues; onSave: (calls: QrFixCall[], stored: (call: QrFixCall) => void, taken: () => boolean) => Promise<Err | null> } | null;
  /** The company issues an invoice without a payment part. */
  mayLeave: boolean;
  sendTo: string | null;
  /** Someone changed the draft since this was opened: look again, then press. */
  changed: boolean;
  dayMoved: string | null;
  busy: boolean;
  error: Err | null;
  /** THE one press: null while another one is under way. */
  begin: () => { run: IssueRun; end: () => void } | null;
  /** Something of the company or the customer was stored from here: the paper is read again. */
  onStored: () => void;
  /** `reason`: why it is issued although it differs from the order or the quote. */
  onIssue: (run: IssueRun, send: boolean, reason?: string) => Promise<void>;
  onClose: () => void;
}

/** Why it is issued although it differs from the order or the quote. */
export const REASON = 'press:reason';
const VAT = 'press:vatNumber';
/** Nine digits in whatever spelling («che 123456789», with or without MWST, TVA or IVA), as the engine keeps them. */
export function readVatNumber(text: string): string | null {
  const at = /^\s*(?:CHE)?[-\s]*(\d{3})[.\s]?(\d{3})[.\s]?(\d{3})\s*(?:MWST|TVA|IVA)?\s*$/i.exec(text);
  return at === null ? null : `CHE-${at[1] as string}.${at[2] as string}.${at[3] as string} MWST`;
}
/** The place of a field of the payment part. An address belongs to the customer it was typed for. */
const placeOf = (field: string, needs: QrFixNeeds | undefined) => (field.startsWith('customer') ? `press:${field}:${needs?.customer?.contactId ?? ''}` : `press:${field}`);
/** Every entry this popup has a field for and stores with its press; one that is not among them is stored by nothing. */
export const pressPlaces = (needs: QrFixNeeds | null, reason: boolean, vat: boolean): string[] => [...(vat ? [VAT] : []), ...(needs === null ? [] : askedFields(needs).map((f) => placeOf(f, needs))), ...(reason ? [REASON] : [])];

export function IssuePopup(p: IssuePopupProps) {
  const t = useT();
  const { draft } = usePage();
  const { store } = draft;
  // What the last press was answered stands while the entries are those it was said about.
  const [answer, setAnswer] = useState<{ over: string; badVat?: boolean; refused?: Err; incomplete?: { blocks: QrFixBlock[]; invalidIban: boolean } } | null>(null);
  const entries = (list: readonly { key: string; text: string }[]) => JSON.stringify(list.filter((e) => e.key.startsWith('press:') && e.key !== REASON).map((e) => [e.key, e.text]));
  const say = (what: Omit<NonNullable<typeof answer>, 'over'>) => setAnswer({ over: entries(store.open()), ...what });
  const said = answer !== null && answer.over === entries(Object.values(draft.state.entries).filter((e) => e.why !== null)) ? answer : null;
  const refused = said?.refused ?? null;
  const incomplete = said?.incomplete ?? null;
  const badVat = said?.badVat === true;
  const [saving, setSaving] = useState(false);
  const fix = p.fix !== null && hasQrFixNeeds(p.fix.needs) ? p.fix : null;
  // What is typed here is stored by this press, not by the draft: until then it is an entry like any other, also when the
  // popup is closed over it.
  const at = (field: string) => placeOf(field, fix?.needs);
  const typed = fix === null ? null : (Object.fromEntries(Object.entries(fix.initial).map(([field, was]) => [field, typedAt(draft, at(field)) ?? was])) as unknown as QrFixValues);
  const vatNumber = p.vat === null ? '' : (typedAt(draft, VAT) ?? '');
  const vatField = useRef<HTMLInputElement | null>(null);
  const listed = fix === null ? p.gaps : p.gaps.filter((g) => !FIXABLE_GAP_KEYS.has(g.key));

  /** What this press stores first, or null: something typed can not be stored, and it is said before anything is. */
  const readTyped = (): { vat: string | null; calls: QrFixCall[] } | null => {
    // Left empty, the document goes out without the number as the company allows.
    const vat = p.vat === null || vatNumber.trim() === '' ? null : readVatNumber(vatNumber);
    if (p.vat !== null && vatNumber.trim() !== '' && vat === null) {
      say({ badVat: true });
      vatField.current?.focus();
      return null;
    }
    const plan = fix === null || typed === null ? null : planQrFix(fix.needs, fix.initial, typed);
    if (plan?.kind === 'incomplete') {
      say({ incomplete: { blocks: plan.blocks, invalidIban: plan.invalidIban } });
      return null;
    }
    return { vat, calls: plan?.kind === 'save' ? plan.calls : [] };
  };
  /** Each part is out of the entries the moment it is stored, also when the next one is refused; a refusal stops the issue. */
  const storeTyped = async (what: { vat: string | null; calls: QrFixCall[] }, run: IssueRun): Promise<boolean> => {
    let bad = what.vat === null || p.vat === null ? null : await p.vat(what.vat, () => {
      store.forget(VAT);
      p.onStored();
    }, () => run.taken);
    if (bad === null && !run.taken && fix !== null && what.calls.length > 0)
      bad = await fix.onSave(what.calls, (call) => {
        for (const field of askedFields(fix.needs)) if (field.startsWith('customer') === (call.action === 'update_contact')) store.forget(at(field));
        p.onStored();
      }, () => run.taken);
    if (bad !== null) say({ refused: bad });
    return bad === null;
  };
  const reason = typedAt(draft, REASON) ?? '';
  const reasonField = ({ ref, invalid, maxLength }: { ref?: Ref<HTMLInputElement>; invalid?: boolean; maxLength: number }) => <TextField at={REASON} name={t('beleg.differs.reason')} stored="" ops={null} when="press" still={p.busy} className="field" inputRef={ref} invalid={invalid} maxLength={maxLength} />;
  const why = useIssueReason(p.error, p.busy, { value: reason, control: reasonField });
  // A reason that was typed keeps its field also when the question is not asked now (the draft moved since), and goes with the press.
  const keepsReason = p.error?.error !== 'order_line_differs' && draft.state.entries[REASON] !== undefined;
  const press = async (send: boolean, by: HTMLButtonElement) => {
    pressed.current = by;
    const because = keepsReason && reason.trim() !== '' ? reason.trim() : why.reason();
    if (because === null) return;
    const what = readTyped();
    const mine = what === null ? null : p.begin();
    if (what === null || mine === null) return;
    setAnswer(null);
    setSaving(true);
    const stored = await storeTyped(what, mine.run);
    setSaving(false);
    // Closed meanwhile, the press is taken back: what it stored stays stored, and nothing is issued.
    if (stored && !mine.run.taken) await p.onIssue(mine.run, send, because);
    mine.end();
  };
  // The pressed button was switched off and lost the cursor. The press did not go through: the cursor comes back.
  const card = useRef<HTMLDivElement | null>(null);
  const working = p.busy || saving;
  const off = working || p.waits !== null || ((p.posts || p.quote === true) && p.pending);
  const lacks = p.already === null ? (p.containers ?? null) : null;
  // Off for that alone the button still hears the press, and says what comes first.
  const stopped = lacks !== null && lacks.stops;
  const go = (send: boolean, by: HTMLButtonElement) => (stopped ? lacks.onStopped() : void press(send, by));
  const worked = useRef(false);
  const owed = useRef(false);
  const pressed = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    const ended = worked.current && !working;
    worked.current = working;
    if (working || !p.open) owed.current = false;
    else if (ended) owed.current = true;
    if (!owed.current) return;
    const at = document.activeElement;
    const lost = at === null || at === document.body;
    // The person is somewhere else by now, or found their own place in here while the button was still off.
    if (!lost && (!ended || !card.current?.contains(at))) return void (owed.current = false);
    const to = card.current?.querySelector<HTMLElement>('.issue-reason input') ?? pressed.current;
    to?.focus();
    // Still off while the paper is read again: once more when it is on.
    if (document.activeElement === to) owed.current = false;
  }, [working, off, p.open]);
  // The paper is read again under the open popup, and the button the cursor is on is off for that moment.
  const kept = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    const at = document.activeElement;
    if (off) {
      if (at instanceof HTMLButtonElement && at.disabled && card.current?.contains(at) === true) kept.current = at;
      return;
    }
    if (at === null || at === document.body) kept.current?.focus();
    kept.current = null;
  }, [off]);
  const title = t(p.creditNote ? 'creditNote.issue.title' : p.posts ? 'invoice.issue.title' : p.quote ? 'beleg.send.title' : 'document.issue.title');
  return (
    <FloatingCard
      open={p.open}
      dialog
      aria-label={title}
      anchorRef={p.anchor}
      cardRef={card}
      align="end"
      follow
      estimate={260}
      onDismiss={p.onClose}
      className={`beleg-pop beleg-issue${p.books === null ? '' : ' is-booked'}${p.posts ? ' is-window' : ''}`}
      onLeave={(by) => by === 'escape' && p.onClose()}
    >
      {/* The window of the picked page is that of a document that posts; an offer keeps its card. */}
      {p.posts && <h3 className="beleg-issue-title">{title}</h3>}
      {p.posts ? (
        <dl className="beleg-issue-facts">
          <dt>{t('beleg.issue.number')}</dt>
          <dd className="t-num">{p.already ?? p.nextNumber ?? t('document.issue.numberLine')}</dd>
          <dt>{t('document.editor.customer')}</dt>
          <dd>{p.customer ?? '–'}</dd>
          {!p.creditNote && (
            <>
              <dt>{t('beleg.dueDate')}</dt>
              <dd className="t-num">{p.dueDate == null ? '–' : formatDate(p.dueDate)}</dd>
            </>
          )}
          <dt>{t('beleg.issue.total')}</dt>
          <dd className="t-num">
            <b>{p.figures === null ? t(p.out ? 'beleg.sheet.out' : p.pending ? 'document.editor.totalPending' : 'beleg.issue.booksUnread') : `${p.currency} ${amountText(p.figures.totalMinor)}`}</b>
          </dd>
        </dl>
      ) : (
        <>
      {p.quote && (
        <p className="beleg-fact">
          <VOCABULARY.share.glyph size={16} />
          {t('beleg.send.byHand')}
        </p>
      )}
      <p className="beleg-fact">
        <HashGlyph size={16} />
        <span className="t-num">{p.already ?? p.nextNumber ?? t('document.issue.numberLine')}</span>
      </p>
      {p.quote && (
        <p className="beleg-fact">
          <InvoiceGlyph size={16} />
          <span className="t-num">
            {p.figures === null
              ? t(p.out ? 'beleg.sheet.out' : p.pending ? 'document.editor.totalPending' : p.quote ? 'beleg.send.totalUnread' : 'beleg.issue.booksUnread')
              : t(p.creditNote ? 'beleg.issue.credits' : p.quote ? 'beleg.send.total' : 'beleg.issue.books', { currency: p.currency, total: amountText(p.figures.totalMinor), tax: amountText(p.figures.taxMinor) })}
          </span>
        </p>
      )}
        </>
      )}
      {lacks !== null && <ContainersStrip count={lacks.count} onAdd={working ? null : lacks.onAdd} onDenied={lacks.onDenied} />}
      {p.books !== null && p.already === null && p.waits === null && <EntryPreview {...p.books} linesOnly />}
      {p.options !== null && (
        <p className="beleg-fact">
          <PlusGlyph size={16} />
          <span className="t-num">{t(p.optionsNet ? 'beleg.send.optionsNet' : 'beleg.send.options', { currency: p.currency, total: amountText(p.options) })}</span>
        </p>
      )}
      {p.quote && p.overdue === null && (
        <p className="beleg-fact">
          <CalendarGlyph size={16} />
          <span className="t-num">{p.validUntil === null ? t('beleg.due.open') : t('beleg.send.valid', { date: formatDate(p.validUntil) })}</span>
        </p>
      )}
      {!p.posts && (
        <p className="beleg-fact">
          <ShieldGlyph size={16} />
          {t(p.quote ? 'beleg.send.after' : 'beleg.issue.afterQuote')}
        </p>
      )}
      {p.sendTo !== null && (
        <p className="beleg-fact">
          <PersonGlyph size={16} />
          <span className="beleg-mail">{t('beleg.issue.sendTo', { email: p.sendTo })}</span>
        </p>
      )}
      {p.overdue !== null && (
        <p className="beleg-fact is-warn">
          <WarnTriangleGlyph size={16} />
          {t(p.quote ? 'beleg.send.over' : 'beleg.issue.overdue', { date: formatDate(p.overdue) })}
        </p>
      )}
      {p.paper.map((words) => (
        <p key={words} className="beleg-fact is-warn">
          <WarnTriangleGlyph size={16} />
          {words}
        </p>
      ))}
      {p.vat !== null && (
        <label className="documents-field beleg-vat">
          <span>{t('beleg.issue.vatNumber')}</span>
          <TextField at={VAT} name={t('beleg.issue.vatNumber')} stored="" ops={null} when="press" still={p.busy || saving} className="field t-num" placeholder="CHE-123.456.788 MWST" autoComplete="off" inputRef={vatField} invalid={badVat} />
        </label>
      )}
      {badVat && (
        <p className="beleg-bad" role="alert">
          {t('beleg.issue.vatNumberBad')}
        </p>
      )}
      {listed.map((g) => (
        <p key={g.key} className="beleg-fact is-warn">
          <WarnTriangleGlyph size={16} />
          <span>
            {t('beleg.issue.noPayment')} <QrGapText gap={g} currency={p.currency} />
          </span>
        </p>
      ))}
      {fix !== null && typed !== null && (
        <QrCompletion
          needs={fix.needs}
          values={typed}
          field={(field, name, input) => <TextField at={at(field)} name={name} stored={fix.initial[field]} ops={null} when="press" still={p.busy || saving} className="field" {...input} />}
          disabled={p.busy || saving}
          incomplete={incomplete}
          mayLeave={p.mayLeave}
        />
      )}
      {refused !== null && (
        <p className="beleg-bad" role="alert">
          {refused.error === VAT_NUMBER_THERE ? t('beleg.issue.vatNumberThere', { number: String(refused.vatNumber ?? '') }) : refused.error === IBAN_THERE ? t('beleg.issue.ibanThere', { iban: String(refused.iban ?? '') }) : refused.error === ADDRESS_THERE ? t('beleg.issue.addressThere') : refused.reason === 'check_digit' ? t('company.err.uidDigit') : refusalText(t, refused, { keys: QR_FIX_ERROR_KEYS, fallback: 'invoice.qrFix.saveFailed' })}
        </p>
      )}
      {p.waits === null && (p.changed || p.already !== null || p.dayMoved !== null) && (
        <p className="beleg-fact is-warn" role="alert">
          <WarnTriangleGlyph size={16} />
          {p.dayMoved !== null ? t('document.editor.dayMoved', { date: formatDate(p.dayMoved) }) : p.already !== null ? t('beleg.issue.already', { number: p.already }) : t('beleg.issue.changed')}
        </p>
      )}
      {p.error?.error === 'transport_error' && (
        <p className="beleg-bad" role="alert">
          {t('beleg.issue.lost')}
        </p>
      )}
      {p.error !== null && p.error.error !== 'draft_changed' && p.error.error !== 'transport_error' && <IssueError error={p.error} reason={why.field} />}
      {keepsReason && (
        <label className="issue-reason">
          <span>{t('beleg.differs.reason')}</span>
          {reasonField({ maxLength: REASON_MAX })}
        </label>
      )}
      {p.waits !== null && !saving && !p.busy && (
        <p className="beleg-fact is-warn">
          <WarnTriangleGlyph size={16} />
          <button type="button" className="link-inline" autoFocus={!p.quiet && p.waited} onClick={p.waits.go}>
            {p.waits.why}
          </button>
        </p>
      )}
      <div className="beleg-row">
        {p.posts && (
          <button type="button" className="btn btn--ghost" onClick={p.onClose}>
            {t('document.issue.cancel')}
          </button>
        )}
        {p.sendTo !== null && (
          <Tooltip content={stopped ? t('beleg.containers.first') : null}>
            <button type="button" className="btn btn--secondary" disabled={off} aria-disabled={stopped || undefined} onClick={(e) => go(true, e.currentTarget)}>
              {t('invoice.issue.confirmAndSend')}
            </button>
          </Tooltip>
        )}
        <Tooltip content={stopped ? t('beleg.containers.first') : null}>
          <button type="button" autoFocus={!p.quiet} className={p.posts ? 'btn btn--accent' : 'btn btn--primary'} data-money-commit={p.posts ? 'issue_invoice issue_credit_note' : undefined} disabled={off} aria-disabled={stopped || undefined} onClick={(e) => go(false, e.currentTarget)}>
            {t(p.quote ? 'beleg.send.mark' : 'document.issue.confirm')}
          </button>
        </Tooltip>
      </div>
    </FloatingCard>
  );
}
