/**
 * ContactEditor, the create/edit overlay for a single contact (spec A09 §6, US-A09.1).
 *
 * Create mode collects the party role (required, the customer/vendor axis), name, the SIX
 * structured-address block, MWST number, email, default currency, payment terms and a free note,
 * then calls `create_contact`. Edit mode reuses the same form and sends a `patch` to `update_contact`.
 * An `invalid_vat_number` rejection surfaces inline on the VAT field, naming the expected format,
 * never a stack trace (spec §5: scope-degradation, not a throw). An empty address is allowed (a
 * name-only contact is valid), but the QR-readiness sign stays off until the address is complete.
 *
 * ## BUILT ON THE SHARED DetailDrawer PRIMITIVE (D118 B2, 2026-08-23)
 *
 * The editor kept its A09 presentation as a right-side edge drawer, so it hosts on the shared
 * `DetailDrawer` (the edge panel, its scrim, the focus trap, Escape-to-close and focus-restore). This
 * component owns only the form fields; the title, its `aria-labelledby` wiring and the Cancel/Save
 * action foot come from the primitive. No provenance line: this is a write surface, not a detail view.
 *
 * ## VALIDATION STANDS AT THE FIELD (K-31, D137)
 *
 * "Speichern" on an empty form used to send the write, get the engine's refusal back and show it as
 * a banner over the form ("Eine Eingabe war ungültig"), with no field marked and focus lost to the
 * page. The name, the one required field, is now checked before the call: it gets `aria-invalid`, a
 * `.field-error` line that names what is missing, and the focus. The two engine refusals that belong
 * to a field (the VAT number, the employer) land on that field the same way; the banner is left for
 * a refusal that belongs to no field. The drawer opens on its first field, never on the close X.
 *
 * ## ZAHLUNGSFRIST: EMPTY IS "STANDARD", 0 IS "SOFORT" (D163, 04.10.2026)
 *
 * The contact's terms are nullable in the engine: null means "no terms of its own, the workspace
 * default from the Firmenprofil applies", 0 means "due immediately". An empty field is therefore a
 * real answer, said in words under it ("Standard (30 Tage)"), and 0 says "sofort". Saving an emptied
 * field on an existing contact sends `null`, which clears its own terms back to the Standard; a new
 * contact with an empty field sends nothing and is stored with null. Anything but a whole number of
 * days is refused at the field before the write.
 *
 * ## VORLAGE (US-C00.40, the owner's pick of 24.12.2026 «Field in the form»)
 *
 * Where the book has templates, «Vorlage» is the first field of a new customer, with the one the settings name
 * (`contacts.default_template`) already chosen. It fills the fields the person has not touched, each with a small mark; the
 * engine copies what the form does not show (roles). What stands in the form is what is sent, so a field somebody emptied
 * goes out as empty. The Zahlungsfrist is one field in words (`TermsField`), its days and their rule together.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';

import { useClient } from '../../lib/client-context';
import { useKept, useKeptForm } from '../../lib/useKeptForm';
import { saveRecord } from '../../lib/recordSave';
import { keptName, readKept, sameEntry } from '../../lib/keptStore';
import { personNow } from '../../lib/person';
import { isErr } from '../../lib/client';
import { dueOnDocumentDate, paymentTermsRuleOf, termsWords, type PaymentTermsRule } from '../../lib/paymentTerms';
import { useT } from '../../i18n';
import { ChangedMeanwhile } from '../../components/ChangedMeanwhile';
import { DetailDrawer } from '../../components/DetailDrawer';
import { ErrorBanner } from '../../components/states';
import { AlertGlyph } from '../../components/states/glyphs';
import { Field } from '../../components/Field';
import { focusFirstInvalid } from '../../components/useFocusTrap';
import { VOCABULARY } from '../../components/icons';
import { Select } from '../../components/Select';
import type { Err } from '../../lib/client';
import { orEmptied } from '../../lib/emptied';
import { PresetFields, type Preset, type Presets } from './PresetFields';
import {
  PARTY_ROLES,
  addressOf,
  allSegments,
  kindOf,
  type Contact,
  type ContactKind,
  type PartyRole,
} from './model';
import { useNewOwnFields } from '../Customization/NewOwnFields';

export interface ContactEditorProps {
  mode: 'create' | 'edit';
  workspaceId: string;
  /** The contact being edited. Ignored in create mode. */
  contact?: Contact;
  /**
   * Every contact currently loaded, so the employer picker can offer the COMPANIES (US-C00.1).
   *
   * The picker offers companies only, because the engine refuses a person as an employer
   * (`employer_must_be_company`). Offering one and letting the write fail would be a dead end the
   * form itself created, which is the failure mode the currency list was already fixed for.
   */
  contacts?: readonly Contact[];
  /**
   * The workspace base currency (`get_company_profile`), which preselects the picker for a NEW
   * contact.
   *
   * Not a display default: this form sends `defaultCurrency` on every write, so whatever is
   * preselected is what lands in the row. A literal 'CHF' here stamped francs on every contact a
   * EUR-based workspace created without touching the picker, and `default_currency` is a SEED: the
   * documents raised against that party inherit it, so the wrong unit is wrong once here and again
   * on every invoice afterwards. `createContact` resolves an unnamed currency to
   * `baseCurrencyOf(ctx)`; this makes the GUI agree with the engine instead of overriding it.
   *
   * An EDITED contact keeps the currency it was saved with: re-denominating an existing party to
   * the workspace default would change what its next invoice is billed in, silently.
   */
  baseCurrency: string;
  /**
   * D163: the workspace default Zahlungsfrist (`get_company_profile.defaultPaymentTermsDays`) the
   * empty terms field stands for: a number of days, null when the Firmenprofil sets none (documents
   * then fall due on their own date), or undefined while it is not known (the read failed or is
   * still out), in which case the field says "Standard" without inventing a number.
   */
  workspaceTermsDays?: number | null | undefined;
  /** How the workspace default counts its days (A00 §12); absent for plain days. */
  workspaceTermsRule?: PaymentTermsRule;
  onClose: () => void;
  /** Called after a successful write so the list can reload. */
  /** `createdId`: the contact this save made. */
  onSaved: (createdId?: string) => void;
}

/** A template for new customers (`contact_templates`), as far as this form shows it. */
interface TemplateView {
  id: string;
  name: string;
  isDefault: boolean;
  values: { kind?: ContactKind; defaultCurrency?: string; paymentTermsDays?: number; paymentTermsRule?: PaymentTermsRule; lang?: string; segments?: string[] };
}

/** A Zahlungsfrist the field may send: empty (Standard) or a whole number of days from 0 to 365. */
const TERMS_RE = /^\d+$/;
/** So long a reading waits for a save let go of that is still on its way. */
const LET_GO_WAIT_MS = 10_000;
/** Not the engine's: the click stopped because something on the screen changed after it. */
const MOVED = 'moved_since_click';
/** The engine's bound on a contact's terms (`PAYMENT_TERMS_MAX_DAYS`, critic M1). */
const TERMS_MAX_DAYS = 365;

/** A field's refusal: the alert glyph and the words, never colour alone. */
function fieldError(message: string) {
  return (
    <>
      <AlertGlyph size={16} aria-hidden="true" />
      {message}
    </>
  );
}

/** Enter held down: the browser makes a click of every repeated keydown, and none of them has seen what the first was answered. A held Tab moves on. */
function onlyOnce(event: KeyboardEvent): void {
  if (event.repeat && event.key === 'Enter') event.preventDefault();
}

function termsAcceptable(value: string): boolean {
  return value === '' || (TERMS_RE.test(value) && Number(value) <= TERMS_MAX_DAYS);
}

/** What this form can change of a stored contact, by the names `get_contact` answers. */
type StoredField = 'partyRole' | 'kind' | 'companyContactId' | 'name' | 'address' | 'vatNumber' | 'email' | 'defaultCurrency' | 'paymentTermsDays' | 'paymentTermsRule';
type Stored = Partial<Record<StoredField, unknown>>;

const ADDRESS_PARTS = ['street', 'houseNo', 'zip', 'city', 'country'] as const;

function storedOf(contact: Contact): Stored {
  const { partyRole, vatNumber = null, email = null, companyContactId = null, defaultCurrency = null, paymentTermsDays = null, name } = contact;
  return { partyRole, kind: kindOf(contact), companyContactId, name, address: addressOf(contact as unknown as Record<string, unknown>), vatNumber, email, defaultCurrency, paymentTermsDays, paymentTermsRule: paymentTermsRuleOf(contact.paymentTermsRule) };
}

/** The kept fields that change a stored value of another name. A kind of «Firma» also clears the employer, and an employer is picked for a person. */
const COVERS: Readonly<Record<string, readonly StoredField[]>> = {
  ...Object.fromEntries(ADDRESS_PARTS.map((part) => [part, ['address']])),
  kind: ['kind', 'companyContactId'],
  companyContactId: ['companyContactId', 'kind'],
  // One field in words: the days and how they are counted go together.
  paymentTermsDays: ['paymentTermsDays', 'paymentTermsRule'],
  paymentTermsRule: ['paymentTermsDays', 'paymentTermsRule'],
};

/** One comparable per value: none and '' are the same, an address is its five parts, and no rule counts plain days. */
function comparable(field: StoredField, value: unknown): string {
  if (field === 'paymentTermsRule') return paymentTermsRuleOf(value);
  if (field !== 'address') return value === null || value === undefined ? '' : String(value).trim();
  const parts = (value ?? {}) as Partial<Record<(typeof ADDRESS_PARTS)[number], string | null>>;
  const all = ADDRESS_PARTS.map((part) => (parts[part] ?? '').trim());
  return all.every((part) => part === '') ? '' : JSON.stringify(all);
}

const comparables = (stored: Stored): Record<string, string> =>
  Object.fromEntries(Object.entries(stored).map(([field, value]) => [field, comparable(field as StoredField, value)]));

export function ContactEditor({
  mode,
  workspaceId,
  contact,
  contacts = [],
  baseCurrency,
  workspaceTermsDays,
  workspaceTermsRule = 'days',
  onClose,
  onSaved,
}: ContactEditorProps) {
  const t = useT();
  const client = useClient();
  const titleId = useId();

  // What the books hold as far as this form knows: as it opened, then what a refusal said stands there now.
  const [stored, setStored] = useState<Stored>(() => (contact === undefined ? {} : storedOf(contact)));
  const kept = useKeptForm(workspaceId, mode === 'create' ? 'contacts.new' : 'contacts.edit', {
    sensitive: true,
    record: contact === undefined || mode === 'create' ? undefined : { id: contact.id, stored: comparables(stored), covers: COVERS },
    onAct: (unknown) => {
      setFormError(null);
      if (unknown) void letGo();
    },
  });

  const initialAddress = contact
    ? addressOf(contact as unknown as Record<string, unknown>)
    : {};

  // A value the page proposed for a new contact is proposed again; one of a stored contact is what the books hold.
  const anew = mode === 'create' ? { beside: 'anew' as const } : {};
  const [partyRole, setPartyRole, seedPartyRole] = useKept<PartyRole>(kept, 'partyRole', contact?.partyRole ?? 'customer');
  // C00's kind axis and the employer link (US-C00.1). A row that predates C00 reads as a company,
  // which is the engine's own default rather than a guess made here.
  const [kind, setKind, seedKind] = useKept<ContactKind>(kept, 'kind', contact ? kindOf(contact) : 'company', anew);
  const [companyContactId, setCompanyContactId, seedCompanyContactId] = useKept(kept, 'companyContactId', contact?.companyContactId ?? '');
  const [name, setName, seedName] = useKept(kept, 'name', contact?.name ?? '');
  const [street, setStreet, seedStreet] = useKept(kept, 'street', initialAddress.street ?? '');
  const [houseNo, setHouseNo, seedHouseNo] = useKept(kept, 'houseNo', initialAddress.houseNo ?? '');
  const [zip, setZip, seedZip] = useKept(kept, 'zip', initialAddress.zip ?? '');
  const [city, setCity, seedCity] = useKept(kept, 'city', initialAddress.city ?? '');
  const [country, setCountry, seedCountry] = useKept(kept, 'country', initialAddress.country ?? '');
  const [vatNumber, setVatNumber, seedVatNumber] = useKept(kept, 'vatNumber', contact?.vatNumber ?? '');
  const [email, setEmail, seedEmail] = useKept(kept, 'email', contact?.email ?? '');
  // The contact's own currency wins; a contact that has none falls to the currency the BOOKS are
  // kept in, never to a literal. `defaultCurrency` is nullable on the read model, so this covers
  // create mode and an existing row that names no currency with one rule rather than two.
  const [defaultCurrency, setDefaultCurrency, seedDefaultCurrency] = useKept(kept, 'defaultCurrency', contact?.defaultCurrency ?? baseCurrency, anew);
  const [paymentTermsDays, setPaymentTermsDays, seedPaymentTermsDays] = useKept(
    kept,
    'paymentTermsDays',
    contact?.paymentTermsDays === undefined || contact?.paymentTermsDays === null
      ? ''
      : String(contact.paymentTermsDays),
    anew,
  );
  const [paymentTermsRule, setPaymentTermsRule, seedPaymentTermsRule] = useKept<PaymentTermsRule>(kept, 'paymentTermsRule', paymentTermsRuleOf(contact?.paymentTermsRule), anew);
  const [lang, setLang, seedLang] = useKept(kept, 'lang', contact?.lang ?? '', { beside: 'anew' });
  const [segments, setSegments, seedSegments] = useKept<readonly string[]>(kept, 'segments', [], { beside: 'anew' });
  const [description, setDescription] = useKept(kept, 'description', contact?.description ?? '');

  // US-C00.40: null while the read is out. A read that fails shows none, and the contact is then
  // made without one, never with a default this form could not show.
  const [templatesUnread, setTemplatesUnread] = useState(false);
  const [templates, setTemplates] = useState<readonly TemplateView[] | null>(mode === 'create' ? null : []);
  // The template shown ('' none), and the fields the person answered: a template never fills those again. Both belong to the
  // kept entry, like the values a template filled in: found again, the form stands as it stood.
  const [templateId, setTemplateId, seedTemplateId] = useKept(kept, 'templateId', '', { beside: 'anew' });
  const [answered, setAnswered] = useKept<Preset[]>(kept, 'answered', []);
  // The template the person chose here ('' none); null while the default of the settings stands.
  const [chosen, setChosen] = useKept<string | null>(kept, 'chosenTemplate', null, { beside: 'anew' });
  const answers = (field: Preset) => {
    if (templates === null || templates.length > 0) setAnswered((had) => (had.includes(field) ? had : [...had, field]));
  };
  useEffect(() => {
    if (mode !== 'create') return;
    let live = true;
    void client.call('contact_templates', { workspaceId }).then(({ body }) => {
      if (!live) return;
      setTemplatesUnread(isErr(body));
      setTemplates(isErr(body) ? [] : ((body as { templates?: TemplateView[] }).templates ?? []));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, mode]);
  const buys = partyRole !== 'vendor';
  const defaultTemplate = buys ? templates?.find((x) => x.isDefault) : undefined;
  const wanted = !buys ? undefined : chosen === null ? defaultTemplate : templates?.find((x) => x.id === chosen);
  const template = templates?.find((x) => x.id === templateId);
  // With the templates unread the contact gets what the form shows and no template behind it; a save that waits for a clear
  // answer goes out again as it went.
  const templateShown = templateId !== '' && !(templatesUnread && kept.entry.state === 'typing');
  /** What the call says of the template: undefined where no template exists, so nothing is said. */
  const templateSent = templateShown ? templateId : defaultTemplate !== undefined || templatesUnread ? null : undefined;

  /** Show this template and fill what the person has not answered. `put` as the person's own act, else as a proposal of the page. */
  function showTemplate(next: TemplateView | undefined, put: boolean) {
    const free = (field: Preset) => !answered.includes(field);
    const fill = <T,>(now: T, to: T, set: (value: T) => void, seed: (value: T) => void) => {
      if (now !== to) (put ? set : seed)(to);
    };
    const { values } = next ?? { values: {} as TemplateView['values'] };
    fill(templateId, next?.id ?? '', setTemplateId, seedTemplateId);
    if (free('kind')) fill<ContactKind>(kind, values.kind ?? 'company', setKind, seedKind);
    if (free('currency')) fill(defaultCurrency, values.defaultCurrency ?? baseCurrency, setDefaultCurrency, seedDefaultCurrency);
    if (free('terms')) {
      fill(paymentTermsDays, values.paymentTermsDays === undefined ? '' : String(values.paymentTermsDays), setPaymentTermsDays, seedPaymentTermsDays);
      fill(paymentTermsRule, paymentTermsRuleOf(values.paymentTermsRule), setPaymentTermsRule, seedPaymentTermsRule);
    }
    if (free('lang')) fill(lang, values.lang ?? '', setLang, seedLang);
    if (free('segment') && segments.join('\n') !== (values.segments ?? []).join('\n')) (put ? setSegments : seedSegments)(values.segments ?? []);
  }
  // The page proposes the default until the person chooses, and nothing at all while a save has no clear answer: the same
  // entry must go out again with the same values.
  useEffect(() => {
    if (mode !== 'create' || templates === null || templatesUnread || kept.entry.state !== 'typing') return;
    if (templates.length === 0 && templateId === '') {
      if (answered.length > 0) setAnswered([]);
    } else showTemplate(wanted, kept.held);
  });

  // A stored contact shows and changes its own fields in the drawer, each with a click.
  const own = useNewOwnFields(workspaceId, 'contact', kept, 'full', mode === 'create');

  const [nameError, setNameError] = useState<string | null>(null);
  const [termsError, setTermsError] = useState<string | null>(null);
  const [vatError, setVatError] = useState<string | null>(null);
  const [employerError, setEmployerError] = useState<string | null>(null);
  const [formError, setFormError] = useState<Err | null>(null);
  const [saving, setSaving] = useState(false);

  // A rejected save moves focus to the first field it marked invalid (K-31). The move waits for the
  // render that sets `aria-invalid`, so it runs after the commit rather than inside the handler.
  const formRef = useRef<HTMLDivElement>(null);
  const [invalidTick, setInvalidTick] = useState(0);
  useEffect(() => {
    if (invalidTick > 0 && formRef.current !== null) focusFirstInvalid(formRef.current);
  }, [invalidTick]);

  /** Assemble the structured-address block, omitting it entirely when every field is blank and was. */
  function buildAddress() {
    const parts = {
      street: street.trim(),
      houseNo: houseNo.trim(),
      zip: zip.trim(),
      city: city.trim(),
      country: country.trim(),
    };
    const anyFilled = Object.values(parts).some((v) => v !== '');
    return anyFilled || comparable('address', stored.address) !== '' ? parts : undefined;
  }

  function commonFields() {
    const terms = paymentTermsDays.trim();
    const rule = terms === '' ? 'days' : paymentTermsRule;
    /** What an empty field sends: with a template that holds a value there, that it is empty is the person's own answer. */
    const emptied = <T,>(value: T, inTemplate: unknown): T | undefined => (templateId !== '' && (template === undefined || inTemplate !== undefined) ? value : undefined);
    return {
      kind,
      // A company never carries an employer, so the link is cleared rather than left stale when the
      // kind flips. `null` is the explicit clear the patch path needs; `undefined` would mean "leave".
      companyContactId: kind === 'person' && companyContactId !== '' ? companyContactId : null,
      name: name.trim(),
      address: buildAddress(),
      vatNumber: orEmptied(vatNumber.trim(), stored.vatNumber),
      email: orEmptied(email.trim(), stored.email),
      defaultCurrency,
      // D163: empty is "Standard". A new contact sends nothing (stored null); an edited one sends null,
      // which clears its own terms back to the workspace default. 0 is "sofort", sent as 0.
      // With a template an empty field is the person's own answer too.
      paymentTermsDays: terms === '' ? (mode === 'edit' ? null : emptied(null, template?.values.paymentTermsDays)) : Number(terms),
      // The rule travels with the days it counts; a new contact names it only where it is not plain days.
      ...(mode === 'edit' || rule !== 'days' ? { paymentTermsRule: rule } : {}),
      ...(mode === 'edit' ? {} : { lang: lang === '' ? emptied(null, template?.values.lang) : lang, segments: segments.length === 0 ? emptied([], template?.values.segments) : [...segments] }),
    };
  }

  /** Only what was changed goes out, each with the value it replaces: two people who change different fields both stand. */
  function change(): { patch: Record<string, unknown>; expected: Record<string, unknown> } {
    const patch: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const [key, value] of Object.entries({ partyRole, ...commonFields() })) {
      const field = key as StoredField;
      const open = kept.entry.opens(field);
      if (!open && (value === undefined || comparable(field, value) === comparable(field, stored[field]))) continue;
      // The picker shows the currency of the books for a contact that has none; shown is not chosen.
      if (!open && field === 'defaultCurrency' && (stored.defaultCurrency ?? null) === null && value === baseCurrency) continue;
      // An open field always goes out, emptied too: left out, the engine would say «stored» and keep the old value.
      patch[field] = value === undefined ? (field === 'address' ? {} : null) : value;
      expected[field] = stored[field] ?? null;
    }
    // The days and their rule are one answer: whoever changes one of them has seen both.
    if ('paymentTermsDays' in patch || 'paymentTermsRule' in patch) {
      const { paymentTermsDays: days = null, paymentTermsRule: rule = 'days' } = commonFields();
      Object.assign(patch, { paymentTermsDays: days, paymentTermsRule: rule });
      Object.assign(expected, { paymentTermsDays: stored.paymentTermsDays ?? null, paymentTermsRule: comparable('paymentTermsRule', stored.paymentTermsRule) });
    }
    // A kind of «Firma» clears the employer: also one the form does not know of.
    if (patch.kind === 'company' && !('companyContactId' in patch)) {
      patch.companyContactId = null;
      expected.companyContactId = stored.companyContactId ?? null;
    }
    // Only a person has an employer: the kind it was picked for is part of what this form saw.
    if (typeof patch.companyContactId === 'string') expected.kind = stored.kind;
    return { patch, expected };
  }

  /** Every input of the form with its two setters: what somebody enters, and what the form starts from. */
  const inputs = {
    partyRole: { shows: partyRole as string, enter: (text: string) => setPartyRole(text as PartyRole), seed: (text: string) => seedPartyRole(text as PartyRole) },
    kind: { shows: kind as string, enter: (text: string) => setKind(text as ContactKind), seed: (text: string) => seedKind(text as ContactKind) },
    companyContactId: { shows: companyContactId, enter: setCompanyContactId, seed: seedCompanyContactId },
    name: { shows: name, enter: setName, seed: seedName },
    street: { shows: street, enter: setStreet, seed: seedStreet },
    houseNo: { shows: houseNo, enter: setHouseNo, seed: seedHouseNo },
    zip: { shows: zip, enter: setZip, seed: seedZip },
    city: { shows: city, enter: setCity, seed: seedCity },
    country: { shows: country, enter: setCountry, seed: seedCountry },
    vatNumber: { shows: vatNumber, enter: setVatNumber, seed: seedVatNumber },
    email: { shows: email, enter: setEmail, seed: seedEmail },
    defaultCurrency: { shows: defaultCurrency, enter: setDefaultCurrency, seed: seedDefaultCurrency },
    paymentTermsDays: { shows: paymentTermsDays, enter: setPaymentTermsDays, seed: seedPaymentTermsDays },
    paymentTermsRule: { shows: paymentTermsRule as string, enter: (text: string) => setPaymentTermsRule(text as PaymentTermsRule), seed: (text: string) => seedPaymentTermsRule(text as PaymentTermsRule) },
  };
  type Input = keyof typeof inputs;

  /** A stored value as the inputs of this form show it. */
  function shownOf(field: StoredField, from: Stored): [Input, string][] {
    if (field === 'address') {
      const at = addressOf({ address: from.address }) as Partial<Record<(typeof ADDRESS_PARTS)[number], string | null>>;
      return ADDRESS_PARTS.map((part) => [part, at[part] ?? '']);
    }
    const text = comparable(field, from[field]);
    return [[field, field === 'defaultCurrency' && text === '' ? baseCurrency : text]];
  }
  const putBack = (field: StoredField) => shownOf(field, stored).forEach(([input, text]) => inputs[input].enter(text));

  /** What is left to save once the books are seen to hold an open value as it stands here. */
  function unseen(now: Stored = stored): Record<string, unknown> {
    const { patch } = change();
    for (const field of Object.keys(patch) as StoredField[]) {
      const text = comparable(field, now[field]);
      if (comparable(field, patch[field]) !== text || !kept.entry.owns(field, text)) continue;
      if (kept.entry.seen(field, text)) delete patch[field];
    }
    return patch;
  }

  // Found again: an employer picked for a person who is a «Firma» by now. The person stays, as something typed, and the line says it.
  useEffect(() => {
    if (kept.record === null || !kept.held) return;
    if (kind === 'company' && kept.record.was.kind === 'person' && kept.entry.typed.includes('companyContactId') && companyContactId !== '') setKind('person');
    // Once, with what the form opened with. Everything else waits for what the books say: the page may have read long ago.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The currency of the books is shown for a contact that has none; when the page learns another one, that is shown.
  useEffect(() => {
    if ((stored.defaultCurrency ?? null) === null) seedDefaultCurrency(baseCurrency);
  }, [baseCurrency]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Did somebody else change a field that is changed here? Measured against what the books held when it was typed. */
  const patched = kept.record === null ? {} : change().patch;
  const moved = (field: StoredField): boolean => field in patched && kept.record?.was[field] !== comparable(field, stored[field]);

  /** The books hold `now`: the form starts from that. A field nobody touched shows it, a typed one stays typed as far as it still differs. */
  function adopt(now: Stored) {
    const left = change().patch;
    const stands = unseen(now);
    setStored(now);
    // An employer picked here needs the person it was picked for: the kind stays, as something typed, and the line says what it is now.
    const employerPicked = kind === 'person' && companyContactId !== '' && comparable('companyContactId', stored.companyContactId) !== companyContactId;
    const typed = new Set(kept.entry.typed);
    // Days typed here keep the way they were counted when they were typed: the other half never moves under them.
    if (typed.has('paymentTermsDays') || typed.has('paymentTermsRule')) typed.add('paymentTermsDays').add('paymentTermsRule');
    for (const field of Object.keys(now) as StoredField[]) {
      const moved = comparable(field, now[field]) !== comparable(field, stored[field]);
      for (const [input, text] of shownOf(field, now)) {
        const { shows, enter, seed } = inputs[input];
        const stays = typed.has(input) || (moved && field === 'kind' && employerPicked);
        if (moved) seed(text);
        // Seen to be stored: it stands as the books write it.
        if (stays) enter(field in left && !(field in stands) ? text : shows);
      }
    }
  }

  /** Takes the stored value of one field into the form. */
  function take(field: StoredField) {
    putBack(field);
    // Said under the kind «Firma», which clears it: who takes the employer takes the person, and who takes the «Firma» lets go of the employer.
    if (field === 'companyContactId' && comparable(field, stored[field]) !== '') setKind('person');
    if (field === 'kind') choseKind(stored.kind as ContactKind);
    if (field === 'paymentTermsDays') putBack('paymentTermsRule');
  }

  function choseKind(value: ContactKind) {
    setKind(value);
    if (value === 'company' && stored.kind === 'company') putBack('companyContactId');
  }

  /** The line under a field that moved; `shown` puts a stored value into the words of its picker. */
  function meanwhile(field: StoredField, shown: (text: string) => string = (text) => text): ReactNode {
    if (!moved(field)) return undefined;
    const text = comparable(field, stored[field]);
    return <ChangedMeanwhile now={text === '' ? '' : shown(text)} onTake={() => take(field)} />;
  }

  /** The terms are one line, whichever half moved. */
  function termsMeanwhile(): ReactNode {
    if (!moved('paymentTermsDays') && !moved('paymentTermsRule')) return undefined;
    const days = comparable('paymentTermsDays', stored.paymentTermsDays);
    return <ChangedMeanwhile now={days === '' ? '' : termsWords(t, Number(days), paymentTermsRuleOf(stored.paymentTermsRule))} onTake={() => take('paymentTermsDays')} />;
  }

  async function handleSave(event: MouseEvent) {
    // The second click of a double click has seen nothing: not what the first one was answered.
    if (event.detail > 1) return;
    setVatError(null);
    setEmployerError(null);
    setFormError(null);
    // The one required field is checked here, before the write, so the answer stands at the field.
    const termsBad = !termsAcceptable(paymentTermsDays.trim());
    setTermsError(termsBad ? t('contact.error.paymentTerms') : null);
    if (name.trim() === '') {
      setNameError(t('contact.error.nameRequired'));
      setInvalidTick((n) => n + 1);
      return;
    }
    setNameError(null);
    const ownReady = own.ready();
    if (termsBad || !ownReady) {
      setInvalidTick((n) => n + 1);
      return;
    }
    setSaving(true);

    let createdId: string | undefined;
    if (mode === 'create') {
      const resp = await client.call('create_contact', {
        idempotencyKey: kept.key(),
        workspaceId,
        partyRole,
        ...commonFields(),
        ...(description.trim() !== '' ? { description: description.trim() } : {}),
        ...(templateSent === undefined ? {} : { templateId: templateSent }),
        ...own.send(),
      });
      if (isErr(resp.body)) {
        finishError(resp.body);
        return;
      }
      createdId = (resp.body.contact as { id?: string } | undefined)?.id;
    } else {
      const contactId = contact?.id;
      if (contactId === undefined) {
        setSaving(false);
        return;
      }
      const closes = await saveChange(contactId);
      setSaving(false);
      if (!here.current) return onSaved();
      if (!closes) return;
    }

    setSaving(false);
    onSaved(createdId);
    onClose();
  }

  // An answer comes when somebody has typed on or gone elsewhere: what the form shows by then counts.
  const here = useRef(false);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  const shows = Object.fromEntries(Object.entries(inputs).map(([input, { shows: text }]) => [input, text]));
  const latest = useRef({ change, adopt, stored, shows });
  latest.current = { change, adopt, stored, shows };
  /** What stands on the screen: what is shown as stored, and what the inputs hold. */
  const onScreen = () => ({ stored: comparables(latest.current.stored), shows: latest.current.shows });
  /** A save may have changed the books while the form stayed open: the list is read again when it closes. */
  const listIsOld = useRef(false);
  function close() {
    if (listIsOld.current) onSaved();
    onClose();
  }

  /** Readings are numbered: one that is older than what was shown last, a reading or the answer to a save, is not shown. */
  const readings = useRef<{ asked: number; past: number; out: { counts: () => boolean; n: number; answer: Promise<Err | null> } | null }>({ asked: 0, past: 0, out: null });

  /** Reads the record and starts from it; nothing is sent. The error, if it could not be read. */
  async function readOnce(contactId: string, n: number, known: () => void): Promise<Err | null> {
    const { body } = await client.call('get_contact', { workspaceId, contactId });
    if (!here.current || n <= readings.current.past) return null;
    if (isErr(body)) return body;
    if (body.erased === true) return { ok: false, error: 'contact_erased', contactId };
    const contactNow = body.contact as unknown as Contact;
    if (contactNow.id !== contactId) return { ok: false, error: 'contact_merged', contactId, survivorId: contactNow.id };
    readings.current.past = n;
    known();
    flushSync(() => latest.current.adopt(storedOf(contactNow)));
    return null;
  }

  /** Until this form knows what the books hold (`contact-save.md`, K2). A reading on its way that will tell is waited for. */
  async function readBooks(): Promise<Err | null> {
    const contactId = contact?.id;
    if (contactId === undefined) return null;
    await kept.entry.quiet(LET_GO_WAIT_MS);
    while (here.current && kept.entry.isUnread) {
      const at = readings.current;
      if (at.out === null || !at.out.counts() || at.out.n <= at.past) {
        const { counts, known } = kept.entry.reads();
        const n = (at.asked += 1);
        at.out = { counts, n, answer: readOnce(contactId, n, known) };
      }
      const { out } = at;
      const failed = await out.answer;
      if (at.out === out) at.out = null;
      if (failed !== null) return failed;
    }
    return null;
  }

  /** Reads without being asked: a reading that fails is no message then, a contact that is gone is. */
  async function looks() {
    const failed = await readBooks();
    if (here.current && (failed?.error === 'contact_erased' || failed?.error === 'contact_merged')) setFormError(failed);
  }

  // A form begins knowing nothing, and it reads again when a save it did not send itself may have changed the books.
  useEffect(() => {
    if (mode === 'create') return undefined;
    kept.entry.begins();
    void looks();
    return kept.entry.attach({ redraw: () => undefined, startOver: () => undefined, landed: () => void looks() });
  }, [kept.entry]); // eslint-disable-line react-hooks/exhaustive-deps

  /** «Eingaben verwerfen» of a change that may be in the books: they are read, and the form says when they cannot be. */
  async function letGo() {
    listIsOld.current = true;
    const failed = await readBooks();
    if (failed !== null && here.current) setFormError(failed);
  }

  /** May this click go on? Only when the books are known and hold what stood on the screen at the click, and nothing was typed since. If not, it says so. */
  async function goesOn(clicked: ReturnType<typeof onScreen>): Promise<boolean> {
    const failed = await readBooks();
    if (!here.current) return false;
    if (failed === null && sameEntry(clicked, onScreen())) return true;
    setFormError(failed ?? { ok: false, error: MOVED });
    return false;
  }

  /** True when the books hold everything the form shows; otherwise the form stays open and says why, or holds what was typed on. */
  async function saveChange(contactId: string, clicked = onScreen()): Promise<boolean> {
    if (kept.entry.isUnread && !(await goesOn(clicked))) return false;
    const saved = await saveRecord({
      entry: kept.entry,
      change: latest.current.change(),
      texts: comparables,
      send: (args) => client.call('update_contact', { workspaceId, contactId, ...args }),
      here: () => here.current,
    });
    if (saved.end !== 'refused') listIsOld.current = true;
    if (saved.end === 'elsewhere') return false;
    if (saved.end === 'open') return finishError(saved.error), false;
    // What was asked before this answer is older than it.
    readings.current.past = readings.current.asked;
    // A save let go of was found: once the books are read, the click goes on under a key of its own.
    if (saved.end === 'unread') return saveChange(contactId, clicked);
    const now = saved.end === 'stored' ? saved.patch : saved.now;
    flushSync(() => latest.current.adopt({ ...latest.current.stored, ...now }));
    if (saved.end === 'refused') return finishError(saved.error), false;
    // Another save landed while this one was out: only a reading after both tells what the books hold.
    const failed = await readBooks();
    if (!here.current) return false;
    if (failed !== null) return setFormError(failed), false;
    // Typed on while the save was out: that is not saved yet.
    if (Object.keys(latest.current.change().patch).length > 0) return false;
    kept.entry.isStored();
    return true;
  }

  function finishError(err: Err) {
    setSaving(false);
    if (err.error === 'invalid_vat_number') {
      setVatError(t('contact.invalidVatNumber'));
      setInvalidTick((n) => n + 1);
    } else if (err.error === 'invalid_payment_terms_days') {
      // The engine's own bound, should the field ever let one through: said at the field.
      setTermsError(t('contact.error.paymentTerms'));
      setInvalidTick((n) => n + 1);
    } else if (err.error === 'employer_must_be_company') {
      // Inline on the field that caused it, naming the rule, never a bare toast (spec C00 §6).
      setEmployerError(t('contact.error.employerMustBeCompany'));
      setInvalidTick((n) => n + 1);
    } else if (own.refused(err)) {
      setInvalidTick((n) => n + 1);
    } else {
      // A refusal that belongs to no field: the banner, the one place left for it (K-31).
      setFormError(err);
    }
  }

  /**
   * What an EMPTY terms field means, in words: the Firmenprofil's Standard-Zahlungsfrist with its days,
   * "sofort" when the Standard is none or 0 (documents then fall due on their own date), or plain
   * "Standard" while the workspace default is not known.
   */
  const standardTerms =
    workspaceTermsDays === undefined
      ? t('contact.paymentTermsStandardUnknown')
      : workspaceTermsDays === null || dueOnDocumentDate(workspaceTermsDays, workspaceTermsRule)
        ? t('contact.paymentTermsStandardImmediate')
        : workspaceTermsRule === 'days'
          ? t('contact.paymentTermsStandard', { days: workspaceTermsDays })
          : t('contact.paymentTermsStandardRule', { terms: termsWords(t, workspaceTermsDays, workspaceTermsRule) });
  const termsInfo = t('contact.paymentTermsHelp');

  /** What the person changes in one of the five fields a template fills: from then on it is their own answer. */
  function preset(field: Preset, to: Partial<Presets>) {
    answers(field);
    if (to.kind !== undefined) choseKind(to.kind);
    if (to.currency !== undefined) setDefaultCurrency(to.currency);
    if (to.days !== undefined) setPaymentTermsDays(to.days);
    if (to.rule !== undefined) setPaymentTermsRule(to.rule);
    if (to.lang !== undefined) setLang(to.lang);
    if (to.segments !== undefined) setSegments(to.segments);
  }
  const FROM: Record<Preset, unknown> = { kind: template?.values.kind, currency: template?.values.defaultCurrency, terms: template?.values.paymentTermsDays, lang: template?.values.lang, segment: template?.values.segments };
  const fromTemplate = (field: Preset) => (template !== undefined && FROM[field] !== undefined && !answered.includes(field) ? <span className="ct-from-template" role="img" aria-label={t('contact.fromTemplate')}><VOCABULARY.copy.glyph size={12} aria-hidden="true" /></span> : undefined);

  // A company has no employer field, so what moved there is said at the kind that clears it.
  const employerMoved = meanwhile('companyContactId', (id) => contacts.find((c) => c.id === id)?.name ?? id);

  // The refusal has done its work once every field that had moved is settled.
  const settled = formError?.error === 'value_changed' && !(Object.keys(patched) as StoredField[]).some(moved);

  // What was typed for a merged contact goes along to the one that stayed, if it is kept at all and nothing waits there.
  const person = personNow();
  const goesAlong =
    formError?.error === 'contact_merged' && 'data-kept' in kept.mark && typeof person === 'string' && readKept(keptName(person, workspaceId, `contacts.edit/${String(formError.survivorId)}`)) === null;

  const footer = (
    <>
      <button type="button" className="btn btn--secondary" onClick={close}>
        {t('contact.cancel')}
      </button>
      <button type="button" className="btn btn--primary" disabled={saving || templates === null} onKeyDown={onlyOnce} onClick={(event) => void handleSave(event)}>
        {t('contact.save')}
      </button>
    </>
  );

  return (
    <DetailDrawer
      open
      onClose={close}
      title={mode === 'create' ? t('contact.new') : t('contact.editTitle')}
      closeLabel={t('contact.close')}
      footer={footer}
      kept={kept}
    >
      <div className="ct-editor-form form-stack" ref={formRef}>
        {formError !== null && !settled && (<ErrorBanner error={formError} {...(formError.error === 'contact_merged' ? { message: t(goesAlong ? 'contact.error.merged' : 'contact.error.mergedOnly') } : formError.error === MOVED ? { message: t('contact.error.movedSince') } : {})} />)}

        {mode === 'create' ? (
          <>
            {/* The new contact as picked on 24.12.2026 («Field in the form»): the template and the name first, the address,
                then the five values a template fills. What the form asks beside that follows. */}
            <div className="form-line ct-new-first">
        {buys && templates !== null && templates.length > 0 && (
              <Field size="full" className="ct-new-template" label={t('contact.template')}>
                <Select
                  value={templateId}
                  onChange={setChosen}
                  options={[{ value: '', label: t('contact.templateNone') }, ...templates.map((x) => ({ value: x.id, label: x.name })), ...(templateId !== '' && template === undefined ? [{ value: templateId, label: t('contact.templateGone') }] : [])]}
                  ariaLabel={t('contact.template')}
                />
              </Field>
            )}

        <Field size="full" label={t('contact.name')} hint={meanwhile('name')} error={nameError === null ? undefined : fieldError(nameError)}>
              <input
                className="field"
                value={name}
                required
                onChange={(event) => {
                  setName(event.target.value);
                  if (nameError !== null && event.target.value.trim() !== '') setNameError(null);
                }}
              />
            </Field>
            </div>
          </>
        ) : (
          <>
        <Field size="full" label={t('contact.partyRole')} hint={meanwhile('partyRole', (role) => t(`contact.role.${role}`))}>
          <Select
            value={partyRole}
            onChange={(value) => setPartyRole(value as PartyRole)}
            options={PARTY_ROLES.map((role) => ({ value: role, label: t(`contact.role.${role}`) }))}
            ariaLabel={t('contact.partyRole')}
          />
        </Field>

        <Field size="full" label={t('contact.name')} hint={meanwhile('name')} error={nameError === null ? undefined : fieldError(nameError)}>
          <input
            className="field"
            value={name}
            required
            onChange={(event) => {
              setName(event.target.value);
              if (nameError !== null && event.target.value.trim() !== '') setNameError(null);
            }}
          />
        </Field>

          </>
        )}

        {own.belowName}

        <h3 className="form-section-title">{t('contact.addressGroup')}</h3>
        <div data-changed-group>
        <div className="ct-address-grid">
          <Field size="full" className="ct-street" label={t('contact.address')}>
            <input className="field" value={street} onChange={(event) => setStreet(event.target.value)} />
          </Field>
          <Field size="full" label={t('contact.houseNo')}>
            <input className="field" value={houseNo} onChange={(event) => setHouseNo(event.target.value)} />
          </Field>
          <Field size="full" label={t('contact.zip')}>
            <input
              className="field"
              inputMode="numeric"
              value={zip}
              onChange={(event) => setZip(event.target.value)}
            />
          </Field>
          <Field size="full" label={t('contact.city')}>
            <input className="field" value={city} onChange={(event) => setCity(event.target.value)} />
          </Field>
          <Field size="full" label={t('contact.country')}>
            <input className="field" value={country} onChange={(event) => setCountry(event.target.value)} />
          </Field>
        </div>
        {moved('address') && (
          <p className="field-hint">
            {meanwhile('address', (text) => {
              const [streetNow, houseNow, zipNow, cityNow, countryNow] = JSON.parse(text) as string[];
              return [`${streetNow} ${houseNow}`, `${zipNow} ${cityNow}`, countryNow].map((line) => (line ?? '').trim()).filter((line) => line !== '').join(', ');
            })}
          </p>
        )}
        </div>

        {mode === 'create' && (
          <>
        {/* What a template fills in, C00's company|person axis (US-C00.1) among it: it is orthogonal to the role above. */}
        <PresetFields
          values={{ kind, currency: defaultCurrency, days: paymentTermsDays, rule: paymentTermsRule, lang, segments }}
          segments={allSegments(contacts)}
          onChange={preset}
          mark={fromTemplate}
          hint={(field) => (field === 'kind' ? (meanwhile('kind', (k) => t(`contact.kind.${k}`)) ?? (kind === 'company' ? employerMoved : undefined)) : field === 'currency' ? meanwhile('defaultCurrency') : field === 'terms' ? termsMeanwhile() : undefined)}
          termsPlaceholder={standardTerms}
          termsInfo={termsInfo}
          termsError={termsError === null ? undefined : fieldError(termsError)}
        />


        <Field size="full" label={t('contact.partyRole')} hint={meanwhile('partyRole', (role) => t(`contact.role.${role}`))}>
          <Select
            value={partyRole}
            onChange={(value) => setPartyRole(value as PartyRole)}
            options={PARTY_ROLES.map((role) => ({ value: role, label: t(`contact.role.${role}`) }))}
            ariaLabel={t('contact.partyRole')}
          />
        </Field>

          </>
        )}

        <div className="ct-field-row">
          <Field label={t('contact.email')} hint={meanwhile('email')}>
            <input
              className="field"
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </Field>
          <Field label={t('contact.vatNumber')} hint={meanwhile('vatNumber')} error={vatError === null ? undefined : fieldError(vatError)}>
            <input
              className="field t-num"
              value={vatNumber}
              placeholder={t('contact.vatNumberExample')}
              onChange={(event) => setVatNumber(event.target.value)}
            />
          </Field>
        </div>

        {mode !== 'create' && (
          <>
        {/* What a template fills in, C00's company|person axis (US-C00.1) among it: it is orthogonal to the role above. */}
        <PresetFields
          values={{ kind, currency: defaultCurrency, days: paymentTermsDays, rule: paymentTermsRule, lang, segments }}
          segments={allSegments(contacts)}
          only={['kind', 'currency', 'terms']}
          onChange={preset}
          mark={fromTemplate}
          hint={(field) => (field === 'kind' ? (meanwhile('kind', (k) => t(`contact.kind.${k}`)) ?? (kind === 'company' ? employerMoved : undefined)) : field === 'currency' ? meanwhile('defaultCurrency') : field === 'terms' ? termsMeanwhile() : undefined)}
          termsPlaceholder={standardTerms}
          termsInfo={termsInfo}
          termsError={termsError === null ? undefined : fieldError(termsError)}
        />

          </>
        )}

        {/* The employer link, offered only for a PERSON, and only ever listing companies: the
            engine refuses a person as an employer, so offering one would be a dead end the form
            created. A person with no employer is perfectly valid, hence the empty option. */}
        {kind === 'person' && (
          <Field
            id={`${titleId}-employer`}
            size="full"
            label={t('contact.field.employer')}
            hint={employerMoved}
            error={employerError === null ? undefined : fieldError(employerError)}
          >
            <Select
              value={companyContactId}
              onChange={(value) => setCompanyContactId(value)}
              options={[
                { value: '', label: t('contact.field.employerNone') },
                ...contacts
                  .filter((c) => kindOf(c) === 'company' && c.id !== contact?.id)
                  .map((c) => ({ value: c.id, label: c.name })),
              ]}
              invalid={employerError !== null}
              describedBy={employerError !== null ? `${titleId}-employer-error` : undefined}
              ariaLabel={t('contact.field.employer')}
            />
          </Field>
        )}

        {/* The free text a new contact is read from. A stored contact has no such field, so an edit never offers it. */}
        {mode === 'create' ? (
          <Field size="full" label={t('contact.description')}>
            <textarea
              className="field ct-textarea"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </Field>
        ) : null}

        {own.group}
      </div>
    </DetailDrawer>
  );
}
