/**
 * The audit trail with its chain state (A03, US-A03.5), the view «Protokoll» of the page «Abschluss» (G22 §11.6).
 */
import { describe, it, expect } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';

import { AuditPanel } from './AuditPanel';
import { TillClient, type RestResponse } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider } from '../../lib/prefs';
import { AUDIT_ENTITY_KINDS, AUDIT_ACTIONS } from './audit-vocabulary';

const personPref = (key: string, value: string): RestResponse => ({
  status: 200,
  body: {
    ok: true,
    prefs: [
      {
        key,
        value,
        default: 'on',
        isDefault: false,
        stale: false,
        scope: 'person',
        schema: { type: 'enum', values: ['off', 'on', 'all'] },
        area: { id: 'tables', label: { en: 'Tables', 'de-CH': 'Tabellen' } },
        label: { en: 'x', 'de-CH': 'x' },
        description: { en: 'x', 'de-CH': 'x' },
        valueLabels: null,
      },
    ],
  },
});

function renderPanel(handlers: Record<string, RestResponse>, opts: { locale?: 'en' | 'de-CH'; prefs?: boolean } = {}) {
  const client = new TillClient(async (action) => handlers[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } });
  return render(
    <TillClientProvider client={client}>
      <I18nProvider initialLocale={opts.locale ?? 'en'}>
        <WorkspaceProvider initialId="ws_test">
          {opts.prefs === true ? (
            <PrefsProvider>
              <AuditPanel />
            </PrefsProvider>
          ) : (
            <AuditPanel />
          )}
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

/** The panel once its own read has answered: the skeleton is the one state it cannot be in then. */
async function settledPanel(region = 'Audit log'): Promise<HTMLElement> {
  const panel = (await screen.findByRole('region', { name: region })) as HTMLElement;
  await waitFor(() => expect(within(panel).queryByRole('status')).toBeNull());
  return panel;
}

describe('Audit-Log panel + chain verification', () => {
  function auditRow(over: Record<string, unknown> = {}) {
    return {
      id: 'al_1',
      entityKind: 'entry',
      entityId: 'je_1',
      action: 'post',
      actor: 'owner',
      at: '2026-06-15T09:00:00.000Z',
      ...over,
    };
  }

  it('shows an empty audit panel before any activity', async () => {
    renderPanel({
      get_audit_log: { status: 200, body: { ok: true, rows: [], chainVerified: true } },
    });
    await settledPanel();
    expect(await screen.findByText('No entries in the audit log yet')).toBeInTheDocument();
  });

  // A41.3 re-cut v2: the receipt assignment and the figure confirmation stamp the chain. A seat without the
  // receipt read right gets the rows' facts and chainVerified only, never prevHash or hash (r2 A1).
  it('A41.3: renders the receipt-assignment and figure-confirmation rows in words, with no hashes in the answer', async () => {
    renderPanel(
      {
          get_audit_log: {
          status: 200,
          body: {
            ok: true,
            rows: [
              auditRow({ id: 'al_a', action: 'beleg_assign', entityKind: 'bank_txn', entityId: 'bt_1' }),
              auditRow({ id: 'al_c', action: 'beleg_consume', entityKind: 'bank_txn', entityId: 'bt_1' }),
              auditRow({ id: 'al_r', action: 'beleg_release', entityKind: 'bank_txn', entityId: 'bt_2' }),
              auditRow({ id: 'al_f', action: 'confirm_figures', entityKind: 'capture', entityId: 'cap_1' }),
            ],
            chainVerified: true,
          },
        },
      },
      { locale: 'de-CH' },
    );
    const panel = await settledPanel('Prüfprotokoll');
    for (const word of ['Beleg zugeordnet', 'Beleg verbucht', 'Beleg gelöst', 'Zahlen bestätigt']) expect(within(panel).getByText(word)).toBeInTheDocument();
    expect(within(panel).getByRole('table').querySelectorAll('tbody tr')).toHaveLength(4);
    expect(panel.textContent ?? '').not.toMatch(/audit\.action\./);
  });

  it('renders the trail with a chain-verified badge, glyph plus text', async () => {
    const view = renderPanel({
      get_audit_log: {
        status: 200,
        body: { ok: true, rows: [auditRow(), auditRow({ id: 'al_2', action: 'close', entityKind: 'period_lock' })], chainVerified: true },
      },
    });
    const { container } = view;
    expect(await screen.findByText('Chain verified')).toBeInTheDocument();
    const panel = await settledPanel();
    expect(within(panel).getByText('Posted')).toBeInTheDocument();
    expect(within(panel).getByText('Closed')).toBeInTheDocument();
    expect(within(panel).getAllByText('15.06.2026')).toHaveLength(2);
    expect(await axe(container)).toHaveNoViolations();
  });

  it('shows the whole span, newest first, and sorts and filters it by the heads', async () => {
    const user = userEvent.setup();
    // 75 rows, oldest first as the engine stores the chain.
    const rows = Array.from({ length: 75 }, (_, i) =>
      auditRow({ id: `al_${i}`, at: `2026-06-${String((i % 28) + 1).padStart(2, '0')}T09:00:00.000Z`, actor: 'user_1', action: i === 74 ? 'reverse' : 'post' }),
    );
    renderPanel({
      get_audit_log: { status: 200, body: { ok: true, rows, chainVerified: true } },
    });
    const panel = await settledPanel();
    const bodyRows = () => within(panel).getByRole('table').querySelectorAll('tbody tr');
    expect(bodyRows()).toHaveLength(75);
    expect(within(panel).queryByRole('button', { name: 'Load more' })).toBeNull();
    // K-38: a minted seat id reads as a person, never "user_1".
    expect(within(panel).queryByText('user_1')).toBeNull();
    // The last written entry stands on top.
    expect(bodyRows()[0]?.textContent).toContain('Reversed');
    await user.click(within(panel).getByRole('button', { name: /^Date|^When/ }));
    expect(bodyRows()[0]?.textContent).toContain('01.06.2026');
    await user.click(within(panel).getByRole('button', { name: 'Filter Action' }));
    await user.click(await screen.findByRole('checkbox', { name: /Reversed/ }));
    expect(bodyRows()).toHaveLength(1);
    // The heads say what the two choices said.
    expect(screen.queryByRole('combobox', { name: 'Object kind' })).toBeNull();
  });

  // The regression this guards: the genesis `workspace`/`create` row rendered its raw dot-path keys
  // (`audit.entityKind.workspace`, `audit.action.create`) straight at the user.
  it('renders every emitted kind and action as real de-CH copy, never a raw key', async () => {
    renderPanel(
      {
          get_audit_log: {
          status: 200,
          body: {
            ok: true,
            chainVerified: true,
            rows: [
              auditRow({ id: 'al_1', entityKind: 'workspace', action: 'create' }),
              auditRow({ id: 'al_2', entityKind: 'entry', action: 'post' }),
              auditRow({ id: 'al_3', entityKind: 'entry', action: 'reverse' }),
              auditRow({ id: 'al_4', entityKind: 'entry', action: 'close' }),
              auditRow({ id: 'al_5', entityKind: 'period_lock', action: 'lock' }),
              auditRow({ id: 'al_6', entityKind: 'period_lock', action: 'unlock' }),
              auditRow({ id: 'al_7', entityKind: 'exchange_rate', action: 'record' }),
            ],
          },
        },
      },
      { locale: 'de-CH' },
    );
    await settledPanel('Prüfprotokoll');
    const table = await screen.findByRole('table');
    for (const label of [
      'Arbeitsbereich',
      'Erstellt',
      'Gebucht',
      'Storniert',
      'Abgeschlossen',
      // §H-FX: the fifth emitter. Its row used to reach the Objekt column as a raw dot-path.
      'Wechselkurs',
      'Erfasst',
    ]) {
      expect(within(table).getAllByText(label).length).toBeGreaterThan(0);
    }
    expect(table.textContent).not.toMatch(/audit\.(action|entityKind)\./);
  });

  // The vocabulary is a mirror of the engine, and the mirror is only useful if EVERY member of it
  // can actually reach a screen. Driving the rows off the constants themselves means a kind added to
  // `AUDIT_ENTITY_KINDS` without copy fails here as well as in the drift guard, in both locales.
  it.each(['de-CH', 'en'] as const)(
    'renders a row for every kind and action in the vocabulary as real %s copy',
    async (locale) => {
      const rows = [
        ...AUDIT_ENTITY_KINDS.map((kind, i) => auditRow({ id: `k_${i}`, entityKind: kind })),
        ...AUDIT_ACTIONS.map((action, i) => auditRow({ id: `a_${i}`, action })),
      ];
      renderPanel(
        {
              get_audit_log: { status: 200, body: { ok: true, chainVerified: true, rows } },
          // Every row drawn at once: a long list otherwise draws only the rows in view.
          prefs_list: personPref('tables.long_lists', 'all'),
        },
        { locale, prefs: true },
      );
      await settledPanel(locale === 'de-CH' ? 'Prüfprotokoll' : 'Audit log');
      const table = await screen.findByRole('table');
      expect(table.querySelectorAll('tbody tr')).toHaveLength(rows.length);
      expect(table.textContent).not.toMatch(/audit\.(action|entityKind)\./);
    },
  );

  it('with the heads off, offers every object kind beside the period, so a rate history is isolable', async () => {
    const user = userEvent.setup();
    renderPanel(
      { prefs_list: personPref('tables.header_filter', 'off'), get_audit_log: { status: 200, body: { ok: true, chainVerified: true, rows: [auditRow()] } } },
      { locale: 'en', prefs: true },
    );
    await settledPanel();
    await user.click(await screen.findByRole('combobox', { name: 'Object kind' }));
    expect(within(screen.getByRole('listbox', { name: 'Object kind' })).getAllByRole('option')).toHaveLength(AUDIT_ENTITY_KINDS.length + 1);
  });

  it('renders a broken-chain banner naming the first bad row', async () => {
    renderPanel({
      get_audit_log: {
        status: 200,
        body: { ok: true, rows: [auditRow()], chainVerified: false, brokenAtId: 'al_9' },
      },
    });
    expect(await screen.findByText('Chain broken')).toBeInTheDocument();
    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent(/broken at row al_9/i);
  });
});
