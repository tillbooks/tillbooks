/**
 * D243 R07 ka-law-procedure: THE KASSE'S WRITTEN PROCEDURE (Arbeitsanweisung), generated from the settings
 * in force. GeBüV Art. 4 asks that organisation, responsibilities, procedures and the programs used are
 * documented in work instructions, kept as long as the books; a VAT auditor asks for it beside the cash book.
 *
 * GENERATED, NEVER WRITTEN BY HAND, so it cannot drift from what TILL does: every paragraph is one settings
 * row, with its key, the value in force, whether that is the default, the row's own description, and the
 * legal source the description names. It reads the registry GENERICALLY (every row whose key starts with
 * `cash.`, `pos.` or `vouchers.`), so a key another slice adds tomorrow appears without a change here. The
 * Kassen in force close it (name, kind, currency, account, float).
 *
 * Off by default (`cash.procedure_doc=off`): the verb then answers `module_disabled` naming the setting.
 * A read: it never writes. §H-TENANT: the values and the Kassen are this workspace's.
 */
import type { WorkspaceContext } from '../../context.js';
import { ok, err } from '../../result.js';
import type { Result } from '../../result.js';
import { SETTINGS } from '../../settings/registry.js';
import type { SettingDef, SettingValue } from '../../settings/registry.js';
import { cashSetting } from '../settings.js';
import { listRegisters } from '../registers.js';

export const PROCEDURE_PREFIXES = ['cash.', 'pos.', 'vouchers.'] as const;
export const PROCEDURE_SOURCE =
  'GeBüV Art. 4 (https://fedlex.data.admin.ch/filestore/fedlex.data.admin.ch/eli/cc/2002/216/20130101/de/html/fedlex-data-admin-ch-eli-cc-2002-216-20130101-de-html-6.html)';

type Lang = 'de-CH' | 'en';

export interface ProcedureParagraph {
  readonly key: string;
  readonly label: string;
  readonly value: SettingValue;
  readonly defaultValue: SettingValue;
  readonly isDefault: boolean;
  readonly text: string;
  /** The legal source the setting's description names, or null when the setting is practice. */
  readonly source: string | null;
}

export interface ProcedureSection {
  readonly areaId: string;
  readonly areaLabel: string;
  readonly paragraphs: readonly ProcedureParagraph[];
}

const LEGAL_SOURCE = /\b(?:(?:MWSTV|MWSTG|GeBüV|GwG|OR|MWST-Info|MBI) (?:Art\. ?\d+[a-z]?(?: Abs\. ?\d+[a-z]*)?|\d+(?: Ziff\. \d+(?:\.\d+)*)?)|BVGer A-\d+\/\d+(?: E\. \d+(?:\.\d+)*)?)/g;

/** Every statutory reference a description names, in order, deduplicated. */
export function legalSources(description: string): string | null {
  const found = description.match(LEGAL_SOURCE);
  if (found === null) return null;
  return [...new Set(found)].join('; ');
}

const WORDS: Record<Lang, Record<string, string>> = {
  'de-CH': {
    title: 'Arbeitsanweisung Kasse',
    intro:
      'Diese Arbeitsanweisung beschreibt, wie die Kasse in diesem Buch geführt wird. TILL erzeugt sie aus den geltenden Einstellungen: Jeder Absatz nennt seine Einstellung und ihren Wert. Rechtsgrundlage: GeBüV Art. 4 (Arbeitsanweisungen dokumentieren Organisation, Zuständigkeiten, Abläufe und Programme und werden so lange aufbewahrt wie die Bücher).',
    setting: 'Einstellung',
    value: 'Wert',
    standard: 'Standard',
    changed: 'geändert, Standard',
    source: 'Quelle',
    registers: 'Kassen',
    kind_till: 'Kasse',
    kind_safe: 'Tresor',
    account: 'Konto',
    float: 'Wechselgeld',
    none: 'Keine Kasse erfasst.',
    yes: 'ja',
    no: 'nein',
  },
  en: {
    title: 'Cash register procedure',
    intro:
      'This procedure describes how the Kasse is kept in this book. TILL generates it from the settings in force: every paragraph names its setting and its value. Legal basis: GeBüV Art. 4 (work instructions document the organisation, responsibilities, procedures and programs, kept as long as the books).',
    setting: 'Setting',
    value: 'Value',
    standard: 'default',
    changed: 'changed, default',
    source: 'Source',
    registers: 'Kassen',
    kind_till: 'Kasse',
    kind_safe: 'Tresor',
    account: 'Account',
    float: 'Float',
    none: 'No Kasse recorded.',
    yes: 'yes',
    no: 'no',
  },
};

function money(minor: number): string {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  const units = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, "'");
  return `${sign}${units}.${String(abs % 100).padStart(2, '0')}`;
}

function shown(def: SettingDef, value: SettingValue, w: Record<string, string>): string {
  if (typeof value === 'boolean') return value ? (w['yes'] as string) : (w['no'] as string);
  if (typeof value === 'number' && def.key.endsWith('_minor')) return money(value);
  return String(value);
}

/** The rows the procedure covers: every `cash.*`, `pos.*`, `vouchers.*` row, in registry order. */
export function procedureRows(rows: readonly SettingDef[] = SETTINGS): SettingDef[] {
  return rows.filter((r) => PROCEDURE_PREFIXES.some((p) => r.key.startsWith(p)));
}

export interface CashProcedureInput {
  lang?: unknown;
  format?: unknown;
}

export function cashProcedure(ctx: WorkspaceContext, input: CashProcedureInput): Result {
  if (input.lang !== undefined && input.lang !== 'de-CH' && input.lang !== 'en') return err('invalid_input', { field: 'lang' });
  if (input.format !== undefined && input.format !== 'text' && input.format !== 'markdown') return err('invalid_input', { field: 'format' });
  if (cashSetting<string>(ctx, 'cash.procedure_doc') !== 'on') return err('module_disabled', { setting: 'cash.procedure_doc' });
  const lang: Lang = (input.lang as Lang | undefined) ?? 'de-CH';
  const md = input.format === 'markdown';
  const w = WORDS[lang];

  const sections: { areaId: string; areaLabel: string; paragraphs: ProcedureParagraph[] }[] = [];
  for (const def of procedureRows()) {
    let section = sections.find((s) => s.areaId === def.area.id);
    if (section === undefined) {
      section = { areaId: def.area.id, areaLabel: def.area.label[lang], paragraphs: [] };
      sections.push(section);
    }
    const value = cashSetting(ctx, def.key);
    section.paragraphs.push({
      key: def.key,
      label: def.label[lang],
      value,
      defaultValue: def.default,
      isDefault: value === def.default,
      text: def.description[lang],
      source: legalSources(def.description['de-CH']),
    });
  }

  const registers = listRegisters(ctx).map((r) => ({
    id: r.id,
    name: r.name,
    kind: r.kind,
    currency: r.currency,
    ledgerAccountNumber: r.ledgerAccountNumber,
    floatMinor: r.floatMinor,
    isDefault: r.isDefault,
  }));

  const out: string[] = [];
  out.push(md ? `# ${w['title']}` : (w['title'] as string), '', w['intro'] as string);
  for (const s of sections) {
    out.push('', md ? `## ${s.areaLabel}` : s.areaLabel.toUpperCase());
    for (const p of s.paragraphs) {
      const def = SETTINGS.find((d) => d.key === p.key) as SettingDef;
      const state = p.isDefault ? `(${w['standard']})` : `(${w['changed']} ${shown(def, p.defaultValue, w)})`;
      out.push(
        '',
        md ? `### ${p.label}` : p.label,
        `${w['setting']}: ${p.key}. ${w['value']}: ${shown(def, p.value, w)} ${state}.`,
        p.text,
        ...(p.source === null ? [] : [`${w['source']}: ${p.source}`]),
      );
    }
  }
  out.push('', md ? `## ${w['registers']}` : (w['registers'] as string).toUpperCase());
  if (registers.length === 0) out.push(w['none'] as string);
  for (const r of registers) {
    out.push(
      `${md ? '- ' : ''}${r.name} (${w[`kind_${r.kind}`]}, ${r.currency}): ${w['account']} ${r.ledgerAccountNumber}, ${w['float']} ${money(r.floatMinor)}`,
    );
  }

  return ok({
    title: w['title'],
    lang,
    format: md ? 'markdown' : 'text',
    asOf: ctx.clock.now(),
    legalSource: PROCEDURE_SOURCE,
    sections,
    registers,
    text: out.join('\n'),
  });
}
