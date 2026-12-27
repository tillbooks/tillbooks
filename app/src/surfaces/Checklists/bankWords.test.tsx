/** `chk-bank-all`, 24.12.2026: the bank row compares some accounts only, so a green row says in words which it left out. */
import { describe, it, expect } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { I18nProvider } from '../../i18n';
import { ValidationBody } from './RowBodies';
import type { ItemView } from './model';
import en from './messages.en.json';

const row = (figures: Record<string, unknown>, reason: string | null = null): ItemView =>
  ({
    itemId: 'bank_balance_matches',
    severity: 'block',
    status: 'done',
    validationResult: { key: 'bank_balance_matches', result: reason === null ? 'pass' : 'unavailable', formula: 'checklists.validation.bank_balance_matches.formula', figures, explanation: '', reason, hash: 'h' },
  }) as unknown as ItemView;

const bodyOf = (figures: Record<string, unknown>, reason: string | null = null): HTMLElement => {
  cleanup();
  return render(
    <MemoryRouter>
      <I18nProvider>
        <ValidationBody item={row(figures, reason)} currency="CHF" acknowledge={null as never} onRecheck={null as never} />
      </I18nProvider>
    </MemoryRouter>,
  ).container;
};
const textOf = (figures: Record<string, unknown>): string => bodyOf(figures).querySelector('.chk-validation-source')?.textContent ?? '';

describe('the bank row says what it did not compare', () => {
  it('compared with statements: accounts without one, a figure typed for them and accounts in a foreign currency are named', () => {
    expect(textOf({ source: 'statement' })).toContain('Nicht geprüft: Bankkonten ohne Auszug per Periodenende, auch wenn du dafür einen Saldo eingetragen hast, und Konten in einer Fremdwährung.');
    expect(en.checklists.validationSource.statement).toContain('even if you entered a balance for them, and accounts in a foreign currency.');
  });
  it('compared with a typed figure: only 1020 was looked at', () => {
    expect(textOf({ source: 'typed' })).toContain('Konto 1020');
    expect(textOf({ source: 'typed' })).toContain('Nicht geprüft: alle anderen Bankkonten.');
    expect(en.checklists.validationSource.typed).toContain('Not checked: every other bank account.');
  });
  it('without an account 1020 nothing was compared, and no sentence says that it was', () => {
    const body = bodyOf({ source: 'typed', typedMinor: 70000 }, 'no_account_1020');
    expect(body.querySelector('.chk-validation-source')).toBeNull();
    expect(body.textContent).toContain('kein Konto 1020');
    expect(body.textContent).not.toContain('no_account_1020');
    expect(bodyOf({ source: 'none' }, 'no_statement_no_typed_balance').querySelector('.chk-validation-source')).not.toBeNull();
  });
  it('a balance typed after midnight carries the day of the book', () => {
    expect(bodyOf({ source: 'typed', typedAt: '2026-05-15T22:30:00.000Z' }).querySelector('.chk-figures')?.textContent).toContain('16.05.2026');
  });
  it('the figures carry words and dates, never a field name or the stored moment', () => {
    const text = bodyOf({ source: 'typed', asOf: '2025-12-31', typedAt: '2026-05-15T09:00:00.000Z', ledger1020Minor: 500000 }).querySelector('.chk-figures')?.textContent ?? '';
    expect(text).toContain('Konto 1020 laut Buchhaltung');
    expect(text).toContain('31.12.2025');
    expect(text).toContain('15.05.2026');
    expect(text).not.toMatch(/ledger1020Minor|2025-12-31|T09:00/);
  });
});
