/**
 * O01 §2d, the pick of 25.12.2026 («the system should know if the system is affected, and if not, don't say anything»):
 * DOES A WARNING TOUCH THIS COMPANY?
 *
 * A warning names one condition from the short list below (`versionWarning.ts`, the mark at the end of its text). The
 * name comes from outside; what runs is only what stands in this file. Every condition READS the open book on this
 * computer and nothing else: it writes nothing, asks nothing outside and sends nothing.
 *
 * THREE ANSWERS. `yes`: the condition holds, with the records it found. `no`: it does not hold. `unknown`: the warning
 * names no condition, or one this TILL does not carry, or the read failed. `unknown` is never `no`: a person then reads
 * «vielleicht betroffen» and looks, with their agent or by hand.
 *
 * WHO READS WHAT. Whether the company is touched is said to everybody who works in it: they work with the same figures
 * (W5). How many records, and which, only to a caller who holds the right that reads those records anyway
 * (`read_automations`, `read_vat`, `read_members`); to the others `count`, `records` and the words about them are null
 * and `withheld` names the right. So this answer shows nobody a VAT return they could not open themselves.
 *
 * RECORDS A PERSON KNOWS (the owner's pick of 26.12.2026, his words R2, R3, R6, R8). A condition answers with records
 * a person can open: a name, a value, pairs of label and value, the place it is repaired, and what it reads after the
 * repair. Never a person and never a rule. The three first conditions (`rules_by_others`, `several_people`,
 * `vat_method_changed_in_year`) name no such record: they still say whether the company is touched, and show no row.
 * Every real warning brings its own condition; `vat_returns` is the first that names records.
 *
 * WHAT A CONDITION CAN SAY (the comparison with the picked page, 26.12.2026). Per record: the text at the right of its
 * row, any number of label and value pairs, the place it is repaired with the words of the button, and what all of that
 * reads after the repair. For all records together: the few words of the line (`hit`), a sum with its unit and its word
 * (`sum`: «CHF 332.50», «zu wenig»), the sentence of the agent sheet (`told`), what the repair does (`todo`), and the
 * words after it (`after`). A condition says only what it knows: `vat_returns` knows which returns exist and their
 * state, not the figures of one error, so it names no sum and no «Richtig». A condition may also answer «cannot tell»
 * WITH records (`cannotTell`): the things a person has to look at («3 eigene Vorlagen zu prüfen»).
 *
 * FIXTURES. `warningFixtures.ts` holds two fully shaped conditions with invented figures, for tests and for comparing
 * the screens with the picked page. They are not in the list below: `injectWarningChecks` adds them, and only a test or
 * a TILL started for a comparison calls it. No warning text can.
 *
 * §H-TENANT: every query names the workspace of the context.
 */

import type { Capability } from '../access/capabilities.js';
import { bindingActive, isProvisioned, memberFor, membershipLapsed } from '../access/capability.js';
import type { WorkspaceContext } from '../context.js';
import { bookToday, yearBoundsUtc } from '../time/day.js';
import { listVatPeriods } from '../vat/abrechnung.js';
import { vatReturnFor } from '../vat/returnReaders.js';
import { methodsGoverning } from '../vat/saldoGenerations.js';

export type Affected = 'yes' | 'no' | 'unknown';
/** The languages the words of a record come in. Anything else reads German, the product's first language. */
export type WarningLocale = 'de-CH' | 'en';

export function warningLocaleOf(value: unknown): WarningLocale {
  return value === 'en' ? 'en' : 'de-CH';
}

/** Where a record is repaired: a route of the Studio and the words of the button that leads there. */
export interface WarningTarget {
  readonly route: string;
  readonly label: string;
}

/** One record a condition found, in words a person knows. No actor and no rule is ever in it. */
export interface WarningRecord {
  readonly id: string;
  readonly name: string;
  /** What stands at the right of the row before the repair. */
  readonly value: string;
  readonly details: readonly { readonly label: string; readonly value: string }[];
  readonly target: WarningTarget;
  /**
   * What the row reads once the repair is installed, and whether a person still has something to do there. `details`
   * are the pairs as they read then, where they differ from the ones before.
   */
  readonly after: { readonly value: string; readonly needsYou: boolean; readonly target: WarningTarget; readonly details?: readonly { readonly label: string; readonly value: string }[] };
}

/** A sum over the records: the figure with its unit («CHF 332.50») and the word that says what it is («zu wenig»). */
export interface WarningSum {
  readonly value: string;
  readonly word: string;
}

/** What a condition says about its records after the repair: what is done, what still needs a person, the line's few words. */
export interface WarningAfterWords {
  readonly done: string | null;
  readonly open: string | null;
  readonly lead: string;
}

export interface WarningFinding {
  readonly affected: Affected;
  /** The condition that was looked at, or null when the warning names none this TILL carries. */
  readonly check: string | null;
  /** How many things the condition found; null for a caller who may not read them, and when it cannot tell. */
  readonly count: number | null;
  /** The records a person can open; empty where the condition names none; null for a caller who may not read them. */
  readonly records: readonly WarningRecord[] | null;
  /** «2 MWST-Abrechnungen betroffen»: what it touches here, or null where the condition has no words for it. */
  readonly hit: string | null;
  /** The sum that goes with `hit`, with its unit and word («CHF 332.50 zu wenig»), where the condition can compute one. */
  readonly sum: string | null;
  /** The sentence of the agent sheet about this company («Bei dir sind 2 Abrechnungen betroffen, ...»), or null. */
  readonly told: string | null;
  /** What the repair does to the records, or what to leave until it is out. Null: the screen's general sentence holds. */
  readonly todo: string | null;
  readonly after: WarningAfterWords | null;
  /** The right that shows the records, when this caller lacks it. */
  readonly withheld: Capability | null;
}

/** What a condition is told when it looks. */
export interface Looking {
  readonly locale: WarningLocale;
  /** The version that repairs the error, or null while none is out. */
  readonly repair: string | null;
}

export interface Found {
  readonly needs: Capability;
  /** How many things hold the condition. Above zero: the company is touched. */
  readonly hits: number;
  readonly records: WarningRecord[];
  /** The book cannot say whether the error struck: the answer is `unknown`, and the records are what a person looks at. */
  readonly cannotTell?: boolean;
  readonly hit?: string | null;
  readonly sum?: WarningSum | null;
  readonly told?: string | null;
  readonly todo?: string | null;
  readonly after?: WarningAfterWords | null;
}

/** At most this many records travel in one answer; `count` still says how many there are. */
export const WARNING_ROWS_MAX = 50;

/**
 * Rules that run and were not written by somebody who holds the owner role today. A book nobody was ever invited to
 * has one seat and no «somebody else».
 */
function rulesByOthers(ctx: WorkspaceContext): Found {
  const none: Found = { needs: 'read_automations', hits: 0, records: [] };
  if (!isProvisioned(ctx.store, ctx.workspaceId)) return none;
  const rules = ctx.store.db
    .prepare('SELECT id, name, created_by, written_by FROM automation_rule WHERE workspace_id = ? AND enabled = 1 AND archived = 0 ORDER BY created_at, id')
    .all(ctx.workspaceId) as { id: string; name: string; created_by: string; written_by: string | null }[];
  const isOwner = new Map<string, boolean>();
  const owner = (actor: string): boolean => {
    let answer = isOwner.get(actor);
    if (answer === undefined) {
      const member = memberFor(ctx.store, ctx.workspaceId, actor);
      answer = bindingActive(member) && member.role === 'owner';
      isOwner.set(actor, answer);
    }
    return answer;
  };
  // A rule runs as who created it and does what its last writer wrote: both must be the owner's for it to be the owner's.
  const hits = rules.filter((rule) => [rule.created_by, rule.written_by ?? rule.created_by].some((actor) => !owner(actor))).length;
  return { ...none, hits };
}

/**
 * The VAT method changed inside a calendar year, or a method on record was corrected in one. Two years are looked at: the
 * book's current one and the one before, whose statements and returns are still being closed. Looking at the current year
 * alone made a change of December read «not affected» on 1 January (critic, 26.12.2026).
 */
function vatMethodChangedInYear(ctx: WorkspaceContext): Found {
  let hits = 0;
  const current = Number(bookToday(ctx).slice(0, 4));
  for (const year of [String(current - 1), String(current)]) {
    const eras = methodsGoverning(ctx, `${year}-01-01`, `${year}-12-31`);
    if (eras.length > 1) hits += eras.length;
    const recorded = yearBoundsUtc(ctx, year);
    const corrections = ctx.store.db
      .prepare('SELECT COUNT(*) AS n FROM vat_method_correction WHERE workspace_id = ? AND recorded_at >= ? AND recorded_at < ?')
      .get(ctx.workspaceId, recorded.from, recorded.to) as { n: number };
    hits += corrections.n;
  }
  return { needs: 'read_vat', hits, records: [] };
}

/** More than one person works in the book: somebody was invited and has accepted. */
function severalPeople(ctx: WorkspaceContext): Found {
  const members = ctx.store.db
    .prepare(
      `SELECT m.id, u.display_name, u.email, m.suspended_at, m.expires_on
         FROM workspace_member m JOIN user u ON u.id = m.user_id
        WHERE m.workspace_id = ? AND m.accepted_at IS NOT NULL AND u.kind = 'human' ORDER BY m.invited_at, m.id`,
    )
    .all(ctx.workspaceId) as { id: string; display_name: string | null; email: string | null; suspended_at: string | null; expires_on: string | null }[];
  // The seats of this computer (`studio` and its like) have no address and are one person; every invited person has one.
  const invited = members.filter((m) => m.email !== null && m.suspended_at === null && !membershipLapsed(m.expires_on));
  const local = members.some((m) => m.email === null);
  return { needs: 'read_members', hits: invited.length + (local ? 1 : 0) > 1 ? invited.length : 0, records: [] };
}

/** `CHF 4’577.85`: an amount in minor units, in the Swiss form. */
export function money(minor: number, currency: string): string {
  const abs = Math.abs(minor);
  const whole = String(Math.trunc(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, '\u2019');
  return `${minor < 0 ? '\u2212' : ''}${currency} ${whole}.${String(abs % 100).padStart(2, '0')}`;
}

function day(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  return m === null ? iso : `${m[3]}.${m[2]}.${m[1]}`;
}

const MONTHS_DE = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
const MONTHS_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** «MWST-Abrechnung 2. Quartal 2026» for `2026-Q2`; a label this does not know stays as it is. */
export function vatReturnName(label: string, locale: WarningLocale): string {
  const m = /^(\d{4})-(?:Q([1-4])|H([12])|M(\d{2})|(Y))$/.exec(label);
  const de = locale !== 'en';
  const head = de ? 'MWST-Abrechnung' : 'VAT return';
  if (m === null) return `${head} ${label}`;
  const [, year, q, h, mo] = m;
  if (q !== undefined) return de ? `${head} ${q}. Quartal ${year}` : `${head} Q${q} ${year}`;
  if (h !== undefined) return de ? `${head} ${h}. Halbjahr ${year}` : `${head} H${h} ${year}`;
  if (mo !== undefined) return `${head} ${(de ? MONTHS_DE : MONTHS_EN)[Number(mo) - 1] ?? mo} ${year}`;
  return `${head} ${year}`;
}

/**
 * The VAT returns of the book's current year and the one before: every period that has begun and is filed or holds a
 * booking. An open return is computed from the book, so it reads right once the repair runs; a filed one stands as it was
 * sent, and only a correction return changes it (nothing is booked, filed or corrected unasked).
 */
function vatReturns(ctx: WorkspaceContext, looking: Looking): Found {
  const de = looking.locale !== 'en';
  const today = bookToday(ctx);
  const current = Number(today.slice(0, 4));
  const currency = (ctx.store.db.prepare('SELECT base_currency FROM workspace WHERE id = ?').get(ctx.workspaceId) as { base_currency: string } | undefined)?.base_currency ?? 'CHF';
  const records: WarningRecord[] = [];
  let [open, filed] = [0, 0];
  for (const year of [String(current - 1), String(current)]) {
    const listed = listVatPeriods(ctx, { year });
    // A company without a VAT method files no return: nothing of it is touched.
    if (!listed.ok) continue;
    for (const p of listed.periods as { label: string; periodStart: string; periodEnd: string; months: string[]; filed: boolean }[]) {
      if (p.periodStart > today) continue;
      const ret = vatReturnFor(ctx, 'release_warnings', { periodStart: p.periodStart, periodEnd: p.periodEnd });
      if (!ret.ok || (!p.filed && ret.empty === true)) continue;
      const [payable, credit] = [Number(ret.payableMinor ?? 0), Number(ret.creditMinor ?? 0)];
      const filedAt = !p.filed
        ? null
        : ((ctx.store.db
            .prepare(`SELECT MAX(locked_at) AS at FROM period_lock WHERE workspace_id = ? AND kind = 'hard' AND reason = 'vat_filed' AND period IN (${p.months.map(() => '?').join(', ')})`)
            .get(ctx.workspaceId, ...p.months) as { at: string | null } | undefined)?.at ?? null);
      if (p.filed) filed += 1;
      else open += 1;
      const route = `/mwst?period=${encodeURIComponent(p.label)}`;
      const toReturn: WarningTarget = { route, label: de ? 'Abrechnung öffnen' : 'Open the return' };
      records.push({
        id: `vat:${p.label}`,
        name: vatReturnName(p.label, looking.locale),
        value: p.filed ? (de ? 'Eingereicht' : 'Filed') : de ? 'Noch nicht eingereicht' : 'Not filed yet',
        details: [
          { label: de ? 'Jetzt in der Abrechnung' : 'In the return now', value: credit > 0 ? `${de ? 'Guthaben' : 'Credit'} ${money(credit, currency)}` : money(payable, currency) },
          { label: de ? 'Stand' : 'State', value: !p.filed ? (de ? 'Noch nicht eingereicht' : 'Not filed yet') : filedAt === null ? (de ? 'Eingereicht' : 'Filed') : `${de ? 'Eingereicht am' : 'Filed on'} ${day(filedAt)}` },
        ],
        target: toReturn,
        after: p.filed
          ? { value: de ? 'Eingereicht, Korrektur nötig' : 'Filed, correction needed', needsYou: true, target: { route, label: de ? 'Korrekturabrechnung öffnen' : 'Open the correction return' } }
          : { value: de ? 'Neu gerechnet' : 'Computed again', needsYou: false, target: toReturn },
      });
    }
  }
  const n = records.length;
  const todo = vatReturnsTodo(open, filed, looking.repair, looking.locale);
  return {
    needs: 'read_vat',
    hits: n,
    records,
    hit: de ? `${n} ${n === 1 ? 'MWST-Abrechnung' : 'MWST-Abrechnungen'} betroffen` : `${n} VAT ${n === 1 ? 'return' : 'returns'} affected`,
    // This condition knows which returns exist, not the figures of one error: no sum, so the sentence has none.
    told: vatReturnsTold(n, null, looking.locale),
    todo,
    after: vatReturnsAfter(open, filed, null, looking.locale),
  };
}

/** «Bei dir sind 2 Abrechnungen betroffen, zusammen CHF 332.50 zu wenig MWST.»; without a sum, the sentence without it. */
export function vatReturnsTold(n: number, sum: string | null, locale: WarningLocale): string {
  if (locale === 'en') return `${n} ${n === 1 ? 'return of yours is' : 'returns of yours are'} affected${sum === null ? '' : `, ${sum} VAT in all`}.`;
  return `Bei dir ${n === 1 ? 'ist 1 Abrechnung' : `sind ${n} Abrechnungen`} betroffen${sum === null ? '' : `, zusammen ${sum} MWST`}.`;
}

/** What the repair does to open and filed VAT returns, or what to leave until it is out. */
export function vatReturnsTodo(open: number, filed: number, repair: string | null, locale: WarningLocale): string {
  const de = locale !== 'en';
  if (repair === null) return de ? 'Die Korrektur ist in Arbeit. Reiche bis dahin keine MWST-Abrechnung ein.' : 'The repair is being worked on. Do not file a VAT return until then.';
  const first = de
    ? `${repair} behebt den Fehler${open > 0 ? ` und rechnet die ${open === 1 ? 'offene Abrechnung' : 'offenen Abrechnungen'} neu` : ''}.`
    : `${repair} repairs the error${open > 0 ? ` and computes the open ${open === 1 ? 'return' : 'returns'} again` : ''}.`;
  const second = filed === 0 ? '' : de ? ` ${filed === 1 ? 'Die eingereichte braucht' : 'Die eingereichten brauchen'} danach eine Korrekturabrechnung.` : ` ${filed === 1 ? 'The filed one needs' : 'The filed ones need'} a correction return afterwards.`;
  return first + second;
}

/**
 * What is said after the repair about open and filed VAT returns. `correction` is the amount the filed ones were short
 * by («CHF 134.75»), where the condition knows it.
 */
export function vatReturnsAfter(open: number, filed: number, correction: string | null, locale: WarningLocale): WarningAfterWords {
  const de = locale !== 'en';
  const returns = (k: number): string => (de ? `${k} ${k === 1 ? 'Abrechnung' : 'Abrechnungen'}` : `${k} ${k === 1 ? 'return' : 'returns'}`);
  const needed = correction === null ? (de ? 'Korrektur nötig' : 'correction needed') : de ? `Korrektur über ${correction} nötig` : `correction of ${correction} needed`;
  return {
    done: open === 0 ? null : de ? `${returns(open)} neu gerechnet` : `${returns(open)} computed again`,
    open: filed === 0 ? null : de ? `${returns(filed)} ${filed === 1 ? 'ist' : 'sind'} eingereicht: ${needed}` : `${returns(filed)} ${filed === 1 ? 'is' : 'are'} filed: ${needed}`,
    lead: filed === 0 ? (de ? 'Abrechnungen neu gerechnet' : 'Returns computed again') : de ? `${returns(filed)} ${filed === 1 ? 'braucht' : 'brauchen'} dich noch` : `${returns(filed)} still ${filed === 1 ? 'needs' : 'need'} you`,
  };
}

/** The conditions this TILL carries, by the name a warning gives. Add one here and in O01 §2d; a name is never taken away. */
export type WarningCheck = (ctx: WorkspaceContext, looking: Looking) => Found;

const CHECKS: Readonly<Record<string, WarningCheck>> = {
  rules_by_others: rulesByOthers,
  vat_method_changed_in_year: vatMethodChangedInYear,
  several_people: severalPeople,
  vat_returns: vatReturns,
};

export const WARNING_CHECKS: readonly string[] = Object.keys(CHECKS);

/** Every injected condition carries this start of its name, so none can ever stand for a real one. */
export const WARNING_FIXTURE_PREFIX = 'fixture_';
const INJECTED = new Map<string, WarningCheck>();

/**
 * Add conditions that are no part of TILL: the fixtures of `warningFixtures.ts`. Only a test, or a TILL started for a
 * comparison of the screens, calls this; a warning text names a condition and can never add one. A name without the
 * prefix, or one TILL carries, is refused. `null` takes them all away again.
 */
export function injectWarningChecks(checks: Readonly<Record<string, WarningCheck>> | null): void {
  INJECTED.clear();
  for (const [name, check] of Object.entries(checks ?? {})) {
    if (!name.startsWith(WARNING_FIXTURE_PREFIX) || Object.hasOwn(CHECKS, name)) throw new Error(`not a fixture name: ${name}`);
    INJECTED.set(name, check);
  }
}

const CANNOT_TELL: WarningFinding = { affected: 'unknown', check: null, count: null, records: null, hit: null, sum: null, told: null, todo: null, after: null, withheld: null };

/**
 * Look whether the named condition holds in this company. Reads only; never throws. `looking` gives the language of the
 * records' words and the version that repairs the error (German and none when left out).
 */
export function warningFinding(ctx: WorkspaceContext, check: string | null, looking: Partial<Looking> = {}): WarningFinding {
  const run = check === null ? undefined : Object.hasOwn(CHECKS, check) ? CHECKS[check] : INJECTED.get(check);
  if (run === undefined || check === null) return CANNOT_TELL;
  let found: Found;
  try {
    found = run(ctx, { locale: warningLocaleOf(looking.locale), repair: looking.repair ?? null });
  } catch {
    // A book this condition cannot read (an older table, a broken row) is not a book that is fine.
    return { ...CANNOT_TELL, check };
  }
  const affected: Affected = found.hits === 0 ? 'no' : found.cannotTell === true ? 'unknown' : 'yes';
  // Who may not read the records learns that the company is touched, and nothing about them: no count, no word, no row.
  if (!ctx.capabilities.assert(found.needs).ok) return { ...CANNOT_TELL, affected, check, withheld: found.needs };
  const said = found.hits > 0 && found.records.length > 0;
  return {
    affected,
    check,
    count: found.hits,
    records: found.records.slice(0, WARNING_ROWS_MAX),
    hit: said ? (found.hit ?? null) : null,
    sum: said && found.sum !== undefined && found.sum !== null ? `${found.sum.value} ${found.sum.word}` : null,
    told: said ? (found.told ?? null) : null,
    todo: said ? (found.todo ?? null) : null,
    after: said ? (found.after ?? null) : null,
    withheld: null,
  };
}

/**
 * WHAT BECAME OF THE WARNING A PERSON WAS LAST SHOWN (owner, 25.12.2026: «if the user has already upgraded to an improved
 * version or where this problem no longer exists, it should be communicated»). `shown` is the person's preference
 * `releases.shown_warning` (`<version> <id>`), written by the Studio when it shows a warning that touches the company.
 *  - `fixed`: TILL now runs a newer version, and nobody warns about it.
 *  - `no_longer`: the same warning still stands, and its condition does not hold any more.
 * Anything else, a warning taken back included, is null: there is nothing to say.
 */
export interface WarningAftermath {
  readonly state: 'fixed' | 'no_longer';
  /** The version the warning was about. */
  readonly version: string;
  /** The version that runs now. */
  readonly installed: string;
}

/**
 * What the screen shows after the update, beside `WarningAftermath`: the sentence of the warning that was repaired and
 * what became of its records. Null where that warning is no longer published or names no records.
 */
export interface WarningRepaired {
  readonly sentence: string;
  readonly security: boolean;
  readonly records: readonly WarningRecord[] | null;
  readonly after: WarningAfterWords | null;
  readonly withheld: Capability | null;
}

export function shownWarningOf(pref: string | null | undefined): { version: string; id: string } | null {
  const found = typeof pref === 'string' ? /^(\S{1,64}) ([0-9a-f]{16})$/.exec(pref) : null;
  return found === null ? null : { version: found[1] as string, id: found[2] as string };
}

export function warningAftermath(input: {
  shown: string | null | undefined;
  installed: string;
  /** The warning about the version that runs, with what the condition says, or null. */
  warning: { id: string; affected: Affected } | null;
  /** False while nobody has read npm's list: then a missing warning says nothing. */
  looked: boolean;
  newerThan: (a: string, b: string) => boolean;
}): WarningAftermath | null {
  const shown = shownWarningOf(input.shown);
  if (shown === null || !input.looked) return null;
  if (input.warning === null) return shown.version !== input.installed && input.newerThan(input.installed, shown.version) ? { state: 'fixed', version: shown.version, installed: input.installed } : null;
  return input.warning.id === shown.id && input.warning.affected === 'no' ? { state: 'no_longer', version: shown.version, installed: input.installed } : null;
}
