/**
 * D243 R03 ka-mcp-photo-z (`cash.agent_drafts_takings`, default off): the agent reads a photographed Z report and
 * PROPOSES the day's takings; it never posts them itself.
 *
 * The vision half rides on the existing capture path (an E00 file, read as A31 reads a receipt): the agent hands
 * this verb the figures it read off the Z report (a gross per VAT rate and the tenders) with the file's id. The
 * verb checks the file is a stored file of THIS workspace, turns the figures into a `post_cash_takings` payload
 * (`zReportFileId` set, so the Beleg is linked to the entry) and answers its preview. The agent then calls
 * `post_cash_takings`, which the dial drafts as a Vorschlag (`post`), and a governed seat posting a Z report's
 * takings outside a person's approval is refused `agent_never_posts_takings` (`./takings.ts`). Reads only.
 */
import type { WorkspaceContext } from '../../context.js';
import { ok, err } from '../../result.js';
import type { Result } from '../../result.js';
import { cashSetting } from '../settings.js';
import { previewCashTakings } from './takings.js';
import type { TakingsInput, TakingsTenderInput } from './takings.js';

export interface ZReportInput {
  fileId: string;
  day: string;
  registerId?: string;
  rates: { rate: number | string; grossMinor: number; revenueAccountId?: string }[];
  tenders: TakingsTenderInput[];
  text?: string;
}

export function cashTakingsFromZReport(ctx: WorkspaceContext, input: ZReportInput): Result {
  if (cashSetting<string>(ctx, 'cash.agent_drafts_takings') !== 'on') return err('agent_drafts_takings_off', { setting: 'cash.agent_drafts_takings' });
  if (typeof input.fileId !== 'string' || input.fileId === '') return err('invalid_input', { field: 'fileId' });
  const file = ctx.store.db.prepare('SELECT id FROM stored_file WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.fileId);
  if (file === undefined) return err('not_found', { fileId: input.fileId });
  if (!Array.isArray(input.rates) || input.rates.length === 0) return err('invalid_input', { field: 'rates', reason: 'one gross per VAT rate, as the Z report shows it' });
  const payload: TakingsInput = {
    day: input.day,
    ...(input.registerId !== undefined ? { registerId: input.registerId } : {}),
    lines: input.rates.map((r) => ({ rate: r.rate, grossMinor: r.grossMinor, ...(r.revenueAccountId !== undefined ? { revenueAccountId: r.revenueAccountId } : {}) })),
    tenders: input.tenders,
    text: input.text ?? `Tagesumsatz ${input.day} (Z-Bon)`,
    zReportFileId: input.fileId,
  };
  const preview = previewCashTakings(ctx, payload);
  return ok({ payload, preview, nextVerb: 'post_cash_takings' });
}
