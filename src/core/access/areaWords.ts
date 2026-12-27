/**
 * A24 US-A24.29, the owner's pick of 23.12.2026 (A): what a role holds, as ONE WORD PER AREA.
 *
 * This table is the only place that says which rights a word stands for. The engine owns it, `list_roles` answers it,
 * and the Studio, the agent and every later reader (the question of step C, the comparison of step B) read it from there.
 *
 * THE LADDER HAS FOUR WORDS (`kein`, `lesen`, `bearbeiten`, `freigeben`); `export` and `verwalten` are two ticks beside
 * it (ruling A1: who may export need not approve, who may manage need not either). A word contains the words below it.
 *
 * EVERY RIGHT HAS EXACTLY ONE PLACE. `PLACES` is a record over `Capability`, so a right without a place does not compile
 * and a right with two is not writable; `test/access/area-words.test.mjs` says the same over the shipped registry.
 *
 * A WORD IS ALWAYS TRUE (ruling A10: no right is split for it). Three rules follow:
 *  1. Where one right covers entering AND approving (`post`, `issue`, `pay`, `manage_master_data`, ...), it stands on
 *     `freigeben` and the area has no `bearbeiten`: the word names the most it can do.
 *  2. A role whose rights fit no word reads `teilweise`. It is never rounded up or down.
 *  3. An area whose content is read with a right placed elsewhere NAMES that right (`readWith`) and never copies it. A role
 *     that holds it reads the area, so `kein` is not true there and is not offered.
 *
 * It differs from `areaMap.ts` on purpose: that map places VERBS by their name, this one places RIGHTS. A role holds rights.
 *
 * A leaf: it imports only the registry.
 */

import type { Capability } from './capabilities.js';
import { CAPABILITY_IDS } from './capabilities.js';

export const AREA_WORDS = ['kein', 'lesen', 'bearbeiten', 'freigeben'] as const;
export type AreaWord = (typeof AREA_WORDS)[number];
/** What an area reads as: a word, or `teilweise` where no word is true. */
export type AreaReading = AreaWord | 'teilweise';

/** Where a right stands in its area: a step of the ladder, or one of the two ticks. */
export const AREA_STEPS = ['lesen', 'bearbeiten', 'freigeben', 'export', 'verwalten'] as const;
export type AreaStep = (typeof AREA_STEPS)[number];
export type AreaTick = 'export' | 'verwalten';

/**
 * The areas, in the order a role is read: money first, then the people and the work, then the house. An area is as wide as
 * the narrowest right that opens it (`stammdaten` is contacts, items, purchasing and stock because one right opens all).
 */
export const ROLE_AREAS = [
  'verkauf',
  'deals',
  'stammdaten',
  'abgleich',
  'zahlungen',
  'kasse',
  'buchhaltung',
  'storno',
  'kontrolle',
  'abschluss',
  'mwst',
  'berichte',
  'belege',
  'signaturen',
  'mail',
  'projekte',
  'verrechnung',
  'aufgaben',
  'zeit',
  'personal',
  'spesen',
  'loehne',
  'zugriff',
  'agent',
  'automatik',
  'einstellungen',
  'umzug',
  'diagnose',
  'system',
] as const;
export type RoleArea = (typeof ROLE_AREAS)[number];

/** The reading right an area borrows from another area. */
const READ_WITH: Partial<Readonly<Record<RoleArea, Capability>>> = {
  abgleich: 'read_master_data',
  zahlungen: 'read_sales',
  kontrolle: 'read_books',
  abschluss: 'read_books',
  belege: 'read_master_data',
  signaturen: 'read_master_data',
  projekte: 'read_master_data',
  spesen: 'hr.read',
  agent: 'read_books',
  einstellungen: 'read_master_data',
};

/** THE TABLE: every right, its area and its step. */
const PLACES: Readonly<Record<Capability, readonly [RoleArea, AreaStep]>> = {
  // `issue` drafts AND issues every sales document, so Verkauf has no `bearbeiten`.
  read_sales: ['verkauf', 'lesen'],
  issue: ['verkauf', 'freigeben'],
  send: ['verkauf', 'freigeben'],
  dun: ['verkauf', 'freigeben'],
  manage_document_templates: ['verkauf', 'verwalten'],
  manage_dispatch_texts: ['verkauf', 'verwalten'],
  'deals.read': ['deals', 'lesen'],
  'deals.write': ['deals', 'bearbeiten'],
  // `manage_master_data` writes contacts, items, stock and orders, and approves requisitions and stock counts.
  read_master_data: ['stammdaten', 'lesen'],
  manage_master_data: ['stammdaten', 'freigeben'],
  'contacts.merge': ['stammdaten', 'freigeben'],
  approve_price: ['stammdaten', 'verwalten'],
  override_item_block: ['stammdaten', 'verwalten'],
  // Landed cost is entered, booked and reversed with one right.
  'purchasing.match': ['abgleich', 'bearbeiten'],
  'purchasing.match_override': ['abgleich', 'freigeben'],
  'procurement.landed_cost': ['abgleich', 'freigeben'],
  // `pay` prepares, releases and transmits a payment.
  pay: ['zahlungen', 'freigeben'],
  'cash.read': ['kasse', 'lesen'],
  'cash.enter': ['kasse', 'bearbeiten'],
  'cash.count': ['kasse', 'bearbeiten'],
  'cash.close': ['kasse', 'freigeben'],
  // `post` enters AND approves: supplier bills, the journal, stock and asset postings.
  read_books: ['buchhaltung', 'lesen'],
  post: ['buchhaltung', 'freigeben'],
  export: ['buchhaltung', 'export'],
  manage_chart: ['buchhaltung', 'verwalten'],
  // It spans sales, purchase, stock, wages and the ledger, so it stands in none of them: a row of its own, held or not.
  cancel_bookings: ['storno', 'freigeben'],
  review: ['kontrolle', 'freigeben'],
  manage_checklists: ['abschluss', 'bearbeiten'],
  manage_periods: ['abschluss', 'bearbeiten'],
  unlock_period: ['abschluss', 'freigeben'],
  'inventory.setup': ['abschluss', 'verwalten'],
  'assets.setup': ['abschluss', 'verwalten'],
  // Entering VAT is posting, so MWST has no `bearbeiten`.
  read_vat: ['mwst', 'lesen'],
  vat_file: ['mwst', 'freigeben'],
  manage_vat_config: ['mwst', 'verwalten'],
  'reports.read': ['berichte', 'lesen'],
  'reports.write': ['berichte', 'bearbeiten'],
  'reports.run': ['berichte', 'export'],
  read_file_content: ['belege', 'lesen'],
  manage_files: ['belege', 'bearbeiten'],
  'sign.write': ['signaturen', 'bearbeiten'],
  'sign.send': ['signaturen', 'freigeben'],
  'portal.manage': ['signaturen', 'freigeben'],
  'mail.read': ['mail', 'lesen'],
  'voice.read': ['mail', 'lesen'],
  'mail.write': ['mail', 'bearbeiten'],
  'voice.write': ['mail', 'bearbeiten'],
  'draft.write': ['mail', 'bearbeiten'],
  'projects.manage': ['projekte', 'bearbeiten'],
  'projects.reopen': ['projekte', 'freigeben'],
  'billing.read': ['verrechnung', 'lesen'],
  'costing.read': ['verrechnung', 'lesen'],
  'billing.generate': ['verrechnung', 'bearbeiten'],
  'retainer.manage': ['verrechnung', 'bearbeiten'],
  'tasks.read': ['aufgaben', 'lesen'],
  'tasks.write': ['aufgaben', 'bearbeiten'],
  'time.read': ['zeit', 'lesen'],
  'time.write': ['zeit', 'bearbeiten'],
  'time.edit_others': ['zeit', 'bearbeiten'],
  'time.approve': ['zeit', 'freigeben'],
  'hr.read': ['personal', 'lesen'],
  'hr.manage': ['personal', 'bearbeiten'],
  'spesen.submit': ['spesen', 'bearbeiten'],
  'spesen.approve': ['spesen', 'freigeben'],
  // `hr.payroll` reads, writes and pays the single wage; the AHV number travels with it in every whole-book copy.
  'hr.payroll': ['loehne', 'freigeben'],
  'hr.sensitive': ['loehne', 'freigeben'],
  read_members: ['zugriff', 'lesen'],
  manage_members: ['zugriff', 'verwalten'],
  // One right approves the agent's proposals and moves its dial: the word names the approving.
  manage_agent_dial: ['agent', 'freigeben'],
  read_automations: ['automatik', 'lesen'],
  manage_automations: ['automatik', 'verwalten'],
  manage_custom_fields: ['einstellungen', 'bearbeiten'],
  manage_saved_views: ['einstellungen', 'bearbeiten'],
  manage_settings: ['einstellungen', 'verwalten'],
  manage_plugins: ['einstellungen', 'verwalten'],
  // `manage_import` also records the approval of a step, so it stands with the approving rights.
  manage_implementation: ['umzug', 'bearbeiten'],
  manage_import: ['umzug', 'freigeben'],
  commit_migration: ['umzug', 'freigeben'],
  promote_workspace: ['umzug', 'freigeben'],
  purge_archive: ['umzug', 'verwalten'],
  'diagnostics.read': ['diagnose', 'lesen'],
  'landscape.read': ['system', 'lesen'],
  'egress.read': ['system', 'lesen'],
  'landscape.retain_secrets': ['system', 'freigeben'],
  manage_data_export: ['system', 'export'],
  'sync.read': ['system', 'export'],
  'landscape.manage': ['system', 'verwalten'],
  manage_sync: ['system', 'verwalten'],
};

/** Where a right stands. */
export function placeOfRight(right: Capability): { area: RoleArea; step: AreaStep } {
  const [area, step] = PLACES[right];
  return { area, step };
}

export function isRoleArea(value: unknown): value is RoleArea {
  return typeof value === 'string' && (ROLE_AREAS as readonly string[]).includes(value);
}

export function isAreaWord(value: unknown): value is AreaWord {
  return typeof value === 'string' && (AREA_WORDS as readonly string[]).includes(value);
}

/** Where an action stands: with the furthest-reaching of the rights it asks for. One that asks none belongs to the house. */
export function placeOfAction(needs: readonly Capability[]): { area: RoleArea; step: AreaStep | null } {
  const places = needs.map(placeOfRight).sort((a, b) => ACTION_ORDER.indexOf(b.step) - ACTION_ORDER.indexOf(a.step));
  return places[0] ?? { area: 'system', step: null };
}
const ACTION_ORDER: readonly AreaStep[] = ['lesen', 'bearbeiten', 'verwalten', 'export', 'freigeben'];

/** One area of the table, as every reader gets it. */
export interface AreaEntry {
  readonly id: RoleArea;
  /** The reading right this area borrows; absent where it has its own or none. */
  readonly readWith?: Capability;
  /** The words the engine can keep apart here. */
  readonly words: readonly AreaWord[];
  /** The ticks that exist here. */
  readonly ticks: readonly AreaTick[];
  readonly rights: readonly { readonly id: Capability; readonly step: AreaStep }[];
}

const LADDER: readonly AreaStep[] = ['lesen', 'bearbeiten', 'freigeben'];

function buildEntry(id: RoleArea): AreaEntry {
  const rights = CAPABILITY_IDS.filter((c) => PLACES[c][0] === id)
    .map((c) => ({ id: c, step: PLACES[c][1] }))
    .sort((a, b) => AREA_STEPS.indexOf(a.step) - AREA_STEPS.indexOf(b.step));
  const has = (step: AreaStep): boolean => rights.some((r) => r.step === step);
  const readWith = READ_WITH[id];
  return {
    id,
    ...(readWith === undefined ? {} : { readWith }),
    words: AREA_WORDS.filter((w) => w === 'kein' || has(w) || (w === 'lesen' && readWith !== undefined)),
    ticks: (['export', 'verwalten'] as const).filter((t) => has(t)),
    rights,
  };
}

/** The table by area, built once. */
export const AREA_TABLE: readonly AreaEntry[] = Object.freeze(ROLE_AREAS.map(buildEntry));
const BY_ID: ReadonlyMap<RoleArea, AreaEntry> = new Map(AREA_TABLE.map((e) => [e.id, e]));

export function areaEntry(id: RoleArea): AreaEntry {
  return BY_ID.get(id) as AreaEntry;
}

type Held = ReadonlySet<Capability>;

function rightsAt(entry: AreaEntry, steps: readonly AreaStep[]): Capability[] {
  return entry.rights.filter((r) => steps.includes(r.step)).map((r) => r.id);
}

/** The area's OWN rights a word contains (the borrowed reading right is not one of them). */
function ownRightsOf(entry: AreaEntry, word: AreaWord): Capability[] {
  return word === 'kein' ? [] : rightsAt(entry, LADDER.slice(0, LADDER.indexOf(word) + 1));
}

/** Everything a role needs for `word` to be true here. */
export function rightsOfWord(id: RoleArea, word: AreaWord): Capability[] {
  const entry = areaEntry(id);
  const own = ownRightsOf(entry, word);
  return word !== 'kein' && entry.readWith !== undefined ? [entry.readWith, ...own] : own;
}

/** A tick: held whole, in part, or not. */
export type TickState = 'all' | 'some' | 'none';

export interface AreaState {
  readonly area: RoleArea;
  readonly word: AreaReading;
  readonly export?: TickState;
  readonly verwalten?: TickState;
  /** The words that would be true if chosen now, the present one included. */
  readonly choices: readonly AreaWord[];
}

function tickState(entry: AreaEntry, tick: AreaTick, held: Held): TickState {
  const rights = rightsAt(entry, [tick]);
  const n = rights.filter((r) => held.has(r)).length;
  return n === 0 ? 'none' : n === rights.length ? 'all' : 'some';
}

/** The word that is true for these rights in this area, or `teilweise`. */
export function wordOf(id: RoleArea, held: Held): AreaReading {
  const entry = areaEntry(id);
  const ladder = rightsAt(entry, LADDER);
  const mine = ladder.filter((r) => held.has(r)).length;
  const reads = entry.readWith === undefined || held.has(entry.readWith);
  for (const word of entry.words) {
    const own = ownRightsOf(entry, word);
    if (own.length !== mine || !own.every((r) => held.has(r))) continue;
    if (word === 'kein') {
      if (entry.readWith === undefined || !held.has(entry.readWith)) return 'kein';
    } else if (reads) return word;
  }
  return 'teilweise';
}

/** The rights after choosing `word`: exactly the difference, the ticks of the area untouched (`kein` takes them too). */
export function withWord(id: RoleArea, word: AreaWord, held: Held): Set<Capability> {
  const entry = areaEntry(id);
  const next = new Set(held);
  for (const r of rightsAt(entry, word === 'kein' ? AREA_STEPS : LADDER)) next.delete(r);
  for (const r of rightsOfWord(id, word)) next.add(r);
  return next;
}

/** The rights after setting a tick. On an area without a word the tick grants the reading, or it would govern the unseen. */
export function withTick(id: RoleArea, tick: AreaTick, on: boolean, held: Held): Set<Capability> {
  const entry = areaEntry(id);
  const next = new Set(held);
  for (const r of rightsAt(entry, [tick])) {
    if (on) next.add(r);
    else next.delete(r);
  }
  if (on && wordOf(id, held) === 'kein' && entry.words.includes('lesen')) for (const r of rightsOfWord(id, 'lesen')) next.add(r);
  return next;
}

export function areaState(id: RoleArea, held: Held): AreaState {
  const entry = areaEntry(id);
  return {
    area: id,
    word: wordOf(id, held),
    ...(entry.ticks.includes('export') ? { export: tickState(entry, 'export', held) } : {}),
    ...(entry.ticks.includes('verwalten') ? { verwalten: tickState(entry, 'verwalten', held) } : {}),
    // A word is offered only where it is true afterwards.
    choices: entry.words.filter((w) => wordOf(id, withWord(id, w, held)) === w),
  };
}

export function readAreas(rights: Iterable<Capability>): AreaState[] {
  const held = new Set(rights);
  return ROLE_AREAS.map((id) => areaState(id, held));
}

// --- Templates (US-A24.28), in the words of the table --------------------------------------------------------------

interface TemplateArea {
  readonly word: AreaWord;
  readonly ticks?: readonly AreaTick[];
}

export const ROLE_TEMPLATE_IDS = ['revision', 'lohnstelle', 'kasse', 'leer'] as const;
export type RoleTemplateId = (typeof ROLE_TEMPLATE_IDS)[number];

const read: TemplateArea = { word: 'lesen' };

/** `revision`: OR 730b, reads the books and their Belege and exports them, approves nothing. `lohnstelle`: the outside wage office. */
const TEMPLATE_AREAS: Readonly<Record<RoleTemplateId, Partial<Readonly<Record<RoleArea, TemplateArea>>>>> = {
  revision: {
    verkauf: read,
    stammdaten: read,
    belege: read,
    kasse: read,
    buchhaltung: { word: 'lesen', ticks: ['export'] },
    mwst: read,
    zugriff: read,
    automatik: read,
  },
  lohnstelle: { personal: { word: 'bearbeiten' }, loehne: { word: 'freigeben' } },
  // Whoever keeps the Kasse voids a sale and takes a count back.
  kasse: { kasse: { word: 'bearbeiten' }, storno: { word: 'freigeben' } },
  leer: {},
};

export function isRoleTemplate(value: unknown): value is RoleTemplateId {
  return typeof value === 'string' && (ROLE_TEMPLATE_IDS as readonly string[]).includes(value);
}

export function templateRights(id: RoleTemplateId): Capability[] {
  let held = new Set<Capability>();
  for (const area of ROLE_AREAS) {
    const t = TEMPLATE_AREAS[id][area];
    if (t === undefined) continue;
    held = withWord(area, t.word, held);
    for (const tick of t.ticks ?? []) held = withTick(area, tick, true, held);
  }
  return CAPABILITY_IDS.filter((c) => held.has(c));
}
