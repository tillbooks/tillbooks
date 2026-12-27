/** The number fields of the Serie form: a count of invoices, days, months or periods, each a whole number or empty. */

/** The first field that holds something other than a whole number, or null. An empty field is an answer of its own. */
export function unreadNumber(fields: Readonly<Record<string, string | undefined>>): string | null {
  const unread = Object.entries(fields).find(([, raw]) => {
    const text = (raw ?? '').trim();
    return text !== '' && !(/^\d+$/.test(text) && Number.isSafeInteger(Number(text)));
  });
  return unread === undefined ? null : unread[0];
}
