/**
 * What a change of the VAT method does to the days on record (A05 US-A05.9). Pure: two timelines and one statement in, two timelines out.
 *
 * Methods cover every day, the last one is open. Approvals of Saldosteuersätze stand beside them and count only on Saldo days, so an
 * approval on another day is a record without an effect. The statement is «from this day on it is this method, with these rates».
 * What holds for every history (`test/vat/method-timeline.test.mjs` compares it day by day with a plain calculation):
 *  - before the day nothing moves, and from the day on the method said counts;
 *  - a Saldo day that had its approval keeps it: a wrong method is no statement about the rates of days that were Saldo;
 *  - no two approvals share a day, and no Saldo day from there on is left without one while any is known.
 */

import { OPEN_FROM_THE_START, approvalFingerprint, nextDay, previousDay } from './saldoGenerations.js';
import type { Approval, ApprovalTerms, MethodEra } from './saldoGenerations.js';
import { taxedByFlatRate } from './flatRate.js';

const LAST_DAY = '9999-12-31';
const end = (span: { validTo: string | null }): string => span.validTo ?? LAST_DAY;
const until = (day: string): string | null => (day === LAST_DAY ? null : day);
const later = (a: string, b: string): string => (a > b ? a : b);
const earlier = (a: string, b: string): string => (a < b ? a : b);

const same = (a: ApprovalTerms, b: ApprovalTerms): boolean => approvalFingerprint(a) === approvalFingerprint(b);

type Said = { method: string; timing: string; registered: boolean };
/** An era closed before the flag was kept reads as registered. */
const says = (era: MethodEra, to: Said): boolean => era.method === to.method && era.timing === to.timing && (era.registered ?? true) === to.registered;

/** `eras` with the open one last. From `day` on it is `to`; a stretch before it that says the same is one with it. */
export function layMethod(eras: MethodEra[], day: string, to: Said): MethodEra[] {
  const before = eras.filter((e) => e.validFrom < day).map((e) => (end(e) >= day ? { ...e, validTo: previousDay(day) } : e));
  let from = day;
  while (before.length > 0 && says(before[before.length - 1]!, to)) from = before.pop()!.validFrom;
  return [...before, { validFrom: from, validTo: null, method: to.method, timing: to.timing, registered: to.registered }];
}

/** The last Saldo day that had an approval, or null. */
export function lastGovernedDay(eras: MethodEra[], approvals: Approval[]): string | null {
  const ends = eras
    .filter((e) => taxedByFlatRate(e.method))
    .flatMap((e) => approvals.filter((a) => a.validFrom <= end(e) && end(a) >= e.validFrom).map((a) => earlier(end(e), end(a))));
  return ends.sort().pop() ?? null;
}

/** `stated` counts from `from` on; what was recorded there goes, and the same terms the day before go on. */
function stateFrom(approvals: Approval[], from: string, stated: ApprovalTerms): Approval[] {
  const before = approvals.filter((a) => a.validFrom < from).map((a) => (end(a) >= from ? { ...a, validTo: previousDay(from) } : a));
  const last = before[before.length - 1];
  if (last !== undefined && last.validTo !== null && nextDay(last.validTo) === from && same(last, stated)) return [...before.slice(0, -1), { ...last, ...stated, validTo: null }];
  return [...before, { ...stated, validFrom: from, validTo: null }];
}

/** Every Saldo day from `day` on gets an approval: the one before it goes on, else the one after it starts earlier. */
function fill(eras: MethodEra[], approvals: Approval[], day: string): Approval[] {
  const all = approvals.map((a) => ({ ...a }));
  for (const era of eras.filter((e) => taxedByFlatRate(e.method))) {
    let at = later(era.validFrom, day);
    while (at <= end(era)) {
      const covering = all.find((a) => a.validFrom <= at && end(a) >= at);
      if (covering !== undefined) {
        if (covering.validTo === null) break;
        at = nextDay(covering.validTo);
        continue;
      }
      const next = all.findIndex((a) => a.validFrom > at);
      const after = next === -1 ? undefined : all[next];
      const before = next === -1 ? all[all.length - 1] : all[next - 1];
      const source = before ?? after;
      if (source === undefined) return all;
      const to = earlier(end(era), after === undefined ? LAST_DAY : previousDay(after.validFrom));
      const touches = after !== undefined && nextDay(to) === after.validFrom && same(source, after);
      const span = { ...source, validFrom: at, validTo: touches ? after.validTo : until(to) };
      const place = next === -1 ? all.length : next;
      if (before !== undefined && nextDay(end(before)) === at) {
        before.validTo = span.validTo;
        if (touches) all.splice(place, 1);
      } else all.splice(place, touches ? 1 : 0, span);
      if (span.validTo === null) break;
      at = nextDay(span.validTo);
    }
  }
  return all;
}

export interface ApprovalStatement {
  terms: ApprovalTerms;
  /** The day the approval itself was granted from (`saldoGrant`), when it was said. */
  grantedFrom?: string;
  /** A real change on a new day: the terms count from it. Otherwise the approvals on record stand as they are when the last one says the same. */
  dated: boolean;
}

/** Whether Saldo goes on today with an open approval. Then its terms are changed in place or by a new grant, never by a method. */
export function saldoIsOpen(eras: MethodEra[], approvals: Approval[]): boolean {
  return taxedByFlatRate(eras[eras.length - 1]!.method) && approvals.some((a) => a.validTo === null);
}

/** The approvals after the method moved from `eras` to `next` on `day`. `said` null: the approvals on record are all there is. */
export function layApprovals(eras: MethodEra[], next: MethodEra[], approvals: Approval[], day: string, said: ApprovalStatement | null): Approval[] {
  if (said === null || saldoIsOpen(eras, approvals)) return fill(next, approvals, day);
  const last = approvals[approvals.length - 1];
  if (!said.dated && said.grantedFrom === undefined && last !== undefined && same(last, said.terms)) {
    return fill(next, [...approvals.slice(0, -1), { ...last, ...said.terms }], day);
  }
  const governed = lastGovernedDay(eras, approvals);
  const from = later(said.grantedFrom ?? day, governed === null ? OPEN_FROM_THE_START : nextDay(governed));
  const stated = stateFrom(approvals, from, said.terms);
  return said.grantedFrom === undefined ? fill(next, stated, day) : stated;
}

/** What stood before and does not stand any more: gone, shorter, or with other terms. */
export function replacedApprovals(before: Approval[], after: Approval[]): Approval[] {
  return before.filter((b) => !after.some((a) => a.validFrom <= b.validFrom && end(a) >= end(b) && same(a, b)));
}
export function replacedMethods(before: MethodEra[], after: MethodEra[]): MethodEra[] {
  return before.filter((b) => !after.some((a) => a.validFrom <= b.validFrom && end(a) >= end(b) && says(b, { method: a.method, timing: a.timing, registered: a.registered ?? true })));
}
