/**
 * D271 (owner's pick B "Zwei Stapel", 12.12.2026): THE ONE DEFINITION of "Brauchen dich" for the Bank page's first
 * group, its «Brauchen dich» filter and the menu's Bankzeilen count (frame `docs/ux/bank-list-status-frame.md` §3, §8).
 *
 * An open line needs you when it has NO ACCOUNT CHOSEN AND NO PROPOSAL: the engine's `attention` says `needs` (no
 * proposal, or one that cannot book as it stands) and no pending agent Vorschlag names it. That is exactly the set the
 * engine counts in its `bank_lines_waiting` queue (`waitingOf`: `needs` minus the lines a Vorschlag names), so the menu
 * number is the first group's count. An account the person picks in the row changes nothing here: the line stays in
 * «Brauchen dich» until the engine says otherwise (booked, or a Vorschlag or proposal exists), so page and menu agree.
 *
 * Every other open line is «Bereit»: an agent Vorschlag, a Buchungsregel, a sure or learned engine proposal.
 */
import type { BankInboxLine } from './model';

/** The engine's queue whose count is the Bankzeilen menu number under `nav.bank_count = needs_you`. */
export const BANK_NEEDS_YOU_QUEUE = 'bank_lines_waiting';

export type BankGroup = 'needs' | 'ready';

/**
 * Does this open line need you? Only the engine's facts decide: the line is open, its attention is `needs` and no
 * pending Vorschlag names it. An account the person picks in the row does NOT move the line (it stays here until it
 * is booked), so the page never runs ahead of the menu and a row never jumps group under the cursor.
 */
export function bankNeedsYou(line: Pick<BankInboxLine, 'state' | 'attention'>, hasVorschlag: boolean): boolean {
  return line.state === 'open' && line.attention === 'needs' && !hasVorschlag;
}

/** Which of the two groups an open line stands in. */
export function bankGroupOf(line: Pick<BankInboxLine, 'state' | 'attention'>, hasVorschlag: boolean): BankGroup {
  return bankNeedsYou(line, hasVorschlag) ? 'needs' : 'ready';
}

/** The two groups in their order (needs first), each keeping the order the lines came in (the list's sort). */
export function splitGroups<L>(lines: readonly L[], groupOf: (line: L) => BankGroup): { needs: L[]; ready: L[] } {
  const needs: L[] = [];
  const ready: L[] = [];
  for (const l of lines) (groupOf(l) === 'needs' ? needs : ready).push(l);
  return { needs, ready };
}
