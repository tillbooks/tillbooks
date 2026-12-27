/**
 * Lohn L3, US-Q04.34: THE AGE WINDOWS of apprentices and family members. Pure functions; the ages are rows of the
 * statutory table (`person.*`, `statutoryTable.ts`), counted by calendar year of birth, never by exact age:
 *  - AHV liability and BVG risk cover start on 1 January after the 17th birthday, for apprentices as for everyone;
 *  - a family member pays on the cash wage only (a wage in kind is free) until 31 December of the year of the 20th
 *    birthday, and again from the month after the reference age;
 *  - BVG savings start on 1 January after the 24th birthday.
 */

/** 1 January of the year after the `birthday`-th birthday. */
export function januaryAfterBirthday(birthDate: string, birthday: number): string {
  return `${Number(birthDate.slice(0, 4)) + birthday + 1}-01-01`;
}

/** Whether a rule that starts on 1 January after a birthday holds in `month` (`YYYY-MM`). */
export function startedBy(birthDate: string, birthday: number, month: string): boolean {
  return `${month}-01` >= januaryAfterBirthday(birthDate, birthday);
}

/** Whether a family member's wage in kind is free of AHV in `month`. `referenceMonth` null: not known, never free by it. */
export function familyInKindFree(birthDate: string, untilBirthday: number, referenceMonth: string | null, month: string): boolean {
  if (!startedBy(birthDate, untilBirthday, month)) return true;
  return referenceMonth !== null && month > referenceMonth;
}
