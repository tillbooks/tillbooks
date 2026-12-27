/**
 * C00 US-C00.40: the setting that names the template for new customers, and its rule. A leaf, so the settings module can
 * judge the value without importing the contacts (`./contactTemplates.ts` reads the setting and copies the template).
 */
import type { WorkspaceContext } from '../context.js';
import { err, type Err } from '../result.js';

/** The template a new customer takes when the call names none; empty: none, as before. */
export const CONTACT_TEMPLATE_DEFAULT_SETTING = 'contacts.default_template';

/** Empty, or a template of this company. */
export function refuseDefaultContactTemplate(ctx: WorkspaceContext, key: string, value: unknown): Err | null {
  if (value === '') return null;
  const found =
    typeof value === 'string' && ctx.store.db.prepare('SELECT 1 AS x FROM contact_template WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, value) !== undefined;
  return found ? null : err('contact_template_not_found', { key, value });
}
