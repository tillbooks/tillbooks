/**
 * C00 US-C00.40: the template every new customer takes fills the new contact's form where the person has not touched it, and
 * what stands in the form is what is sent. «Vorlage» is the form's first field once a template exists (owner's pick of 24.12.2026). Synthetic data only.
 */
import { describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { ContactEditor } from './ContactEditor';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } }) as RestResponse;
const GROSS = { id: 't1', name: 'Grosskunde', isDefault: false, values: { defaultCurrency: 'EUR', paymentTermsDays: 30, paymentTermsRule: 'month_end_days', lang: 'fr-CH' } };
const LADEN = { id: 't2', name: 'Laden', isDefault: false, values: { kind: 'person', paymentTermsDays: 0 } };

function open(templates: RestResponse | Promise<RestResponse>) {
  const create = vi.fn((input: Record<string, unknown>) => {
    void input;
    return ok({ contact: { id: 'k1' } });
  });
  const transport: Transport = async (action, input) => (action === 'contact_templates' ? templates : action === 'create_contact' ? create(input) : ok());
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <ContactEditor mode="create" workspaceId="ws_test" baseCurrency="CHF" workspaceTermsDays={30} onClose={() => undefined} onSaved={() => undefined} />
      </I18nProvider>
    </TillClientProvider>,
  );
  return create;
}
const box = (name: string) => screen.getByRole('combobox', { name });
async function pick(name: string, option: string) {
  await userEvent.click(box(name));
  await userEvent.click(await screen.findByRole('option', { name: option }));
}
async function save(create: ReturnType<typeof open>) {
  await userEvent.type(screen.getByLabelText('Name'), 'Neu AG');
  await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
  await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  const { workspaceId: _w, idempotencyKey: _k, ...sent } = create.mock.calls[0]?.[0] ?? {};
  return sent;
}
const days = () => screen.getByLabelText('Zahlungsfrist');

describe('the template of every new customer in the new contact form', () => {
  it('without a template the call is what it was, and one that is not the default changes nothing', async () => {
    const plain = { partyRole: 'customer', kind: 'company', companyContactId: null, name: 'Neu AG', defaultCurrency: 'CHF' };
    expect(await save(open(ok({ templates: [] })))).toEqual(plain);
    cleanup();
    expect(await save(open(ok({ templates: [GROSS, LADEN] })))).toEqual(plain);
  });

  it('a read that fails leaves the form usable, and no default it could not show is applied', async () => {
    const create = open({ status: 403, body: { ok: false, error: 'permission_denied' } } as RestResponse);
    expect(await save(create)).toMatchObject({ templateId: null });
  });

  it('fills the fields, marks them; what the person types stays', async () => {
    const create = open(ok({ templates: [{ ...GROSS, isDefault: true }] }));
    await waitFor(() => expect(days()).toHaveValue('30 Tage ab Monatsende'));
    expect(box('Währung')).toHaveTextContent('EUR');
    expect(box('Vorlage')).toHaveTextContent('Grosskunde');
    expect(box('Sprache')).toHaveTextContent('Französisch');
    // Currency, terms and language come from it and say so; the kind is the form's own.
    expect(screen.getAllByRole('img', { name: 'Aus Vorlage' })).toHaveLength(3);
    await userEvent.clear(days());
    await userEvent.type(days(), '45');
    await pick('Rolle', 'Lieferant');
    expect(box('Währung')).toHaveTextContent('CHF');
    await pick('Rolle', 'Kunde');
    expect(days()).toHaveValue('45 Tage');
    expect(await save(create)).toMatchObject({ templateId: 't1', kind: 'company', defaultCurrency: 'EUR', paymentTermsDays: 45, lang: 'fr-CH' });
  });

  it('without a template the form has no «Vorlage»; with one that is not the default it stands on «Keine»', async () => {
    open(ok({ templates: [] }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Speichern' })).toBeEnabled());
    expect(screen.queryByRole('combobox', { name: 'Vorlage' })).toBeNull();
    cleanup();
    open(ok({ templates: [GROSS] }));
    expect(await screen.findByRole('combobox', { name: 'Vorlage' })).toHaveTextContent('Keine');
  });

  it('another one picked fills what the person has not answered, and «Keine» takes it back', async () => {
    const create = open(ok({ templates: [{ ...GROSS, isDefault: true }, { ...LADEN, values: { ...LADEN.values, segments: ['Laden'] } }] }));
    await waitFor(() => expect(days()).toHaveValue('30 Tage ab Monatsende'));
    await pick('Sprache', 'Italienisch');
    await pick('Vorlage', 'Laden');
    await waitFor(() => expect(days()).toHaveValue('sofort'));
    expect(box('Art')).toHaveTextContent('Person');
    expect(box('Segment')).toHaveTextContent('Laden');
    expect(box('Währung')).toHaveTextContent('CHF');
    expect(box('Sprache')).toHaveTextContent('Italienisch');
    await pick('Vorlage', 'Keine');
    await waitFor(() => expect(days()).toHaveValue(''));
    expect(box('Segment')).toHaveTextContent('Keines');
    const sent = await save(create);
    expect(sent).toMatchObject({ templateId: null, kind: 'company', lang: 'it-CH' });
    expect(sent.paymentTermsDays ?? null).toBeNull();
    expect(sent.segments).toBeUndefined();
  });

  it('a segment the person takes out with «Keines» is sent as none; the language has no «Keine»', async () => {
    const create = open(ok({ templates: [{ ...GROSS, isDefault: true, values: { ...GROSS.values, segments: ['Gastro', 'Hotel'] } }] }));
    await waitFor(() => expect(box('Segment')).toHaveTextContent('Gastro, Hotel'));
    await userEvent.click(box('Sprache'));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Deutsch', 'Französisch', 'Italienisch', 'Englisch']);
    await userEvent.keyboard('{Escape}');
    await pick('Segment', 'Keines');
    expect(await save(create)).toMatchObject({ segments: [] });
  });

  it('days the person empties are sent as none of its own', async () => {
    const create = open(ok({ templates: [{ ...GROSS, isDefault: true }] }));
    await waitFor(() => expect(days()).toHaveValue('30 Tage ab Monatsende'));
    await userEvent.clear(days());
    expect(await save(create)).toMatchObject({ templateId: 't1', paymentTermsDays: null });
  });

  it('it stands for a customer and not for a supplier', async () => {
    const create = open(ok({ templates: [{ ...GROSS, isDefault: true }] }));
    await waitFor(() => expect(days()).toHaveValue('30 Tage ab Monatsende'));
    await pick('Rolle', 'Lieferant');
    expect(days()).toHaveValue('');
    const sent = await save(create);
    expect(sent).toMatchObject({ partyRole: 'vendor', defaultCurrency: 'CHF' });
    expect(sent).not.toHaveProperty('templateId');
  });
});

describe('a new contact found again', () => {
  it('keeps what the person answered and takes the rest from the template that holds now', async () => {
    const first = open(ok({ templates: [{ ...GROSS, isDefault: true }] }));
    await waitFor(() => expect(days()).toHaveValue('30 Tage ab Monatsende'));
    await pick('Währung', 'USD');
    await userEvent.type(screen.getByLabelText('Name'), 'Halb AG');
    expect(first).not.toHaveBeenCalled();
    cleanup();

    const second = open(ok({ templates: [GROSS, { ...LADEN, isDefault: true }] }));
    await waitFor(() => expect(days()).toHaveValue('sofort'));
    expect(screen.getByLabelText('Name')).toHaveValue('Halb AG');
    expect(box('Währung')).toHaveTextContent('USD');
    expect(await save(second)).toMatchObject({ templateId: 't2', kind: 'person', defaultCurrency: 'USD', paymentTermsDays: 0 });
  });

  it('the default that arrives after the first letter still fills the form', async () => {
    let answer: (r: RestResponse) => void = () => undefined;
    const create = open(new Promise<RestResponse>((r) => { answer = r; }));
    await userEvent.type(screen.getByLabelText('Name'), 'Alt und ');
    answer(ok({ templates: [{ ...GROSS, isDefault: true }] }));
    await waitFor(() => expect(box('Währung')).toHaveTextContent('EUR'));
    expect(await save(create)).toMatchObject({ templateId: 't1', defaultCurrency: 'EUR', paymentTermsDays: 30, paymentTermsRule: 'month_end_days' });
  });
});
