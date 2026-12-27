/**
 * Non-author critic, round 3, of «Eigene Felder» (head 1451d4e350). Report: docs/planning/critics/ui87-own-fields-critic-3.md.
 * Its open finding (L2) is repaired; all hold. Invented data only.
 */
import { describe, expect, it } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { itemOf, ownFieldWords, subjectOf } from '../Agent/vorschlagView';
import Customization from './index';
import de from './messages.de-CH.json';

type Input = Record<string, unknown>;
const ok = (data: Input = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } }) as RestResponse;
const denied = { status: 403, body: { ok: false, error: 'permission_denied' } } as RestResponse;
const NAMES: Record<string, string> = { contact: 'Kundengruppe', item: 'Lagerklasse' };
const field = (entityKind: string) => ({
  fieldDefId: `f_${entityKind}`, entityKind, key: entityKind, labelI18n: { 'de-CH': NAMES[entityKind], en: NAMES[entityKind] }, type: 'text', options: null,
  required: false, defaultValue: null, sort: 0, archived: false, draft: false, filled: 0, held: 0,
});

/** The page, whose reads of the fields wait in `held` while `gate.on`, and are refused for `gate.deny`. */
function mount() {
  const gate: { on: boolean; deny?: string } = { on: false };
  const held: (() => void)[] = [];
  const transport: Transport = async (verb, raw) => {
    const kind = String((raw as Input)['entityKind']);
    if (verb === 'whoami') return ok({ actor: 'studio', role: 'custom', isMember: true, provisioned: true, capabilities: ['read_master_data', 'manage_custom_fields'] });
    if (verb === 'list_field_kinds') return ok({ kinds: ['contact', 'item'].map((entityKind) => ({ entityKind, fields: 1, drafts: 0, archived: 0 })) });
    if (verb !== 'list_field_defs') return ok();
    const answer = gate.deny === kind ? denied : ok({ entityKind: kind, records: 3, fieldDefs: [field(kind)] });
    if (gate.on) await new Promise<void>((go) => held.push(go));
    return answer;
  };
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <PrefsProvider store={new PrefsStore(null, null, { useCache: false })}>
              <MemoryRouter initialEntries={['/customization']}>
                <Customization />
              </MemoryRouter>
            </PrefsProvider>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  const free = (n: number) =>
    act(async () => {
      held[n]!();
      await new Promise((r) => setTimeout(r, 30));
    });
  return { gate, held, free };
}
const shows = (kind: string) => screen.findByRole('cell', { name: new RegExp(`^${NAMES[kind]}`) });
const tab = (name: RegExp) => screen.getByRole('tab', { name });

describe('control: a read that ends after another kind was opened', () => {
  it('A, B, A: whatever the order of the answers, the open kind is shown', async () => {
    const user = userEvent.setup();
    const { gate, held, free } = mount();
    await shows('contact');
    gate.on = true;
    await user.click(tab(/Artikel/));
    await user.click(tab(/Kontakt/));
    await user.click(tab(/Artikel/));
    await waitFor(() => expect(held).toHaveLength(3));
    for (const n of [2, 0, 1]) await free(n);
    await shows('item');
  });

  it('a late refusal of the kind that was left is not said, and one of the open kind is', async () => {
    const user = userEvent.setup();
    const { gate, held, free } = mount();
    await user.click(await screen.findByRole('tab', { name: /Artikel/ }));
    await shows('item');
    Object.assign(gate, { on: true, deny: 'contact' });
    await user.click(tab(/Kontakt/));
    await user.click(tab(/Artikel/));
    await waitFor(() => expect(held).toHaveLength(2));
    await free(1);
    await free(0);
    await shows('item');
    await user.click(tab(/Kontakt/));
    await waitFor(() => expect(held).toHaveLength(3));
    await free(2);
    expect(document.body.textContent).toContain(de.customization.noRight);
  });
});

describe('L2 of round 3: the card of a new field the engine would refuse', () => {
  it('still says which field is proposed, and no change', () => {
    const row = {
      actionId: 'a1', actionTool: 'define_field', fieldChange: { entityKind: 'contact', before: null, after: null },
      payload: { entityKind: 'contact', labelI18n: { 'de-CH': 'Messe' }, type: 'select', options: ['Halle 1'] },
    };
    const item = itemOf(row as unknown as Parameters<typeof itemOf>[0], row);
    expect(subjectOf((key: string) => key, 'de-CH', item)).toContain('Messe');
    // It names the field and promises no change: the engine would refuse it.
    expect(ownFieldWords((key: string) => key, item.fieldChange!)).toBeNull();
  });
});
