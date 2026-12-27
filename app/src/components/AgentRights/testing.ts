/** Rights for the suites, invented: one of each kind, as `verify_backup` and `list_restored_agent_powers` tell them. */
import type { Right } from './model';

export const POWER = {
  rule: { kind: 'autobook', ref: 'std_1', name: 'Strom, Stadtwerk Seeblick', ceiling: { amountMinor: 125000, currency: 'CHF' } },
  rent: { kind: 'schedule', ref: 'sch_1', name: 'Miete Rösterei', rhythm: { every: 'month', anchorDay: 5, start: '2026-08-01', end: null } },
  serie: { kind: 'series', ref: 'rec_1', name: 'Wartung Kaffeemaschinen' },
  dun: { kind: 'dial', ref: 'dun', name: 'dun', staysOff: true },
  vat: { kind: 'dial', ref: 'vat-file', name: 'vat-file', staysOff: true },
  decide: { kind: 'setting', ref: 'agent.decide_proposals', name: { en: 'Agent decides proposals', 'de-CH': 'Agent entscheidet Vorschläge' }, was: 'decide', wider: ['reject', 'decide'] },
  till: { kind: 'setting', ref: 'cash.agent_drafts_takings', name: { en: 'Agent drafts takings', 'de-CH': 'Tagesumsatz aus dem Z-Bon vorschlagen' }, was: 'on', wider: ['on'] },
  letter: { kind: 'automation', ref: 'aut_1', name: 'Willkommensbrief an neue Kunden' },
  contact: { kind: 'grounding', ref: 'con_1', name: 'Bohnenhandel Seeblick GmbH' },
} as const satisfies Record<string, Right>;

export const ALL: readonly Right[] = Object.values(POWER);

/** As many booking rules as asked. */
export const rules = (n: number): Right[] => Array.from({ length: n }, (_, i) => ({ kind: 'autobook', ref: `std_x${i}`, name: `Regel ${i + 1}`, ceiling: { amountMinor: 10000 + i, currency: 'CHF' } }));

/** The two settings as `settings_list` words them. */
export const CATALOG = {
  areas: [],
  settings: [
    { key: 'agent.decide_proposals', schema: { type: 'enum', values: ['off', 'reject', 'decide'] }, presentation: { valueLabels: { reject: { en: 'Reject only', 'de-CH': 'Nur verwerfen' }, decide: { en: 'Reject and approve', 'de-CH': 'Verwerfen und genehmigen' } } } },
    { key: 'cash.agent_drafts_takings', schema: { type: 'enum', values: ['off', 'on'] }, presentation: {} },
  ],
};
