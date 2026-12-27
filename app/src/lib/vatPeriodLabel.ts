/** The label of a filing period: a month, a quarter, a half-year or a year (the engine's `VAT_PERIOD_LABEL_PATTERN`). */
export const VAT_PERIOD_LABEL = /^(\d{4})-(M(?:0[1-9]|1[0-2])|Q[1-4]|H[12]|Y)$/;

/** The first and last day of a period label, or null for a label of another shape. */
export function vatPeriodBounds(label: string): { start: string; end: string } | null {
  const m = VAT_PERIOD_LABEL.exec(label);
  if (m === null) return null;
  const [, year, part] = m as unknown as [string, string, string];
  const n = Number(part.slice(1));
  const months = { M: 1, Q: 3, H: 6, Y: 12 }[part[0] as 'M' | 'Q' | 'H' | 'Y'];
  const last = part === 'Y' ? 12 : n * months;
  const pad = (v: number) => String(v).padStart(2, '0');
  return { start: `${year}-${pad(last - months + 1)}-01`, end: `${year}-${pad(last)}-${pad(new Date(Date.UTC(Number(year), last, 0)).getUTCDate())}` };
}

/** A VAT period as the Studio writes it: «Q3/2026» for `2026-Q3`, «07/2026» for `2026-M07`, «2026» for `2026-Y`. Any other label stays as it is. */
export function periodTitle(label: string): string {
  const m = VAT_PERIOD_LABEL.exec(label);
  if (m === null) return label;
  const [, year, part] = m as unknown as [string, string, string];
  return part === 'Y' ? year : `${part.replace('M', '')}/${year}`;
}
