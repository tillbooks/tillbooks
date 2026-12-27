/**
 * Where the addresses of the three pages that became «Abschluss» lead (G22 §11.6). A bookmark, a link in a mail or an
 * agent's old answer still opens what it named: the month, the checklist, the step, or the exchange rates.
 */
import { MONTH_RE, YEAR_RE } from './model';

const at = (params: Record<string, string>): string => `/abschluss?${new URLSearchParams(params).toString()}`;

export const closingAddress = {
  periods: (old: URLSearchParams): string => {
    const month = old.get('month') ?? '';
    return MONTH_RE.test(month) ? at({ period: month }) : '/abschluss';
  },
  checklists: (old: URLSearchParams): string => {
    const run = old.get('run');
    if (run !== null && run !== '') return at({ run });
    const year = old.get('year') ?? '';
    if (old.get('start') === 'year_close' && YEAR_RE.test(year)) return at({ period: year });
    const start = old.get('start');
    if (start !== null && start !== '' && start !== 'year_close') return at({ view: 'checklists', start });
    return '/abschluss';
  },
  /** With a day, the revaluation of that month; without one, the rates themselves. */
  fx: (old: URLSearchParams): string => {
    const month = (old.get('periodEnd') ?? '').slice(0, 7);
    if (MONTH_RE.test(month)) return at({ period: month, step: 'fx' });
    const currency = old.get('currency');
    return currency === null || currency === '' ? '/wechselkurse' : `/wechselkurse?${new URLSearchParams({ currency }).toString()}`;
  },
};
