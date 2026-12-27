/**
 * Lohn L4, US-Q04.38: WHAT A CALCULATION READS, gathered once into the record `computeRun` works from (`runCompute.ts`).
 *
 * The people employed on a day of the month and whoever is paid in it for earlier work, each with the pay in force per day
 * (a raise, an entry or an exit within the month splits it), the additions that run in the month, the one-off lines entered
 * for this run, and the newest version of every wage type they name. Reads the book (people, settings, references) and the realm's own tables; writes nothing.
 */

import type { WorkspaceContext } from '../../context.js';
import { employedWithin } from '../../hr/employments.js';
import { getSetting } from '../../settings/settings.js';
import { nextCalendarDay } from '../../time/day.js';
import { bookPeople, employedBetween, employedUpTo } from './bookFacts.js';
import type { BookPerson } from './bookFacts.js';
import { buyInsNotTaken } from './pension.js';
import { pensionQuestions } from './pensionDuty.js';
import { personPayOn, personPayRows } from './personPay.js';
import type { PersonPayRow } from './personPay.js';
import { missingReferences } from './references.js';
import type { MissingReference } from './references.js';
import type { PayrollRealm } from './realm.js';
import type { PayrollRounding } from './round.js';
import { daysInMonth, isContribution, linesOfPerson } from './runCompute.js';
import type { ProrataBasis, RunKind, RunRecord, UsedPay, UsedPerson, UsedWagetype } from './runCompute.js';
import { monthAsItStands } from './runStore.js';
import type { BuyIn, RunInputs } from './runStore.js';
import { INHOUSE_TABLES } from './schema.js';
import { ofWorkYear, socialOf } from './social.js';
import { readSocial } from './socialFacts.js';
import { newestWagetype, WAGETYPE_TABLE } from './wagetypes.js';
import type { WagetypeRow } from './wagetypes.js';
import { yearChoicesOf } from './yearChoices.js';

const PERSON_PAY = INHOUSE_TABLES.find((t) => t.name === 'person_pay')!;

export const firstDayOf = (month: string): string => `${month}-01`;
export const lastDayOf = (month: string): string => `${month}-${String(daysInMonth(month)).padStart(2, '0')}`;

/** What the calculation saw and could not compute with: named in the answer, never dropped in silence. */
export interface RecordNotes {
  /** Employed in the month and without a pay basis in it. */
  readonly withoutPay: readonly BookPerson[];
  /** Lines entered for someone who, since then, is not employed up to the month any more: they are in no wage, and said. */
  /** Buy-ins of whoever is not in the run. */
  readonly buyInsNotTaken: readonly BuyIn[];
  readonly entriesNotTaken: readonly { readonly employeeId: string; readonly wagetypeNumber: string; readonly amountMinor: number }[];
  /** A recurring deduction of the person: not taken in this slice (L5, L6). */
  readonly deductionsNotTaken: readonly { readonly employeeId: string; readonly name: string; readonly itemId: string | null }[];
  readonly retiredTypes: readonly string[];
  readonly missing: readonly MissingReference[];
}

const used = (w: WagetypeRow): UsedWagetype => ({
  id: w.id,
  number: w.number,
  version: w.version,
  name: w.name,
  kind: w.kind,
  flags: { ahv: w.ahv, alv: w.alv, uvg: w.uvg, fak: w.fak, ktg: w.ktg, qst: w.qst },
  bvg: w.bvg,
  laZiffer: w.la_ziffer,
  qstCategory: w.qst_category,
  accountNumber: w.account_number,
  costCenterId: w.cost_center_id,
  projectId: w.project_id,
  phaseId: w.phase_id,
});

/** Consecutive days on which one pay row holds for one employment. */
interface Stretch {
  readonly row: PersonPayRow;
  readonly from: string;
  to: string;
}

function basisStretches(rows: readonly PersonPayRow[], from: string, to: string): Stretch[] {
  const out: Stretch[] = [];
  for (let day = from; day <= to; day = nextCalendarDay(day)) {
    for (const row of personPayOn(rows, 'basis', day)) {
      const open = out.find((s) => s.row.id === row.id && nextCalendarDay(s.to) === day);
      if (open === undefined) out.push({ row, from: day, to: day });
      else open.to = day;
    }
  }
  return out;
}

const inOrder = (list: readonly Stretch[]): Stretch[] => [...list].sort((a, b) => (a.row.employment ?? 0) - (b.row.employment ?? 0) || (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));

/** The recurring items that run on a day employed in the month, each once and as it stood last. */
function recurringItems(rows: readonly PersonPayRow[], days: readonly { readonly from: string; readonly to: string }[]): PersonPayRow[] {
  const last = new Map<string, PersonPayRow>();
  for (const { from, to } of days) for (let day = from; day <= to; day = nextCalendarDay(day)) for (const row of personPayOn(rows, 'recurring', day)) last.set(row.item_id ?? row.id, row);
  return [...last.values()];
}

/** Gather the record of a run and what it could not use. */
export function recordOf(
  ctx: WorkspaceContext,
  realm: PayrollRealm,
  run: { readonly month: string; readonly kind: RunKind; readonly inputs: RunInputs; readonly corrects: RunRecord['corrects']; readonly reopens: string | null; readonly settings?: Pick<RunRecord, 'prorataBasis' | 'rounding'> },
): { readonly record: RunRecord; readonly notes: RecordNotes } {
  const first = firstDayOf(run.month);
  const last = lastDayOf(run.month);
  const withoutPay: BookPerson[] = [];
  const deductionsNotTaken: { employeeId: string; name: string; itemId: string | null }[] = [];
  const retired = new Set<string>();
  const missing = new Map<string, MissingReference>();
  const types = new Map<string, { row: WagetypeRow; gone: boolean }>();

  const note = (refs: readonly MissingReference[]): boolean => {
    for (const r of refs) missing.set(`${r.table}|${r.rowId}|${r.column}`, r);
    return refs.length > 0;
  };
  const typeOf = (number: string): { row: WagetypeRow; gone: boolean } => {
    const known = types.get(number);
    if (known !== undefined) return known;
    const row = newestWagetype(ctx, realm, number);
    // A person's pay and an entry are checked when they are written, and a wage type is never deleted.
    if (row === undefined) throw new Error(`wage type ${number} is in use and not in the catalogue`);
    if (row.retired === 1) retired.add(number);
    const hit = { row, gone: note(missingReferences(ctx, WAGETYPE_TABLE, realm.tables.wagetypes ?? '', row as unknown as Record<string, unknown>)) };
    types.set(number, hit);
    return hit;
  };
  const payOf = (r: PersonPayRow, from: string | null, to: string | null): UsedPay => {
    const type = typeOf(r.wagetype_number!);
    const gone = note(missingReferences(ctx, PERSON_PAY, realm.tables.person_pay ?? '', r as unknown as Record<string, unknown>));
    return {
      sourceId: r.id,
      origin: r.kind === 'basis' ? 'basis' : 'recurring',
      employment: r.employment,
      basis: r.basis,
      amountMinor: r.amount_minor!,
      label: r.label,
      wagetype: used(type.row),
      accountNumber: r.account_number ?? type.row.account_number,
      // The person's own cost centre and project win over those of the wage type, as one set.
      ...(r.cost_center_id === null && r.project_id === null && r.phase_id === null
        ? { costCenterId: type.row.cost_center_id, projectId: type.row.project_id, phaseId: type.row.phase_id }
        : { costCenterId: r.cost_center_id, projectId: r.project_id, phaseId: r.phase_id }),
      from,
      to,
      referenceMissing: gone || type.gone,
    };
  };

  // The year has one answer, whatever run of it is computed: a correction reads it too, never what the run it corrects used.
  const chosen = yearChoicesOf(ctx, realm, Number(run.month.slice(0, 4)));
  // The years of the payments it takes back count too.
  const workYears = [
    ...run.inputs.entries.filter((e) => e.workYear !== undefined).map((e) => e.workFrom!),
    ...(run.corrects?.lines ?? []).filter((l) => isContribution(l) && ofWorkYear(l, run.month)).map((l) => l.from!),
  ].map((d) => Number(d.slice(0, 4)));
  const social = readSocial(ctx, realm, { month: run.month, corrects: run.corrects, reopens: run.reopens }, chosen, workYears);

  const people: UsedPerson[] = [];
  const settling: { readonly person: UsedPerson; readonly out: boolean }[] = [];
  const leftOut: UsedPerson[] = [];
  const untouched: NonNullable<RunRecord['untouched']>[number][] = [];
  const standing = run.corrects === null ? undefined : monthAsItStands(realm, ctx.workspaceId, run.month)?.people;
  const everybody = bookPeople(ctx);
  const payable = (e: RunInputs['entries'][number]): boolean => everybody.some((p) => p.id === e.employeeId && employedUpTo(p, last));
  const entriesNotTaken = run.inputs.entries.filter((e) => !payable(e));
  for (const p of everybody) {
    const out = run.inputs.leaveOut.includes(p.id);
    const employed = employedBetween(p, first, last);
    const entries = run.inputs.entries.filter((e) => e.employeeId === p.id && payable(e));
    const corrected = run.corrects?.lines.some((l) => l.employeeId === p.id) === true;
    // Left out of a correction, a person who stands in the month is not touched by it: their wage, what was taken on it and
    // their one-off lines stay as they are. A wage goes back by what the book says (the dates, the pay, the one-off lines).
    const stays = out && corrected;
    // Whoever stays as they are keeps the buy-in the month was paid with.
    const buyIns = stays ? (standing?.get(p.id)?.person.buyIns ?? []) : out ? [] : (run.inputs.buyIns ?? []).filter((b) => b.employeeId === p.id).map(({ contractId, amountMinor }) => ({ contractId, amountMinor }));
    if (!employed && entries.length === 0 && buyIns.length === 0 && !corrected && !social.heldInYear(p)) continue;
    const rows = personPayRows(realm, ctx.workspaceId, p.id);
    // Two employments in one month are two parts of it, each cut like a part month; without a day between them they are one.
    const days = employed && !out ? employedWithin(p.state.employments ?? p.state.known, first, last) : [];
    const basis = days.flatMap((d) => basisStretches(rows, d.from, d.to));
    const asked = employed && p.state.employments === null;
    if (employed && !out && !asked && basis.length === 0) withoutPay.push(p);
    const nobody = basis.length === 0 && entries.length === 0;
    const items = nobody ? [] : recurringItems(rows, days);
    for (const i of items) if (i.direction === 'deduction') deductionsNotTaken.push({ employeeId: p.id, name: p.name, itemId: i.item_id });
    const pay: readonly UsedPay[] = stays ? (standing?.get(p.id)?.person.pay ?? []) : out ? [] : [
      ...inOrder(basis).map((s) => payOf(s.row, s.from, s.to)),
      ...items.filter((i) => i.direction === 'addition').map((i) => payOf(i, null, null)),
      ...entries.map((e): UsedPay => {
        const type = typeOf(e.wagetypeNumber);
        return {
          sourceId: `entry:${run.inputs.entries.indexOf(e) + 1}`,
          origin: 'entry',
          employment: e.employment,
          basis: null,
          amountMinor: e.amountMinor,
          label: e.label,
          wagetype: used(type.row),
          accountNumber: type.row.account_number,
          costCenterId: type.row.cost_center_id,
          projectId: type.row.project_id,
          phaseId: type.row.phase_id,
          from: null,
          to: null,
          referenceMissing: type.gone,
          ...(e.workFrom === undefined ? {} : { workFrom: e.workFrom, workTo: e.workTo! }),
          ...(e.workYear === undefined ? {} : { workYear: e.workYear }),
        };
      }),
    ];
    const person: UsedPerson = { employeeId: p.id, name: p.name, startsOn: p.startsOn, endsOn: p.endsOn, pay, ...(buyIns.length === 0 ? {} : { buyIns }), social: social.of(p, rows, pay) };
    if (stays) {
      untouched.push({ employeeId: p.id, name: p.name, ...(buyIns.length === 0 ? {} : { buyIns }) });
      settling.push({ person, out });
    }
    // A correction takes back the pay of whoever is not in the month any more, and with it what was taken on it.
    else if (pay.length > 0 || corrected || (asked && !out)) people.push(person);
    // Without pay in the month a person is in the run only when it is the last of their year and the year does not add up:
    // an exit entered late, too much taken on the way. Whoever is even is not in it.
    else if (asked || buyIns.length > 0 || social.settles(p, rows)) settling.push({ person, out });
    // Left out of the run, nothing stops for them: whether they belong in a pension fund is asked all the same.
    else if (out) leftOut.push(person);
  }
  const record: RunRecord = {
      month: run.month,
      kind: run.kind,
      prorataBasis: run.settings?.prorataBasis ?? getSetting<ProrataBasis>(ctx, 'payroll.prorata_basis'),
      rounding: run.settings?.rounding ?? getSetting<PayrollRounding>(ctx, 'payroll.rounding'),
      people,
      ...(withoutPay.length === 0 ? {} : { withoutPay: withoutPay.map((p) => ({ employeeId: p.id, name: p.name })) }),
      statutory: social.statutory,
      social: chosen,
      insurances: true,
      pension: true,
      ...(social.insurersMissing.length === 0 ? {} : { insurersMissing: social.insurersMissing }),
      corrects: run.corrects,
  };
  // What they would be with the pay they have, or have not, in the month: a question, a difference, or a month to correct.
  const uneven = settling.filter(({ person }) => ((o) => o.problems.length > 0 || o.lines.length > 0 || o.beforeEmployment.length > 0)(socialOf(record, person, linesOfPerson(record, person))));
  people.push(...uneven.filter((u) => !u.out).map((u) => u.person));
  const unsettled = uneven.filter((u) => u.out).map(({ person: p }) => ({ employeeId: p.employeeId, name: p.name }));
  const kept = new Set(untouched.map((p) => p.employeeId));
  // Whoever left or was not paid this month owes nothing here, and whether they belong in a pension fund is still to be answered.
  const inRun = new Set([...people.map((p) => p.employeeId), ...kept]);
  const pensionAsked = [...settling.map((x) => x.person), ...leftOut].filter((person) => !inRun.has(person.employeeId)).flatMap((p) => {
    const questions = pensionQuestions(run.month, p, [], false);
    return questions.length === 0 ? [] : [{ employeeId: p.employeeId, name: p.name, questions }];
  });
  const whole: RunRecord = {
    ...record,
    ...(unsettled.length === 0 ? {} : { unsettled }),
    ...(pensionAsked.length === 0 ? {} : { pensionAsked }),
    ...(untouched.length === 0 ? {} : { untouched }),
    corrects: run.corrects === null || kept.size === 0 ? run.corrects : { ...run.corrects, lines: run.corrects.lines.filter((l) => !kept.has(l.employeeId)) },
  };
  return {
    record: whole,
    notes: { withoutPay, entriesNotTaken, buyInsNotTaken: buyInsNotTaken(whole, run.inputs.buyIns), deductionsNotTaken, retiredTypes: [...retired].sort(), missing: [...missing.values()] },
  };
}
