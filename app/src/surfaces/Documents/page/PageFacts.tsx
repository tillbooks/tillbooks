/** Who, when, until when, in which money (P7), and the words around the table, opened in place (P8). */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import { contactHref } from '../../../lib/addresses';
import { NoteGlyph, PersonGlyph, TextLinesGlyph, VOCABULARY } from '../../../components/icons';
import { useT } from '../../../i18n';
import { bookToday } from '../../../lib/bookDay';
import { isEmptyValue } from '../../Customization/ownFieldValue';
import { OwnFieldRows, type OwnRecord } from '../../Customization/OwnRecordFields';
import type { FxState } from '../currency';
import { CurrencyPicker } from '../CurrencyPicker';
import { dueDateByRule, termsWords } from '../../../lib/paymentTerms';
import { dueDateDerivation } from '../invoice';
import { DayField, LongText, PickCurrency, PickCustomer, TextField } from './bound';
import { DuePicker } from './DuePicker';
import { KindPicker } from './KindPicker';
import type { EditOp } from './draftTypes';
import { OpenWhy } from './OpenEntries';
import { usePage } from './pageContext';
import { NoteMark } from './parts';

type Words = 'texts' | 'address' | 'note' | 'own';

function SetText({ field, label, wide = false }: { field: 'title' | 'reference' | 'intro' | 'outro' | 'notes'; label: string; wide?: boolean }) {
  const { view } = usePage();
  const at = `set:${field}`;
  const place = { at, name: label, stored: (view?.document[field] as string | null | undefined) ?? '', ops: (text: string): EditOp[] => [{ op: 'set', fields: { [field]: text.trim() === '' ? null : text } }] };
  return (
    <label className={wide ? 'beleg-fl is-wide' : 'beleg-fl'}>
      <span aria-hidden="true">{label}</span>
      {wide ? <LongText {...place} /> : <TextField {...place} />}
      <OpenWhy keys={[at]} />
    </label>
  );
}

export interface PageFactsProps {
  workspaceId: string;
  /** Before the first entry the kind can still be chosen. */
  kinds: boolean;
  customerOpen: boolean;
  onCustomerOpen: (open: boolean) => void;
  onFx: (state: FxState) => void;
  own: OwnRecord;
}

export function PageFacts({ workspaceId, kinds, customerOpen, onCustomerOpen, onFx, own }: PageFactsProps) {
  const t = useT();
  const { view, book, type, currency, locked, derived, notes, lead } = usePage();
  const [words, setWords] = useState<Words | null>(null);
  const [dueOpen, setDueOpen] = useState(false);
  useEffect(() => {
    if (lead === null) return;
    if (lead.key === 'own') setWords('own');
    else if (lead.key === 'set:notes') setWords('note');
    else if (/^set:(title|reference|intro|outro)$/.test(lead.key)) setWords('texts');
    else if (lead.key === 'set:dueDate' || lead.key === 'set:validUntil') setDueOpen(true);
  }, [lead]);
  const doc = view?.document;
  const today = bookToday();
  const contact = book.contacts.find((c) => c.id === doc?.contactId);
  const set = (what: string) => (value: string | null): EditOp[] => [{ op: 'set', fields: { [what]: value } }];
  const quote = type === 'quote';
  const terms = quote || type === 'order' ? null : dueDateDerivation(contact, book.termsDays, book.termsRule, doc);
  const counted = terms === null ? 'days' : (terms.rule ?? 'days');
  const due = quote ? (doc?.validUntil ?? null) : (doc?.dueDate ?? null);
  const dueField = quote ? 'validUntil' : 'dueDate';
  const day = doc?.supplyDate?.slice(0, 10) ?? null;
  const iban = book.ibanFor(currency);
  const counts: Record<Words, number> = {
    texts: [doc?.title, doc?.reference, doc?.intro, doc?.outro].filter((v) => (v ?? '') !== '').length,
    address: 0,
    note: (doc?.notes ?? '') === '' ? 0 : 1,
    own: own.defs.filter((d) => !isEmptyValue(own.values[d.key])).length,
  };
  const groups: { key: Words; label: string; icon: typeof NoteGlyph }[] = [
    { key: 'texts', label: t('beleg.words.texts'), icon: TextLinesGlyph },
    { key: 'address', label: t('beleg.words.address'), icon: PersonGlyph },
    { key: 'note', label: t('beleg.words.note'), icon: NoteGlyph },
    ...(own.defs.length === 0 ? [] : [{ key: 'own' as const, label: t('customization.fields.title'), icon: VOCABULARY.customize.glyph as typeof NoteGlyph }]),
  ];
  const a = contact?.address;
  return (
    <>
      <div className="beleg-facts">
        {kinds && (
          <div className="beleg-fl">
            <span aria-hidden="true">{t('document.column.type')}</span>
            <KindPicker />
          </div>
        )}
        <div className="beleg-fl is-customer">
          <span className="beleg-flh">
            <span aria-hidden="true">{t('document.editor.customer')}</span>
            <NoteMark note={notes.customer} />
          </span>
          <PickCustomer at="set:contactId" name={t('document.editor.customer')} still={derived} workspaceId={workspaceId} book={book} value={doc?.contactId ?? null} ops={set('contactId')} open={customerOpen} onOpen={onCustomerOpen} />
        </div>
        <div className="beleg-fl is-date">
          <span aria-hidden="true">{t('document.editor.date')}</span>
          <DayField at="set:supplyDate" name={t('document.editor.date')} still={derived} day={day} follows={today} ops={set('supplyDate')} />
        </div>
        {type !== 'order' && (
          <div className="beleg-fl is-due">
            <span aria-hidden="true">{t(quote ? 'beleg.validUntil' : 'beleg.dueDate')}</span>
            <DuePicker
              field={dueField}
              open={dueOpen}
              onOpen={setDueOpen}
              value={due === '' ? null : (due?.slice(0, 10) ?? null)}
              from={today}
              terms={
                terms === null
                  ? null
                  : {
                      date: dueDateByRule(today, terms.days, counted),
                      words:
                        terms.source === 'document_date'
                          ? t('beleg.due.atOnce')
                          : t(terms.source === 'order' ? 'beleg.due.order' : terms.source === 'contact' ? 'beleg.due.contact' : 'beleg.due.company', { terms: termsWords(t, terms.days, counted) }),
                    }
              }
            />
          </div>
        )}
        <CurrencyPicker
          value={currency}
          own={(options) => <PickCurrency at="set:currency" name={t('document.editor.currency')} value={currency} options={options} otherWord={t('invoice.currency.other')} codeName={t('invoice.currency.otherCode')} ops={set('currency')} />}
          baseCurrency={book.baseCurrency}
          iban={iban.iban}
          mappedProblem={iban.problem}
          issueDate={day ?? today}
          qrDate={today}
          posts={type === 'invoice' || type === 'credit_note'}
          isInvoice={type === 'invoice'}
          readOnly={locked || derived}
          onFxStateChange={onFx}
        />
        <div className="beleg-fwhy">
          <OpenWhy keys={['set:contactId', 'set:supplyDate', ...(dueOpen || type === 'order' ? [] : [`set:${dueField}`]), 'set:currency']} />
        </div>
        <span className="beleg-space" />
        <div className="beleg-groups">
          {groups.map((g) => (
            <button key={g.key} type="button" className="beleg-gb" aria-expanded={words === g.key} aria-controls={words === g.key ? 'beleg-words' : undefined} onClick={() => setWords(words === g.key ? null : g.key)}>
              <g.icon size={16} />
              {g.label}
              {counts[g.key] > 0 && <span className="beleg-n t-num">{counts[g.key]}</span>}
            </button>
          ))}
        </div>
      </div>
      {words !== null && (
        <div id="beleg-words" role="group" aria-label={groups.find((g) => g.key === words)?.label} className="beleg-words">
          {words === 'texts' && (
            <>
              <SetText field="title" label={t('beleg.field.title')} />
              <SetText field="reference" label={t('beleg.field.reference')} />
              <SetText field="intro" label={t('beleg.field.intro')} wide />
              <SetText field="outro" label={t('beleg.field.outro')} wide />
            </>
          )}
          {words === 'address' && (
            <div className="beleg-fl">
              <span>{t('beleg.field.billTo')}</span>
              {contact === undefined ? (
                <span className="beleg-dim">{t('beleg.chip.customer')}</span>
              ) : (
                <Link className="beleg-address" to={contactHref(contact.id)}>
                  <b>{contact.name}</b>
                  {a !== undefined && a !== null && <span>{[a.street, a.houseNo].filter(Boolean).join(' ')}</span>}
                  {a !== undefined && a !== null && <span>{[a.zip, a.city].filter(Boolean).join(' ')}</span>}
                </Link>
              )}
            </div>
          )}
          {words === 'note' && <SetText field="notes" label={t('beleg.field.note')} wide />}
          {words === 'own' && (
            <div className="is-wide">
              <OwnFieldRows key={doc?.id} record={own} />
            </div>
          )}
        </div>
      )}
    </>
  );
}
