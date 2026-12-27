/**
 * D260 point 3 (owner, 03.12.2026): THE TOPICS OF THE EINSTELLUNGEN. A Studio presentation layer only: the eleven
 * workspace areas (`src/core/settings/areas.ts`), their keys and the agent's permission per area
 * (`agent.settings_sections`) stay exactly as they are; a topic only says where a row is shown.
 *
 * ONE TABLE (`TOPIC_TABLE`) places every person preference area and every workspace area in exactly one topic, in the
 * order the topic shows them; `topics.test.ts` holds that every preference and every workspace setting lands in
 * exactly one topic. The person preference areas that are a page's own view (the same rows as that page's gear)
 * sit under "Seiten", one entry per page ("Seiten › Bank").
 *
 * The routes: `/settings/<topic>` and `/settings/seiten/<pref area>`. The older routes still resolve: a workspace
 * area (`/settings/mwst`) opens its topic, `/my-settings?area=<pref area>` the topic of that preference area.
 *
 * And the search synonyms of the settings field (D260 point 4): a small table of words a person types for a word the
 * settings use, both ways, folded like every query.
 */
import type { NavIconName } from '../../app/nav';
import { foldText } from '../../lib/settings-index';
import type { SynonymTable } from '../../../../src/core/search/matcher.js';
import { SETTINGS_AREAS } from '../../../../src/core/settings/areas.js';

type Localised = { en: string; 'de-CH': string };

export type TopicId = 'allgemein' | 'menue' | 'seiten' | 'firma' | 'buchhaltung' | 'bank' | 'verkauf' | 'belege' | 'agent' | 'zugriff';

export interface Topic {
  id: TopicId;
  label: Localised;
  icon: NavIconName;
}

/** The ten topics, in the order of the settings list (the picker's). */
export const TOPICS: readonly Topic[] = [
  { id: 'allgemein', label: { en: 'General', 'de-CH': 'Allgemein' }, icon: 'customization' },
  { id: 'menue', label: { en: 'Menu and areas', 'de-CH': 'Menü und Bereiche' }, icon: 'menu' },
  { id: 'seiten', label: { en: 'Pages', 'de-CH': 'Seiten' }, icon: 'files' },
  { id: 'firma', label: { en: 'Company', 'de-CH': 'Firma' }, icon: 'setup' },
  { id: 'buchhaltung', label: { en: 'Accounting and VAT', 'de-CH': 'Buchhaltung und MWST' }, icon: 'journal' },
  { id: 'bank', label: { en: 'Bank and payments', 'de-CH': 'Bank und Zahlungen' }, icon: 'bank' },
  { id: 'verkauf', label: { en: 'Sales and purchasing', 'de-CH': 'Verkauf und Einkauf' }, icon: 'sales' },
  { id: 'belege', label: { en: 'Receipts and forms', 'de-CH': 'Belege und Formulare' }, icon: 'captureInbox' },
  { id: 'agent', label: { en: 'Agent and automation', 'de-CH': 'Agent und Automatik' }, icon: 'agent' },
  { id: 'zugriff', label: { en: 'Access and data', 'de-CH': 'Zugriff und Daten' }, icon: 'members' },
];

export const TOPIC_IDS: readonly TopicId[] = TOPICS.map((t) => t.id);

/** One member of a topic: a person preference area (`pref`) or a workspace settings area (`area`). */
export interface TopicMember {
  topic: TopicId;
  kind: 'pref' | 'area';
  id: string;
}

const pref = (topic: TopicId, id: string): TopicMember => ({ topic, kind: 'pref', id });
const area = (topic: TopicId, id: string): TopicMember => ({ topic, kind: 'area', id });

/**
 * THE ONE TABLE. Every person preference area (`prefDefs/`) and every workspace area (`SETTINGS_AREAS`), each once,
 * in the order its topic shows it. A new preference area or workspace area joins here (the test says so).
 */
export const TOPIC_TABLE: readonly TopicMember[] = [
  pref('allgemein', 'appearance'),
  pref('allgemein', 'money'),
  pref('allgemein', 'search'),
  area('allgemein', 'darstellung'),
  pref('allgemein', 'settings'),
  pref('allgemein', 'feedback'),
  pref('allgemein', 'releases'),
  pref('menue', 'nav'),
  area('menue', 'bereiche'),
  // Seiten: every page's own view, one entry per page (the same rows as that page's gear).
  pref('seiten', 'overview'),
  pref('seiten', 'insights'),
  pref('seiten', 'attention'),
  pref('seiten', 'bank'),
  pref('seiten', 'journal'),
  pref('seiten', 'turnover'),
  pref('seiten', 'payments'),
  pref('seiten', 'open_items'),
  pref('seiten', 'lines'),
  pref('seiten', 'tables'),
  pref('seiten', 'area'),
  pref('seiten', 'setup'),
  pref('seiten', 'items'),
  pref('seiten', 'prices'),
  pref('seiten', 'documents'),
  pref('seiten', 'sales_orders'),
  pref('seiten', 'deals'),
  pref('seiten', 'forecast'),
  pref('seiten', 'recurring'),
  pref('seiten', 'retainers'),
  pref('seiten', 'cash'),
  pref('seiten', 'purchasing'),
  pref('seiten', 'requisitions'),
  pref('seiten', 'goods_receipts'),
  pref('seiten', 'inventory'),
  pref('seiten', 'containers'),
  pref('seiten', 'payables'),
  pref('seiten', 'assets'),
  pref('seiten', 'payroll'),
  pref('seiten', 'spesen'),
  pref('seiten', 'projects'),
  pref('seiten', 'time'),
  pref('seiten', 'billing'),
  pref('seiten', 'closing'),
  pref('seiten', 'vat'),
  pref('seiten', 'review'),
  pref('seiten', 'accounts'),
  pref('seiten', 'konzern'),
  pref('seiten', 'reports'),
  pref('seiten', 'admin'),
  pref('seiten', 'customization'),
  pref('seiten', 'backups'),
  area('firma', 'firma'),
  area('buchhaltung', 'buchhaltung'),
  area('buchhaltung', 'mwst'),
  area('bank', 'bank'),
  area('verkauf', 'verkauf'),
  area('belege', 'belege'),
  pref('belege', 'forms'),
  // Round 2412-3: the agent button of every page, and where a page's explanations live (a person's own).
  pref('agent', 'agent'),
  pref('agent', 'help'),
  area('agent', 'agent'),
  area('zugriff', 'zugriff'),
  // G23 US-G23.20: the person's own flag for the notice pointing to the Team profile.
  pref('zugriff', 'access'),
  area('zugriff', 'daten'),
];

/** Where an area or preference area not (yet) in the table shows: never lost, the test flags it. */
const FALLBACK: TopicId = 'allgemein';

export function topicOf(kind: 'pref' | 'area', id: string): TopicId {
  return TOPIC_TABLE.find((m) => m.kind === kind && m.id === id)?.topic ?? FALLBACK;
}

/** True for a preference area that is a page's own view ("Seiten › Bank"). */
export function isPagePrefArea(id: string): boolean {
  return TOPIC_TABLE.some((m) => m.kind === 'pref' && m.id === id && m.topic === 'seiten');
}

export function topicById(id: string): Topic | undefined {
  return TOPICS.find((t) => t.id === id);
}

export function isTopicId(id: string): id is TopicId {
  return TOPIC_IDS.includes(id as TopicId);
}

/** The members of a topic in table order. */
export function membersOf(topic: TopicId): TopicMember[] {
  return TOPIC_TABLE.filter((m) => m.topic === topic);
}

// --- the selection and its route --------------------------------------------------------------------

/** What the settings page shows: a topic, or one page under Seiten (`page`: the preference area id). */
export interface TopicSelection {
  topic: TopicId;
  page: string | null;
}

export function selectionPath(sel: TopicSelection): string {
  return sel.page !== null ? `/settings/seiten/${encodeURIComponent(sel.page)}` : `/settings/${sel.topic}`;
}

/**
 * The route as a selection. `null`: the plain `/settings` (the first topic on a desktop, the list of topics on a
 * phone). `'not_found'`: a segment that is neither a topic nor a workspace area.
 */
export function selectionOf(pathname: string, search: string, workspaceAreas: readonly string[]): TopicSelection | null | 'not_found' {
  const path = pathname.replace(/\/+$/, '');
  if (path === '/my-settings') {
    const a = new URLSearchParams(search).get('area');
    if (a === null) return { topic: FALLBACK, page: null };
    return isPagePrefArea(a) ? { topic: 'seiten', page: a } : { topic: topicOf('pref', a), page: null };
  }
  if (path === '/settings') return null;
  const page = /^\/settings\/seiten\/([a-z_]+)$/.exec(path);
  if (page !== null) return isPagePrefArea(page[1] as string) ? { topic: 'seiten', page: page[1] as string } : 'not_found';
  const seg = /^\/settings\/([a-z_]+)$/.exec(path)?.[1];
  if (seg === undefined) return 'not_found';
  if (isTopicId(seg)) return { topic: seg, page: null };
  if (workspaceAreas.includes(seg)) return { topic: topicOf('area', seg), page: null };
  return 'not_found';
}

/**
 * Fix round (coordinator, 04.12.2026): on the topic "Menü und Bereiche" the side column shows the REAL menu, so every
 * change in the areas panel is seen in it at once. True for that topic's routes (`/settings/menue`, `/settings/bereiche`,
 * `/my-settings?area=nav`).
 */
export function isMenuTopic(pathname: string, search: string): boolean {
  const sel = selectionOf(pathname, search, SETTINGS_AREAS);
  return sel !== null && sel !== 'not_found' && sel.topic === 'menue';
}

// --- the search synonyms ------------------------------------------------------------------------------

/**
 * D260 point 4: words a person types for a word the settings use. Each line is one set of words that mean the same
 * here; each word finds the others. Small on purpose: an entry's own keywords (`presentation.ts`) carry the rest.
 */
export const SETTINGS_SYNONYMS: readonly (readonly string[])[] = [
  ['MWST', 'MwSt', 'Mehrwertsteuer', 'VAT'],
  ['Logo', 'Vorlagen'],
  ['Rechnungsvorlage', 'Vorlagen'],
  ['Zahlungsfrist', 'Zahlungsbedingungen', 'Zahlungsziel'],
  ['Bankkonto', 'Bankkonten', 'IBAN'],
];

/** The synonym table the matcher takes (`searchSettings(..., { synonyms })`), keys and words folded. */
export function settingsSynonymTable(lines: readonly (readonly string[])[] = SETTINGS_SYNONYMS): SynonymTable {
  const table = new Map<string, string[][]>();
  for (const line of lines) {
    const words = [...new Set(line.map((w) => foldText(w)))];
    for (const w of words) {
      const alts = table.get(w) ?? [];
      for (const other of words) if (other !== w && !alts.some((a) => a[0] === other)) alts.push([other]);
      table.set(w, alts);
    }
  }
  return table;
}

export const SYNONYMS: SynonymTable = settingsSynonymTable();
