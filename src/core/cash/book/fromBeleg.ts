/**
 * D243 R01 ka-book-photo: a photographed Kassenbeleg becomes a DRAFT cash entry (`cash.beleg_to_draft`, off by
 * default). The A31 capture already reads the receipt (`captures` keyed on the stored file, the live
 * `capture_fields`: `amount`, `invoice_date`, `vendor_name`, `vat_rate`); this read turns those figures into a
 * `book_cash_entry` input and says what is missing. It NEVER posts: the person (or the agent, under the `post`
 * dial) books the draft with `book_cash_entry`.
 *
 * The automatic part (a captured receipt PAID IN CASH drafting the entry by itself instead of waiting for a bank
 * line) needs a payment-method field the capture does not read today: recorded as partial in the R01 status file.
 * §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../../context.js';
import { ok, err } from '../../result.js';
import type { Result } from '../../result.js';
import { getSetting } from '../../settings/settings.js';
import { isRegisterRejection, resolveRegister } from '../registers.js';

/** The input code a receipt's printed rate suggests (Ziffer 405, übriger Betriebsaufwand, the cash-book default). */
const INPUT_CODE_FOR_RATE: Readonly<Record<string, string>> = { '8.1': 'VST-I', '2.6': 'VST-I26', '3.8': 'VST-I38' };

function parse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function cashEntryFromBeleg(ctx: WorkspaceContext, input: { fileId?: unknown; registerId?: unknown }): Result {
  if (!getSetting<boolean>(ctx, 'cash.beleg_to_draft')) return err('beleg_to_draft_off', { setting: 'cash.beleg_to_draft' });
  if (typeof input.fileId !== 'string' || input.fileId === '') return err('invalid_input', { field: 'fileId' });
  const reg = resolveRegister(ctx, input.registerId);
  if (isRegisterRejection(reg)) return reg;
  const file = ctx.store.db.prepare('SELECT 1 FROM stored_file WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.fileId);
  if (file === undefined) return err('file_not_found', { fileId: input.fileId });
  const capture = ctx.store.db
    .prepare("SELECT id FROM captures WHERE workspace_id = ? AND document_id = ? AND status != 'discarded' ORDER BY created_at DESC LIMIT 1")
    .get(ctx.workspaceId, input.fileId) as { id: string } | undefined;
  if (capture === undefined) return err('not_captured', { fileId: input.fileId });
  const rows = ctx.store.db
    .prepare('SELECT key, value FROM capture_fields WHERE workspace_id = ? AND capture_id = ? AND superseded = 0')
    .all(ctx.workspaceId, capture.id) as { key: string; value: string }[];
  const fields = new Map(rows.map((r) => [r.key, parse(r.value)]));
  const amount = fields.get('amount') as { minor?: unknown; currency?: unknown } | undefined;
  const date = fields.get('invoice_date');
  const vendor = fields.get('vendor_name');
  const rate = fields.get('vat_rate');
  const missing: string[] = [];
  const draft: Record<string, unknown> = { registerId: reg.id, direction: 'out', reasonId: 'uebriger_aufwand', belegFileIds: [input.fileId] };
  if (amount !== undefined && typeof amount.minor === 'number' && amount.minor > 0) draft['amountMinor'] = amount.minor;
  else missing.push('amountMinor');
  if (typeof date === 'string') draft['date'] = date;
  else missing.push('date');
  if (typeof vendor === 'string' && vendor !== '') draft['party'] = vendor;
  else missing.push('party');
  if (typeof rate === 'string' && INPUT_CODE_FOR_RATE[rate] !== undefined) draft['vatCode'] = INPUT_CODE_FOR_RATE[rate];
  const currency = amount !== undefined && typeof amount.currency === 'string' ? amount.currency : null;
  const warnings = currency !== null && currency !== reg.currency ? ['currency_differs_from_kasse'] : [];
  missing.push('purpose');
  return ok({ captureId: capture.id, draft, missing, warnings });
}
