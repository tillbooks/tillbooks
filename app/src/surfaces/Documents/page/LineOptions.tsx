/** What stands below an open position (P13): its VAT, when it was done, and on a quote whether it is an option. */
import { formatDate, useT } from '../../../i18n';
import { bookToday } from '../../../lib/bookDay';
import type { DocumentType } from '../model';
import { AskAgent } from './AskAgent';
import { DayField, PickOne, PickSwitch, PickVatCode } from './bound';
import type { EditOp, PageLine } from './draftTypes';
import { OpenWhy } from './OpenEntries';
import { usePage } from './pageContext';
import { PriceSlot } from './PriceSlot';
import { nameOf, rateText, readRate } from './rows';
import { typedAt } from './useDraft';
import { useRatesOn } from './useRatesOn';

const OTHER = '#other';
/** What stands below an open position; closed, the position says for them what is not stored. */
export const OPTION_FIELDS = ['taxCode', 'supplyDate', 'supplyPeriodEnd', 'optional'] as const;

/** The same place on a document that is not edited here: the facts as words. */
export function LineFacts({ line }: { line: PageLine }) {
  const t = useT();
  const { view, book, sheet } = usePage();
  const day = (line.supplyDate ?? view?.document.supplyDate ?? view?.document.issueDate ?? '').slice(0, 10);
  const end = (line.supplyPeriodEnd ?? '').slice(0, 10);
  const rate = readRate(line, book.taxCodes, sheet.sheet?.rateOf);
  return (
    <div className="beleg-lo is-read">
      {rate !== null && (
        <div className="beleg-fl">
          <span>{t('document.editor.vat')}</span>
          <span className="beleg-price-words t-num">{rate}</span>
        </div>
      )}
      {day !== '' && (
        <div className="beleg-fl">
          <span>{t('beleg.line.supplyLabel')}</span>
          <span className="beleg-price-words t-num">{end === '' ? formatDate(day) : `${formatDate(day)} – ${formatDate(end)}`}</span>
        </div>
      )}
      <PriceSlot documentId={view?.document.id ?? ''} lineId={line.id} />
    </div>
  );
}

export function LineOptions({ line, n }: { line: PageLine; n: number }) {
  const t = useT();
  const { draft, view, book, type, currency } = usePage();
  const contact = book.contacts.find((c) => c.id === view?.document.contactId);
  const at = (what: string) => `line:${line.id}:${what}`;
  const set = (fields: Record<string, unknown>): EditOp[] => [{ op: 'line_set', lineId: line.id, fields }];
  // `none` (a deposit) is no code of the company: it is the picker's own «no VAT», not a code that is gone.
  const code = line.taxCode === 'none' ? '' : (line.taxCode ?? '');
  const day = line.supplyDate?.slice(0, 10) ?? null;
  const topDay = view?.document.supplyDate?.slice(0, 10) ?? bookToday();
  const vat = { at: at('taxCode'), name: (of: number) => t('beleg.line.vat', { n: of }), n };
  // The rates a sale is charged at, one press each; everything without one needs its reason and is picked from the list.
  const quick = book.taxCodes.filter((c) => c.active && c.kind === 'output').sort((a, b) => b.rateBp - a.rateBp).slice(0, 3);
  // Each with the rate it had on the day of this supply, as the paper will say it.
  const rateOn = useRatesOn(quick, day ?? topDay);
  const known = quick.some((c) => c.code === code);
  const until = at('supplyPeriodEnd');
  return (
    <div className="beleg-lo">
      <div className="beleg-fl">
        <span aria-hidden="true">{t('document.editor.vat')}</span>
        <span className="beleg-vat-pick">
          {quick.length > 0 && (
            <PickOne
              {...vat}
              as="row"
              value={known ? code : OTHER}
              options={[...quick.map((c) => ({ value: c.code, label: rateOn[c.code] ?? rateText(c.code, book.taxCodes) })), { value: OTHER, label: '0 %' }]}
              ops={(v) => set({ taxCode: v === OTHER ? null : v })}
            />
          )}
          {(!known || quick.length === 0) && (
            <PickVatCode
              {...vat}
              id={`beleg-vat-${line.id}`}
              says={t('beleg.line.vatReason', { n })}
              codes={book.taxCodes}
              direction="sales"
              domesticCustomer={(contact?.address?.country ?? '').toUpperCase() === 'CH'}
              value={code}
              ops={(v) => set({ taxCode: v })}
              needsConfig={book.ready && book.taxCodes.length === 0}
              invalidCode={book.ready && code !== '' && !book.taxCodes.some((c) => c.code === code)}
            />
          )}
        </span>
      </div>
      <div className="beleg-fl is-date">
        <span aria-hidden="true">{t('beleg.line.supplyLabel')}</span>
        <DayField at={at('supplyDate')} name={(of) => t('beleg.line.supply', { n: of })} n={n} day={day} follows={topDay} ops={(iso) => set({ supplyDate: iso, ...(iso === null ? { supplyPeriodEnd: null } : {}) })} />
      </div>
      {(day !== null || typedAt(draft, until) !== null) && (
        <div className="beleg-fl is-date">
          <span aria-hidden="true">{t('document.editor.linePeriodEnd')}</span>
          <DayField at={until} name={(of) => t('document.editor.linePeriodEndAria', { number: of })} n={n} day={line.supplyPeriodEnd?.slice(0, 10) ?? null} min={day} ops={(iso) => set({ supplyPeriodEnd: iso })} />
        </div>
      )}
      <PriceSlot documentId={view?.document.id ?? ''} lineId={line.id} n={n} />
      {type === 'quote' && <PickSwitch at={at('optional')} name={(of) => t('beleg.open.at', { name: t('beleg.line.option'), n: of })} n={n} held={line.optional === true} words={t('beleg.line.option')} ops={(on) => set({ optional: on })} />}
      <AskAgent about={{ type: type as DocumentType, number: view?.document.number ?? null, customer: contact?.name ?? null, totalMinor: null, currency, line: { n, name: nameOf(line) } }} />
      <OpenWhy keys={OPTION_FIELDS.map(at)} />
    </div>
  );
}
