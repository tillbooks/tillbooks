/**
 * G23 (D230): THE STANDARD PACKAGES, starting points for a kind of business. SYNTHETIC BY CONSTRUCTION: invented
 * from scratch, no value derived from a real book (private-data policy). No human-only and no non-portable key,
 * so an agent can set one up through the per-item calls too (the corpus test asserts both).
 */

import type { WorkspaceContext } from '../../context.js';
import { ok, type Result } from '../../result.js';
import { CURRENT_FORMAT_VERSION, PACKAGE_FORMAT, type ConfigPackage } from './package.js';
import { BETRIEBSART_DEFS, betriebsartSettings } from '../../settings/bookAreas.js';
import { PROFILE_PACKAGES } from './profiles.js';

/**
 * D257 item 1 (owner, 30.11.2026): THE SIX BETRIEBSARTEN, one package each. "Anlegen" on `/first-run` asks for
 * one and applies it (`config_apply`, a person's act); an agent sets the same up through the fourteen
 * `settings_set` calls `config_diff` lists. Each names EVERY area, on or off, so applying one over a book gives
 * exactly its menu and keeps nothing of the last. Areas only: the item form and the other settings stay as the
 * book has them.
 */
export const BETRIEBSART_PACKAGES: readonly ConfigPackage[] = BETRIEBSART_DEFS.map((b) => ({
  format: PACKAGE_FORMAT,
  formatVersion: CURRENT_FORMAT_VERSION,
  meta: { id: b.packageId, label: { en: b.label.en, 'de-CH': b.label['de-CH'] } },
  layers: { settings: betriebsartSettings(b), forms: {}, fields: {}, plugins: [] },
}));

/**
 * G23 US-G23.16: the profiles `team`, `gruppe` («Mehrere Firmen») and `grossbetrieb` come first (`./profiles.ts`);
 * they may carry human-only keys (US-G23.18), every other standard may not.
 */
export const STANDARD_PACKAGES: readonly ConfigPackage[] = [
  ...PROFILE_PACKAGES,
  {
    format: PACKAGE_FORMAT,
    formatVersion: CURRENT_FORMAT_VERSION,
    meta: { id: 'freelancer', label: { en: 'Freelancer, services', 'de-CH': 'Freelancer, Dienstleistungen' } },
    layers: {
      settings: { 'attention.tasks_due_days': 7 },
      forms: { item: { order: [], hidden: ['category', 'stock'], required: [], prefill: { kind: 'service', unit: 'hour' } } },
      fields: {},
      plugins: [],
    },
  },
  {
    format: PACKAGE_FORMAT,
    formatVersion: CURRENT_FORMAT_VERSION,
    meta: { id: 'gmbh_stock', label: { en: 'GmbH with stock', 'de-CH': 'GmbH mit Lager' } },
    layers: {
      settings: { 'dunning.letter_date': 'today' },
      forms: { item: { order: [], hidden: [], required: ['category', 'sku', 'unit'], prefill: { kind: 'product', unit: 'piece' } } },
      fields: {},
      plugins: [],
    },
  },
  {
    format: PACKAGE_FORMAT,
    formatVersion: CURRENT_FORMAT_VERSION,
    meta: { id: 'treuhand_client', label: { en: 'Fiduciary client', 'de-CH': 'Treuhand-Mandat' } },
    layers: {
      settings: { 'audit.ask_reason': 'optional', 'checklists.attention_window_days': 30 },
      forms: { item: { order: [], hidden: [], required: ['revenue_account', 'tax_code'], prefill: {} } },
      fields: {},
      plugins: [],
    },
  },
  // D278's profile `gruppe` («Mehrere Firmen», D287 point 3) is one of the PROFILE_PACKAGES above (`./profiles.ts`),
  // which carry the whole D278 list that exists today (its `time.four_eyes = on` included). The first start offers it
  // once a second company is entered (Erste Schritte, pick C, `setup.profile_suggest`); a person applies it.
  ...BETRIEBSART_PACKAGES,
];

export type ConfigStandardsOk = { standards: ConfigPackage[] };

export function configStandards(ctx: WorkspaceContext): Result<ConfigStandardsOk> {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  return ok<ConfigStandardsOk>({ standards: STANDARD_PACKAGES.map((p) => structuredClone(p) as ConfigPackage) });
}
