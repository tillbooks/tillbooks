/**
 * Non-author critic, round 2, of «Eigene Felder» (head 382f5f6ee4). Report: docs/planning/critics/ui87-own-fields-critic-2.md.
 * `it.fails` is an open finding: make it `it` with the repair. Invented data only.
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
import Customization from './index';
import type { CountedField } from './fieldModel';
import de from './messages.de-CH.json';
import undoDe from '../../i18n/de-CH.json';

type Input = Record<string, unknown>;
type Handler = (input: Input) => RestResponse;

const ok = (data: Input = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } }) as RestResponse;
const text = de.customization;

const field = (over: Partial<CountedField> = {}): CountedField => ({
  fieldDefId: 'f_group',
  entityKind: 'contact',
  key: 'kundengruppe',
  labelI18n: { 'de-CH': 'Kundengruppe', en: 'Kundengruppe' },
  type: 'select',
  options: ['Grosskunde', 'Neukunde'],
  required: false,
  defaultValue: null,
  sort: 0,
  archived: false,
  draft: false,
  filled: 5,
  held: 5,
  optionCounts: { Grosskunde: 5, Neukunde: 0 },
  ...over,
});
const website = () => field({ fieldDefId: 'f_start', key: 'start', labelI18n: { 'de-CH': 'Startdatum', en: 'Start date' }, type: 'date', options: null, filled: 0, held: 0, optionCounts: undefined, sort: 1 });

const ALL = ['read_master_data', 'read_automations', 'manage_custom_fields', 'manage_saved_views', 'manage_settings', 'manage_master_data'];

interface World {
  fields?: CountedField[];
  capabilities?: string[];
  kinds?: string[];
  prefs?: Record<string, string>;
  override?: Record<string, Handler>;
}

/** The engine's verbs of this page, over a list in memory. */
function engine({ fields = [field(), website()], capabilities = ALL, kinds = ['contact', 'item', 'document', 'project', 'journal_entry', 'lot'], override = {} }: World) {
  const calls: { verb: string; input: Input }[] = [];
  const rows = [...fields];
  const at = (id: unknown) => rows.findIndex((f) => f.fieldDefId === id);
  const set = (id: unknown, next: Partial<CountedField>) => {
    rows[at(id)] = { ...rows[at(id)]!, ...next };
    return rows[at(id)]!;
  };
  const verbs: Record<string, Handler> = {
    whoami: () => ok({ actor: 'studio', role: 'custom', isMember: true, provisioned: true, capabilities }),
    settings_get: () => ok({ setting: { key: 'customization.field_label_en', value: 'from_german' } }),
    list_members: () => ok({ members: [] }),
    list_field_kinds: () =>
      ok({
        kinds: kinds.map((entityKind) => {
          const of = rows.filter((f) => f.entityKind === entityKind);
          return { entityKind, fields: of.filter((f) => !f.archived && !f.draft).length, drafts: of.filter((f) => f.draft && !f.archived).length, archived: of.filter((f) => f.archived).length };
        }),
      }),
    list_field_defs: (i) => ok({ entityKind: i['entityKind'], records: 12, fieldDefs: rows.filter((f) => f.entityKind === i['entityKind']) }),
    list_saved_views: () => ok({ entityKind: 'contact', savedViews: [VIEW()] }),
    define_field: (i) => {
      const made = field({ fieldDefId: `f_${rows.length}`, entityKind: String(i['entityKind']), key: 'made', labelI18n: { en: (i['labelI18n'] as Record<string, string>)['de-CH']!, ...(i['labelI18n'] as Record<string, string>) }, type: String(i['type']), options: (i['options'] as string[]) ?? null, filled: 0, held: 0, optionCounts: {}, sort: 9 });
      rows.push(made);
      return ok({ fieldDef: made, created: true });
    },
    update_field: (i) => {
      const was = rows[at(i['fieldDefId'])]!;
      const before: Input = {};
      const next: Partial<CountedField> = {};
      if (i['labelI18n'] !== undefined) {
        before['labelI18n'] = was.labelI18n;
        next.labelI18n = { ...was.labelI18n, ...(i['labelI18n'] as Record<string, string>) };
      }
      if (i['required'] !== undefined) {
        before['required'] = was.required;
        next.required = i['required'] as boolean;
      }
      if (i['type'] !== undefined) {
        before['type'] = was.type;
        next.type = String(i['type']);
      }
      const add = (i['addOptions'] as string[]) ?? [];
      const drop = (i['dropOptions'] as string[]) ?? [];
      if (add.length + drop.length > 0) {
        before['addOptions'] = drop;
        before['dropOptions'] = add;
        next.options = [...(was.options ?? []), ...add].filter((o) => !drop.includes(o));
        next.retiredOptions = [...(was.retiredOptions ?? []), ...drop.filter((o) => (was.optionCounts?.[o] ?? 0) > 0)].filter((o) => !add.includes(o));
      }
      return ok({ fieldDef: set(i['fieldDefId'], next), changed: true, before });
    },
    archive_field: (i) => ok({ fieldDef: set(i['fieldDefId'], { archived: true }), archived: true, referencingViews: 0 }),
    restore_field: (i) => ok({ fieldDef: set(i['fieldDefId'], { archived: false }), restored: true }),
    confirm_field: (i) => ok({ fieldDef: set(i['fieldDefId'], { draft: false }), confirmed: true }),
    config_history: () =>
      ok({
        changes: [
          { id: 'c2', op: 'update', before: { labelI18n: { 'de-CH': 'Gruppe' }, type: 'select', options: ['Grosskunde'], required: false }, after: { labelI18n: { 'de-CH': 'Kundengruppe' }, type: 'select', options: ['Grosskunde', 'Neukunde'], required: false }, actor: 'studio', seat: 'studio', at: '2026-11-03T12:00:00.000Z' },
          { id: 'c1', op: 'create', before: null, after: { labelI18n: { 'de-CH': 'Gruppe' } }, actor: 'agent', seat: 'agent', at: '2026-11-02T12:00:00.000Z' },
        ],
      }),
    ...override,
  };
  const transport: Transport = async (verb, input) => {
    calls.push({ verb, input: input as Input });
    return verbs[verb]?.(input as Input) ?? ({ status: 404, body: { ok: false, error: 'unknown_action' } } as RestResponse);
  };
  return { transport, calls, rows, sent: (verb: string) => calls.filter((c) => c.verb === verb).map((c) => c.input) };
}

const VIEW = (over: Input = {}) => ({ viewId: 'view_1', entityKind: 'contact', name: 'Grosskunden', shared: false, ownerActor: 'studio', filters: {}, sort: [], columns: [], layout: 'table', isDefault: false, ...over });

function mount(world: World = {}, { path = '/customization', workspaceId = 'ws_test' as string | null, transport }: { path?: string; workspaceId?: string | null; transport?: Transport } = {}) {
  const e = engine(world);
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [key, value] of Object.entries(world.prefs ?? {})) store.seed(key, value);
  const view = render(
    <TillClientProvider client={new TillClient(transport ?? e.transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          <CapabilitiesProvider>
            <PrefsProvider store={store}>
              <MemoryRouter initialEntries={[path]}>
                <Customization />
              </MemoryRouter>
            </PrefsProvider>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { ...e, ...view };
}

const rowOf = async (name: string) => (await screen.findByRole('cell', { name: new RegExp(`^${name}`) })).closest('tr')!;
const openRow = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
  await user.click(await rowOf(name));
  return (await screen.findByRole('textbox', { name: text.fields.colLabel })) as HTMLInputElement;
};
const undo = undoDe as unknown as { undoToast: { undo: string } };

const LAGER = () => field({ fieldDefId: 'f_item', entityKind: 'item', key: 'lager', labelI18n: { 'de-CH': 'Lagerklasse', en: 'Lagerklasse' } });
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 300))));

describe('M2: a write that ends after the tab changed', () => {
  it('a name typed, then a click on the next tab: that tab shows its fields', async () => {
    const user = userEvent.setup();
    const { sent } = mount({ fields: [field(), website(), LAGER()] });
    const name = await openRow(user, 'Kundengruppe');
    await user.clear(name);
    await user.type(name, 'Segment');
    // Leaving the field stores it, and the click opens the other kind.
    await user.click(screen.getByRole('tab', { name: /Artikel/ }));
    await waitFor(() => expect(sent('update_field')).toHaveLength(1));
    await settle();
    expect(screen.getByRole('tab', { name: /Artikel/, selected: true })).toBeInTheDocument();
    expect(screen.queryByRole('cell', { name: /^Lagerklasse/ }), sent('list_field_defs').map((i) => i['entityKind']).join()).not.toBeNull();
  });

  it('«Rückgängig» pressed on another kind leaves that kind readable', async () => {
    const user = userEvent.setup();
    const { sent } = mount({ fields: [field(), website(), LAGER()] });
    const name = await openRow(user, 'Kundengruppe');
    await user.clear(name);
    await user.type(name, 'Segment{Enter}');
    await screen.findByRole('button', { name: undo.undoToast.undo });
    await user.click(screen.getByRole('tab', { name: /Artikel/ }));
    await rowOf('Lagerklasse');
    await user.click(screen.getByRole('button', { name: undo.undoToast.undo }));
    await waitFor(() => expect(sent('update_field')).toHaveLength(2));
    await settle();
    expect(screen.queryByRole('cell', { name: /^Lagerklasse/ }), sent('list_field_defs').map((i) => i['entityKind']).join()).not.toBeNull();
  });

  it('control: the tab alone shows its fields', async () => {
    const user = userEvent.setup();
    mount({ fields: [field(), website(), LAGER()] });
    await rowOf('Kundengruppe');
    await user.click(screen.getByRole('tab', { name: /Artikel/ }));
    await rowOf('Lagerklasse');
  });
});

describe('L4: a missing right is said', () => {
  it.fails('a reader who may not change fields finds the act with its padlock (S29)', async () => {
    mount({ capabilities: ['read_master_data'] });
    await rowOf('Kundengruppe');
    expect(screen.getByRole('button', { name: new RegExp(text.fields.create) })).toBeInTheDocument();
  });

  it.fails('numbers that are withheld name the missing right instead of an empty column', async () => {
    const quiet = field({ filled: undefined, held: undefined, optionCounts: undefined });
    mount({ override: { list_field_defs: () => ok({ entityKind: 'contact', fieldDefs: [quiet], withheld: { fields: ['records', 'filled', 'held', 'optionCounts'], capability: 'hr.manage' } }) } });
    const cells = [...(await rowOf('Kundengruppe')).querySelectorAll('td')];
    expect(cells.some((cell) => cell.querySelector('.lock-glyph, [aria-label*="Recht"], [title*="Recht"]') !== null)).toBe(true);
  });
});
