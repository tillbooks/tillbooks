/** Why the engine did not take something, in words. What this page has no words for is said in the engine's own. */
import { refusalText } from '../../../components/states';
import type { useT } from '../../../i18n';
import type { Err } from '../../../lib/client';

const OWN = [
  'row_not_found',
  'newer_changes',
  'draft_changed',
  'document_immutable',
  'permission_denied',
  'already_billed',
  'invalid_date',
  'invalid_period',
  'period_spans_rate_change',
  'validity_in_past',
  'wrong_vat_direction',
  'nothing_to_undo',
  'source_not_restorable',
  'not_found',
  'currency_mismatch',
  'price_required',
  'invalid_qty',
  'invalid_line',
  'unknown_item',
  'tax_code_required',
  'source_head',
] as const;
const KEYS: Record<string, string> = Object.fromEntries(OWN.map((code) => [code, `beleg.refused.${code}`]));

export function refusalWords(t: ReturnType<typeof useT>, error: Err): string {
  if (error.error === 'invalid_line' && typeof error.value === 'number' && error.value < 0) return t(error.field === 'quantityMilli' ? 'beleg.refused.negative_quantity' : 'beleg.refused.negative_price');
  // Asked for another currency, the draft names both; an article that has no price in the draft's names one.
  if (error.error === 'currency_mismatch' && typeof error.to === 'string') return t('beleg.refused.currency_change', { from: String(error.from ?? ''), to: error.to });
  if (error.error === 'line_set_not_addable') {
    const rows = Array.isArray(error.problems) ? (error.problems as Err[]) : [];
    return t('beleg.refused.set', { name: String(error.name ?? ''), why: rows.map((p) => `${typeof p.description === 'string' && p.description !== '' ? p.description : String(p.row ?? '')}: ${refusalWords(t, p)}`).join(' ') });
  }
  if (error.error === 'not_found' && error.field === 'lineSetId') return t('beleg.refused.set_gone');
  if (error.reason === 'contact_erased' || error.error === 'contact_erased') return t('beleg.refused.contact_erased');
  if (error.error === 'setting_off' && error.setting === 'documents.edit_after_issue') return t('beleg.refused.after_off');
  if (error.error === 'name_taken') return t('beleg.refused.set_name', { name: String(error.name ?? '') });
  const reason = typeof error.reason === 'string' && error.reason.includes(' ') ? t('beleg.refused.reason', { reason: error.reason }) : null;
  // «Eine Eingabe war ungültig» says less than the engine does.
  if (error.error === 'invalid_input' && reason !== null) return reason;
  return refusalText(t, error, { keys: KEYS, params: { currency: String(error.documentCurrency ?? '') }, fallbackText: reason ?? t('document.genericError') });
}
