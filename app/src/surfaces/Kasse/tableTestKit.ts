/** Shared by the Kasse suites: the list's heads and cells, as a person works them. */
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

/** What the rows say in one column, top to bottom. */
export const cells = (key: string): string[] => [...document.querySelectorAll(`tbody [data-col="${key}"]`)].map((c) => (c.textContent ?? '').replace(/\s+/g, ' ').trim());

/** What the foot says under one column. */
export const foot = (): string => (document.querySelector('tfoot')?.textContent ?? '').replace(/\s+/g, ' ').trim();

export const sortBy = async (head: RegExp): Promise<void> => userEvent.click(screen.getByRole('button', { name: head }));

export async function filterBy(column: string, text: string): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: `Filter ${column}` }));
  await userEvent.type(screen.getByRole('textbox', { name: `Filter ${column}` }), text);
}
