/** The boxes alone: bars that compare, rows that open in place, a minus that is one. Figures invented. */
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it } from 'vitest';

import { I18nProvider } from '../../i18n';
import { Others, When } from './boxes';
import type { Change, Facts, Other } from './facts';

afterEach(cleanup);
const all: Other = { key: 'all', minor: 3750, currency: 'CHF' };
const group: Other = { key: 's:Handwerk', segment: 'Handwerk', minor: 3600, currency: 'CHF' };
const abroad: Other = { key: 'c:1', contactId: '1', minor: 3875, currency: 'EUR' };
const bars = (others: Other[], width = 300) => {
  const facts: Facts = { price: { minor: 3700, currency: 'CHF', unit: 'Bund', day: '2026-12-23' }, steps: [], notUsed: [], rules: [], lowestGroup: false, others, changes: [], many: [] };
  const { container } = render(<I18nProvider><Others facts={facts} ask={() => {}} names={new Map([['1', 'Beispiel Import SARL']])} width={width} /></I18nProvider>);
  return container.querySelectorAll('.prices-bar').length;
};

it('two prices in one currency are compared, one alone and one in another currency are not', () => {
  expect(bars([all, group, abroad])).toBe(2);
  cleanup();
  expect(bars([all])).toBe(0);
  cleanup();
  expect(bars([all, abroad])).toBe(0);
  cleanup();
  expect(bars([all, group], 200)).toBe(0);
});

it('more changes than fit are not cut in silence: the rest opens in place', async () => {
  const changes = Array.from({ length: 9 }, (_, i): Change => ({ day: `2027-0${i + 1}-01`, name: null, ends: false, minor: 3700 + i, currency: 'CHF' }));
  const facts: Facts = { price: { minor: 3700, currency: 'CHF', unit: 'Bund', day: '2026-12-23' }, steps: [], notUsed: [], rules: [], lowestGroup: false, others: [], changes, many: [] };
  render(<I18nProvider><When facts={facts} ask={() => {}} mainUnit={null} /></I18nProvider>);
  expect(screen.getAllByRole('listitem')).toHaveLength(6);
  await userEvent.click(screen.getByRole('button', { name: '3 weitere' }));
  expect(screen.getAllByRole('listitem')).toHaveLength(9);
});

it('the bars start at one place: every figure has the room of the widest', () => {
  const facts: Facts = { price: { minor: 9000, currency: 'CHF', unit: null, day: '2026-12-23' }, steps: [], notUsed: [], rules: [], lowestGroup: false, others: [{ ...all, minor: 10000 }, { ...group, minor: 9960 }], changes: [], many: [] };
  const { container } = render(<I18nProvider><Others facts={facts} ask={() => {}} names={new Map()} width={300} /></I18nProvider>);
  expect([...container.querySelectorAll<HTMLElement>('.prices-lines__value')].map((x) => x.style.minWidth)).toEqual(['6ch', '6ch']);
});
