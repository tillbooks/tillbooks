/**
 * Fifth look of the independent critic, 24.12.2026 (A05 US-A05.9, the pick 1A): each answer sends exactly what the person said. Invented data.
 * The findings D1 to D4 stand in docs/specs/critic/A05-vat-method-change-critic.md, «Fifth look».
 */
import { afterEach, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient, type RestResponse } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';
import VatSettings from './index';

type Input = Record<string, unknown>;
const at = (body: unknown, status = 200): RestResponse => ({ status, body: body as RestResponse['body'] });
const DAYS = { changeStarts: ['2025-01-01', '2026-01-01', '2099-01-01'], correctionStarts: ['start'] };
const needsDay = (more: Input = {}) => at({ ok: false, error: 'vat_method_change_needs_day', ...DAYS, ...more }, 422);
const CODE = { activityId: 'werkstatt', name: 'Werkstatt', activityCode: '123.4', position: 1, rateBp: 620, formLine: '323', accounts: [] };
const EFFEKTIV = { method: 'effektiv', timing: 'soll', registered: true, vatNumber: 'CHE-123.456.788 MWST', saldoRates: [], saldoActivities: [] };
const SALDO = { ...EFFEKTIV, method: 'saldo', saldoRates: [{ position: 1, rateBp: 620, formLine: '323' }], saldoActivities: [CODE], saldoValidFrom: '2026-01-01' };

// A save still on its way when a test ends would set state on a page whose window is gone, so every test waits for its answers.
const underway: Promise<unknown>[] = [];
afterEach(() => act(async () => void (await Promise.all(underway.splice(0)))));

/** The page over one config; `answer` is what the engine says to the n-th save. */
function show(config: Input, answer: (input: Input, n: number) => RestResponse) {
  const sent: Input[] = [];
  const reads: Record<string, unknown> = { vat_config: { ok: true, config }, vat_codes: { ok: true, taxCodes: [] }, list_accounts: listAccountsFixture, vat_saldo_generations: { ok: true, generations: [] }, vat_seed_defaults: { ok: true } };
  const client = new TillClient(async (action, input) => {
    if (action !== 'vat_configure') return action in reads ? at(reads[action]) : at({ ok: false, error: 'unknown_action' }, 404);
    sent.push(input as Input);
    // As over a real line: the second press of a double click falls before the answer.
    const line = new Promise((r) => setTimeout(r, 25));
    underway.push(line);
    await line;
    return answer(input as Input, sent.length);
  });
  render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter>
            <VatSettings />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return sent;
}
const save = () => userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
const question = async () => within(await screen.findByRole('dialog', { name: 'Ab wann gilt das?' }));
const pick = async (method: string) => {
  await userEvent.click(await screen.findByRole('radio', { name: method }));
  await save();
};
const without = ({ idempotencyKey: _key, ...rest }: Input) => rest;

it('the answer goes back with every field of the save, once, also on a double click', async () => {
  const config = { ...EFFEKTIV, saldoLastApproved: { rates: SALDO.saldoRates, activities: [CODE], validTo: '2025-12-31' } };
  const sent = show(config, (_, n) => (n === 1 ? needsDay() : at({ ok: true, config: { ...SALDO, methodValidFrom: '2026-01-01' } })));
  await pick('Saldosteuersatz');
  const dialog = await question();
  await userEvent.click(dialog.getByRole('combobox', { name: 'Gültig ab' }));
  await userEvent.click(await screen.findByRole('option', { name: '01.01.2026' }));
  await userEvent.dblClick(dialog.getByRole('button', { name: 'Speichern' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(sent).toHaveLength(2);
  expect(without(sent[0]!)).toMatchObject({ method: 'saldo', vatNumber: 'CHE-123.456.788 MWST', saldoRates: [{ rateBp: 620 }], saldoActivities: [{ activityId: 'werkstatt', activityCode: '123.4' }] });
  expect(without(sent[1]!)).toEqual({ ...without(sent[0]!), methodChange: { validFrom: '2026-01-01' } });
});

it('the start shown first, the latest one, is the one that is sent', async () => {
  const sent = show(SALDO, (_, n) => (n === 1 ? needsDay({ correctionStarts: ['start', '2027-01-01'] }) : at({ ok: true })));
  await pick('Effektiv');
  const dialog = await question();
  await userEvent.click(dialog.getByRole('radio', { name: 'Die bisherige Angabe war falsch' }));
  expect(dialog.getByRole('combobox', { name: 'Gültig ab' })).toHaveTextContent('01.01.2027');
  await userEvent.type(dialog.getByLabelText('Grund'), ' Falscher Tag ');
  await userEvent.click(dialog.getByRole('button', { name: 'Speichern' }));
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]!.methodCorrection).toEqual({ reason: 'Falscher Tag', validFrom: '2027-01-01' });
});

it('a reason typed and then left for a day sends the day alone', async () => {
  const sent = show(SALDO, (_, n) => (n === 1 ? needsDay() : at({ ok: true })));
  await pick('Effektiv');
  const dialog = await question();
  await userEvent.click(dialog.getByRole('radio', { name: 'Die bisherige Angabe war falsch' }));
  await userEvent.type(dialog.getByLabelText('Grund'), 'Doch nicht');
  await userEvent.click(dialog.getByRole('radio', { name: 'Ab einem Tag' }));
  await userEvent.click(dialog.getByRole('button', { name: 'Speichern' }));
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]).toMatchObject({ methodChange: { validFrom: '2099-01-01' } });
  expect(sent[1]).not.toHaveProperty('methodCorrection');
});

it('the question of the approval after the day keeps the answer to the first', async () => {
  const sent = show({ ...SALDO, timing: 'ist' }, (_, n) => (n === 1 ? needsDay() : n === 2 ? at({ ok: false, error: 'saldo_generation_change_unstated' }, 422) : at({ ok: true })));
  await userEvent.click(await screen.findByRole('radio', { name: 'Vereinbart (Soll)' }).catch(() => screen.getAllByRole('radio').find((r) => r.getAttribute('value') === 'soll')!));
  await save();
  await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Fortfahren' }));
  const dialog = await question();
  await userEvent.click(dialog.getByRole('radio', { name: 'Die bisherige Angabe war falsch' }));
  await userEvent.type(dialog.getByLabelText('Grund'), 'Falsch erfasst');
  await userEvent.click(dialog.getByRole('button', { name: 'Speichern' }));
  const branch = within(await screen.findByRole('dialog', { name: 'Was hat sich geändert?' }));
  expect(screen.queryByRole('dialog', { name: 'Ab wann gilt das?' })).toBeNull();
  await userEvent.click(branch.getAllByRole('radio')[1]!);
  await userEvent.click(branch.getByRole('button', { name: 'Speichern' }));
  await waitFor(() => expect(sent).toHaveLength(3));
  expect(sent[2]).toMatchObject({ timing: 'soll', methodCorrection: { reason: 'Falsch erfasst', validFrom: 'start' }, saldoCorrection: true });
  expect(new Set(sent.map((s) => s.idempotencyKey)).size).toBe(3);
});

it.each([
  ['the form', SALDO, () => pick('Effektiv')],
  ['the way back', { method: 'none', timing: 'soll', registered: false, saldoRates: [] }, async () => userEvent.click(await screen.findByRole('button', { name: 'MWST aktivieren' }))],
  ['the open question', { ...EFFEKTIV, registered: false, registrationOpen: true }, async () => userEvent.click(await screen.findByRole('button', { name: 'Nicht MWST-pflichtig' }))],
] as const)('a second refusal closes the question and is said, never asked again: %s', async (_, config, begin) => {
  const sent = show(config, (__, n) => (n === 1 ? needsDay() : at({ ok: false, error: 'vat_method_change_filed', ...DAYS }, 422)));
  await begin();
  await userEvent.click((await question()).getByRole('button', { name: 'Speichern' }));
  expect(await screen.findByText(/Dieser Tag liegt in einer Periode, die schon abgerechnet ist/)).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText('Gespeichert')).toBeNull();
  expect(sent).toHaveLength(2);
});

it('the same question a second time is said as a refusal, not asked in a circle', async () => {
  const sent = show(SALDO, () => needsDay());
  await pick('Effektiv');
  await userEvent.click((await question()).getByRole('button', { name: 'Speichern' }));
  expect(await screen.findByText(/^MWST ist schon gebucht/)).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(sent).toHaveLength(2);
});

it('«Abbrechen» sends nothing, and the next save asks anew for what the form says then', async () => {
  const sent = show(SALDO, () => needsDay());
  await pick('Effektiv');
  await userEvent.click((await question()).getByRole('button', { name: 'Abbrechen' }));
  expect(sent).toHaveLength(1);
  await userEvent.clear(screen.getByRole('textbox', { name: /MWST-N/ }));
  await userEvent.type(screen.getByRole('textbox', { name: /MWST-N/ }), 'CHE-987.654.321 MWST');
  await save();
  await question();
  expect(sent[1]).toMatchObject({ method: 'effektiv', vatNumber: 'CHE-987.654.321 MWST' });
});

// D1, MEDIUM: the panel does not read the page again, and only a `methodChange` moves the day it shows.
it('D1: a planned change that is taken back takes its day off the page', async () => {
  show({ ...SALDO, methodValidFrom: '2099-01-01' }, () => at({ ok: true, config: EFFEKTIV }));
  await screen.findByText('ab 01.01.2099');
  await pick('Effektiv');
  await screen.findByText('Gespeichert');
  expect(screen.queryByText('ab 01.01.2099')).toBeNull();
});

// D2, MEDIUM: the dialog stands inside the form of the panel, so Enter in «Grund» presses the «Speichern» behind it.
it('D2: Enter in the reason sends the answer or nothing, never the first save again', async () => {
  const sent = show(SALDO, (input) => (input.methodCorrection === undefined ? needsDay() : at({ ok: true })));
  await pick('Effektiv');
  const dialog = await question();
  await userEvent.click(dialog.getByRole('radio', { name: 'Die bisherige Angabe war falsch' }));
  await userEvent.type(dialog.getByLabelText('Grund'), 'Falsch erfasst{Enter}');
  await act(async () => void (await new Promise((r) => setTimeout(r, 80))));
  expect(sent.filter((s) => s.methodCorrection === undefined)).toHaveLength(1);
});

it('D2: Enter with a reason is the answer, and without one it is nothing', async () => {
  const sent = show(SALDO, (input) => (input.methodCorrection === undefined ? needsDay() : at({ ok: true, config: EFFEKTIV })));
  await pick('Effektiv');
  const dialog = await question();
  await userEvent.click(dialog.getByRole('radio', { name: 'Die bisherige Angabe war falsch' }));
  await userEvent.type(dialog.getByLabelText('Grund'), '{Enter}');
  expect(sent).toHaveLength(1);
  await userEvent.type(dialog.getByLabelText('Grund'), 'Falsch erfasst{Enter}');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(sent).toHaveLength(2);
  expect(sent[1]).toMatchObject({ methodCorrection: { reason: 'Falsch erfasst', validFrom: 'start' } });
});

it('D3: new rates beside a day are refused in words that say what to do, with no dialog left open', async () => {
  show(SALDO, (_, n) => (n === 1 ? needsDay() : at({ ok: false, error: 'invalid_input', field: 'methodChange' }, 422)));
  await pick('Effektiv');
  await userEvent.click((await question()).getByRole('button', { name: 'Speichern' }));
  expect(await screen.findByText(/Speichere zuerst den Wechsel mit den bisherigen Sätzen/)).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('D4: the reason takes no more than the engine keeps', async () => {
  show(SALDO, () => needsDay());
  await pick('Effektiv');
  const dialog = await question();
  await userEvent.click(dialog.getByRole('radio', { name: 'Die bisherige Angabe war falsch' }));
  expect(dialog.getByLabelText('Grund')).toHaveAttribute('maxlength', '200');
});

// Sixth look, 24.12.2026 (same critic file, «Sixth look»). `it.fails` is a finding that stands: with its repair it turns red, then drop `.fails`.

// E1, MEDIUM: over the engine the same refusal comes when only an Ertragskonto of a Tätigkeit moved and every rate is the one on record.
it('E1: Tätigkeiten beside a day are not called new rates', async () => {
  show(SALDO, (_, n) => (n === 1 ? needsDay() : at({ ok: false, error: 'invalid_input', field: 'methodChange', reason: 'Saldo is on record already and other rates or Tätigkeiten are a new approval' }, 422)));
  await pick('Effektiv');
  await userEvent.click((await question()).getByRole('button', { name: 'Speichern' }));
  expect(await screen.findByText(/Speichere zuerst den Wechsel/)).toHaveTextContent('Tätigkeiten');
});

it('Enter on the list of days opens it and picks a day, and sends nothing by itself', async () => {
  const sent = show(SALDO, (_, n) => (n === 1 ? needsDay() : at({ ok: true, config: { ...EFFEKTIV, methodValidFrom: '2026-01-01' } })));
  await pick('Effektiv');
  const dialog = await question();
  dialog.getByRole('combobox', { name: 'Gültig ab' }).focus();
  await userEvent.keyboard('{Enter}{ArrowDown}{Enter}');
  expect(dialog.getByRole('combobox', { name: 'Gültig ab' })).toHaveTextContent('01.01.2026');
  expect(sent).toHaveLength(1);
  await userEvent.click(dialog.getByRole('button', { name: 'Speichern' }));
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]!.methodChange).toEqual({ validFrom: '2026-01-01' });
});

it('the approval refused after the day: its dialog closes and the reason is said', async () => {
  const refusal = (n: number) => (n === 1 ? needsDay() : n === 2 ? at({ ok: false, error: 'saldo_generation_change_unstated' }, 422) : at({ ok: false, error: 'saldo_grant_out_of_order' }, 422));
  const sent = show(SALDO, (_, n) => refusal(n));
  await pick('Effektiv');
  const dialog = await question();
  await userEvent.click(dialog.getByRole('radio', { name: 'Die bisherige Angabe war falsch' }));
  await userEvent.type(dialog.getByLabelText('Grund'), 'Falsch erfasst{Enter}');
  const branch = within(await screen.findByRole('dialog', { name: 'Was hat sich geändert?' }));
  await userEvent.click(branch.getAllByRole('radio')[1]!);
  await userEvent.click(branch.getByRole('button', { name: 'Speichern' }));
  expect(await screen.findByText(/^Eine neue Bewilligung beginnt nach der bisherigen/)).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(sent).toHaveLength(3);
});

// E2, LOW, older than the diff: the dialog of the approval still stands inside the form.
it('E2: Enter in the day of a new approval never sends the first save again', async () => {
  const sent = show(SALDO, () => at({ ok: false, error: 'saldo_generation_change_unstated' }, 422));
  await screen.findByRole('radio', { name: 'Effektiv' });
  await save();
  const branch = within(await screen.findByRole('dialog', { name: 'Was hat sich geändert?' }));
  await userEvent.type(branch.getAllByRole('textbox')[0]!, '01.07.2026{Enter}');
  await act(async () => void (await new Promise((r) => setTimeout(r, 80))));
  expect(sent.filter((s) => s.saldoGrant === undefined)).toHaveLength(1);
});

// Seventh look, 24.12.2026 (same critic file, «Seventh look»): the dialog of the approval beside the form.
const askApproval = async (config: Input = SALDO, last: Input = { ok: false, error: 'saldo_grant_out_of_order' }) => {
  const sent = show(config, (_, n) => (n === 1 ? at({ ok: false, error: 'saldo_generation_change_unstated' }, 422) : at(last, last.ok === true ? 200 : 422)));
  await screen.findByRole('radio', { name: 'Effektiv' });
  await save();
  return { sent, branch: within(await screen.findByRole('dialog', { name: 'Was hat sich geändert?' })) };
};

it('the approval: a new one from a day, its Enter sends nothing, its button sends the day once', async () => {
  const { sent, branch } = await askApproval(SALDO, { ok: true, config: SALDO });
  expect(branch.getByRole('button', { name: 'Speichern' })).toBeDisabled();
  await userEvent.type(branch.getAllByRole('textbox')[0]!, '01.07.2026{Enter}');
  expect(sent).toHaveLength(1);
  await userEvent.dblClick(branch.getByRole('button', { name: 'Speichern' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(sent).toHaveLength(2);
  expect(without(sent[1]!)).toEqual({ ...without(sent[0]!), saldoGrant: { validFrom: '2026-07-01' } });
});

it('the approval: Enter on its focused button is the answer, once', async () => {
  const { sent, branch } = await askApproval(SALDO, { ok: true, config: SALDO });
  await userEvent.click(branch.getAllByRole('radio')[1]!);
  branch.getByRole('button', { name: 'Speichern' }).focus();
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(sent).toHaveLength(2));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(sent).toHaveLength(2);
  expect(without(sent[1]!)).toEqual({ ...without(sent[0]!), saldoCorrection: true });
});

it.each([
  ['Abbrechen', async () => userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Abbrechen' }))],
  ['Escape', async () => userEvent.keyboard('{Escape}')],
])('the approval: %s keeps what is typed and sends nothing', async (_, leave) => {
  const { sent, branch } = await askApproval();
  expect(branch.getByRole('button', { name: 'Speichern' }).closest('[aria-modal="true"]')!.contains(document.activeElement)).toBe(true);
  await leave();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(sent).toHaveLength(1);
  expect(screen.getByRole('textbox', { name: /MWST-N/ })).toHaveValue('CHE-123.456.788 MWST');
  expect(screen.getByRole('radio', { name: 'Saldosteuersatz' })).toBeChecked();
});

// Ninth look, 24.12.2026 (J2): what the dialog proposes in January is what it sends.
afterEach(() => vi.useRealTimers());
it.each([
  ['nothing of 2027 filed', { changeStarts: ['2026-01-01', '2027-01-01', '2028-01-01'], correctionStarts: ['start'] }, '01.01.2027', '2027-01-01'],
  ['a month of 2027 filed', { error: 'vat_method_change_undated', changeStarts: ['2028-01-01'], correctionStarts: [], filedMonths: ['2027-01'] }, '01.01.2028', '2028-01-01'],
])('in February 2027, %s: the day shown is the day sent', async (_, more, shown, validFrom) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2027-02-10T09:00:00.000Z'));
  const sent = show(SALDO, (_input, n) => (n === 1 ? needsDay(more) : at({ ok: true })));
  await pick('Effektiv');
  const dialog = await question();
  expect(dialog.getByRole('combobox', { name: 'Gültig ab' })).toHaveTextContent(shown);
  await userEvent.click(dialog.getByRole('button', { name: 'Speichern' }));
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]).toMatchObject({ methodChange: { validFrom } });
  expect(sent[1]).not.toHaveProperty('methodCorrection');
});
