/**
 * C00 US-C00.40: the template of every new customer in the settings: chosen by name, never shown as «Keine» while one is set.
 * Synthetic data only.
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { ContactTemplateName, DefaultContactTemplate } from './DefaultContactTemplate';

const LIST = { status: 200, body: { ok: true, templates: [{ id: 't1', name: 'Grosskunde' }, { id: 't2', name: 'Laden' }] } } as RestResponse;
const REFUSED = { status: 403, body: { ok: false, error: 'permission_denied' } } as RestResponse;

function show(value: string, answer: RestResponse = LIST) {
  const chosen = vi.fn();
  const transport: Transport = async () => answer;
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <DefaultContactTemplate value={value} label="Vorlage" disabled={false} onChange={chosen} />
          <p data-testid="words"><ContactTemplateName id="t1" /> · <ContactTemplateName id="" /> · <ContactTemplateName id="weg" /></p>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return chosen;
}
const box = () => screen.getByRole('combobox', { name: 'Vorlage' });

describe('DefaultContactTemplate', () => {
  it('names the one that is set, and a choice is the id of another one or nothing', async () => {
    const chosen = show('t1');
    await waitFor(() => expect(box()).toHaveTextContent('Grosskunde'));
    await userEvent.click(box());
    await userEvent.click(await screen.findByRole('option', { name: 'Laden' }));
    await userEvent.click(box());
    await userEvent.click(await screen.findByRole('option', { name: 'Keine' }));
    expect(chosen.mock.calls).toEqual([['t2'], ['']]);
    expect(screen.getByTestId('words')).toHaveTextContent('Grosskunde · Keine · Gelöschte Vorlage');
  });

  it('one that is gone, or a list that cannot be read, never reads as «Keine»', async () => {
    show('weg');
    await waitFor(() => expect(box()).toHaveTextContent('Gelöschte Vorlage'));
  });

  it('a list that cannot be read offers no choice', async () => {
    show('t1', REFUSED);
    await new Promise((r) => setTimeout(r, 20));
    expect(box()).not.toHaveTextContent('Keine');
    expect(box()).toBeDisabled();
  });
});
