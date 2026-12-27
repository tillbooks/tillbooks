/**
 * US-D00.14a (A13): what a purchase line could not take from its item, in words. The engine answers it as `warnings[]` on
 * `po_line_suggest`, `po_upsert` and `po_bill_draft`; each reads as one short warn Status that names the line, the account
 * or code and why. A typed price that cannot teach the supplier's list is said once, for the first line (D02 7e, C-7). Codes another capability answers there (an overrun blanket, a blocked item) are left out.
 */
import { useT } from '../../i18n';
import { Status } from '../../components/Status';

export interface FillWarning {
  code: string;
  position: number;
  /** The account number, the VAT code or the place the warning is about; null for none. */
  value: string | null;
  reason: string;
}

const CODES: ReadonlySet<string> = new Set([
  'item_expense_account_skipped',
  'line_expense_account_skipped',
  'item_tax_code_skipped',
  'line_expense_account_reset',
  'line_tax_code_reset',
]);

/** What is said about the agreement a call-off draws on, and about a place a line lost (D02 section 7h). */
const PLACES: Readonly<Record<string, string>> = { agreement_line_assumed: 'po.fill.agreementLineAssumed', line_place_cleared: 'po.fill.placeCleared', agreed_place_differs: 'po.fill.agreedPlace' };

const TEACHES_NOT: Readonly<Record<string, string>> = { price_is_tills_own: 'po.fill.priceIsTillsOwn', price_is_agreed: 'po.fill.priceIsAgreed' };

/** The fill warnings of an answer, defensively; `position` replaces the engine's for a line read before it is saved. */
export function parseFillWarnings(body: unknown, position?: number): FillWarning[] {
  const list = (body as { warnings?: unknown } | null)?.warnings;
  if (!Array.isArray(list)) return [];
  let teachesNot = false;
  return list.flatMap((raw: unknown) => {
    if (raw === null || typeof raw !== 'object') return [];
    const w = raw as Record<string, unknown>;
    if (typeof w.code === 'string' && w.code in TEACHES_NOT) {
      if (teachesNot) return [];
      teachesNot = true;
      return [{ code: w.code, position: position ?? Number(w.position ?? 0), value: null, reason: '' }];
    }
    if (typeof w.code === 'string' && w.code in PLACES) {
      return [{ code: w.code, position: position ?? Number(w.position ?? 0), value: typeof w.previousName === 'string' ? w.previousName : null, reason: '' }];
    }
    if (typeof w.code !== 'string' || !CODES.has(w.code)) return [];
    const value = w.code.includes('account') ? w.accountNumber : w.taxCode;
    return [{ code: w.code, position: position ?? Number(w.position ?? 0), value: typeof value === 'string' && value !== '' ? value : null, reason: String(w.reason ?? '') }];
  });
}

/** The lines of a call-off that do not go to the place their agreement line names, or for which nobody said where. */
export function agreedPlaceNotices(lines: readonly { agreedLocationName?: string | null; agreedPlaceDiffers?: boolean | null }[]): FillWarning[] {
  return lines.flatMap((l, i) => (l.agreedPlaceDiffers === undefined || l.agreedPlaceDiffers === false ? [] : [{ code: 'agreed_place_differs', position: i + 1, value: l.agreedLocationName ?? null, reason: '' }]));
}

export function FillWarnings({ warnings }: { warnings: readonly FillWarning[] }) {
  const t = useT();
  if (warnings.length === 0) return null;
  const text = (w: FillWarning): string => {
    const teachesNot = TEACHES_NOT[w.code];
    if (teachesNot !== undefined) return t(teachesNot, { n: w.position });
    const place = PLACES[w.code];
    if (place !== undefined) return t(place, { n: w.position, value: w.value ?? '–' });
    const account = w.code.includes('account');
    const params = { n: w.position, value: w.value === 'none' ? t('po.d236.field.noVat') : (w.value ?? '–') };
    if (w.code.endsWith('_reset')) return t(account ? 'po.fill.accountReset' : 'po.fill.codeReset', params);
    return t(account ? 'po.fill.accountSkipped' : 'po.fill.codeSkipped', { ...params, reason: t(`po.fill.reason.${w.reason}`) });
  };
  return (
    <ul className="po-fill-warnings data-table-note" role="status">
      {warnings.map((w, i) => (
        <li key={i}>
          <Status kind="warn" label={text(w)} />
        </li>
      ))}
    </ul>
  );
}
