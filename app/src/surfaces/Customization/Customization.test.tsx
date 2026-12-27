/**
 * «Eigene Felder» over a small engine in memory: what a person does on the page is what is stored, and every act has its
 * way back.
 *
 * `useCapabilities()` FAILS OPEN by design (`src/lib/capabilities.ts`), so every claim about a right mounts the real
 * `CapabilitiesProvider`. Copy is asserted through the catalogue, never as a second copy typed here.
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { neverSettles, watchReads } from '../../test-transport';
import Customization from './index';
import type { CountedField } from './fieldModel';
import de from './messages.de-CH.json';
import undoDe from '../../i18n/de-CH.json';

type Input = Record<string, unknown>;
type Handler = (input: Input) => RestResponse;

const ok = (data: Input = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } }) as RestResponse;
const no = (error: string, extra: Input = {}): RestResponse => ({ status: 422, body: { ok: false, error, ...extra } }) as RestResponse;
const text = de.customization;
const fill = (template: string, params: Record<string, string | number>): string => Object.entries(params).reduce((s, [k, v]) => s.replace(`{${k}}`, String(v)), template);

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
const proposal = () => field({ fieldDefId: 'f_slot', key: 'slot', labelI18n: { 'de-CH': 'Lieferfenster', en: 'Lieferfenster' }, type: 'text', options: null, filled: 0, held: 0, optionCounts: undefined, draft: true, sort: 2 });
const old = () => field({ fieldDefId: 'f_old', key: 'alt', labelI18n: { 'de-CH': 'Faxkunde', en: 'Faxkunde' }, type: 'bool', options: null, filled: 3, held: 3, optionCounts: undefined, archived: true, sort: 3 });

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
const startNew = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole('button', { name: text.fields.create }));
  return screen.getByRole('textbox', { name: text.name.new });
};

describe('what the page shows', () => {
  it('waits with a skeleton while the first read runs', async () => {
    const reads = watchReads(neverSettles);
    mount({}, { transport: reads });
    await reads.started('list_field_kinds');
    expect(screen.getAllByRole('status').some((node) => node.getAttribute('aria-busy') === 'true')).toBe(true);
  });

  it('shows one line per field: its type, its values, whether it is required and who has a value', async () => {
    mount({ fields: [field({ required: true }), website(), old()] });
    const row = within(await rowOf('Kundengruppe'));
    expect(row.getByText(text.fields.type.select)).toBeInTheDocument();
    expect(row.getByText('Grosskunde, Neukunde')).toBeInTheDocument();
    expect(row.getByText(text.fields.required)).toBeInTheDocument();
    expect(row.getByText('5 von 12')).toBeInTheDocument();
    expect(screen.queryByText('Faxkunde')).toBeNull();
    expect(screen.queryByText('kundengruppe')).toBeNull();
  });

  it('asks for proposals, archived fields and counts, which is the only way they can appear', async () => {
    const { sent } = mount();
    await rowOf('Kundengruppe');
    expect(sent('list_field_defs')[0]).toMatchObject({ entityKind: 'contact', includeArchived: true, includeDrafts: true, withCounts: true });
  });

  it('says a refused read and reads again', async () => {
    const user = userEvent.setup();
    let first = true;
    mount({
      override: {
        list_field_defs: () => {
          if (!first) return ok({ entityKind: 'contact', records: 1, fieldDefs: [field()] });
          first = false;
          return no('store_busy');
        },
      },
    });
    await user.click(within(await screen.findByRole('alert')).getByRole('button'));
    await rowOf('Kundengruppe');
  });

  it('a list refused for a missing right is the padlock, not an error', async () => {
    mount({ override: { list_field_defs: () => no('permission_denied') } });
    expect(await screen.findByRole('note')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('still shows the fields when the counts per kind could not be read', async () => {
    mount({ override: { list_field_kinds: () => no('store_busy') } });
    await rowOf('Kundengruppe');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the padlock page to a person who may read no kind of record', async () => {
    mount({ kinds: [] });
    expect(await screen.findByText(text.noRight)).toBeInTheDocument();
    expect(screen.queryByRole('tablist')).toBeNull();
  });

  it('asks for a company when none is open', async () => {
    mount({}, { workspaceId: null });
    expect(await screen.findByText(text.noWorkspaceHint)).toBeInTheDocument();
  });

  it('starts a first field from the empty list', async () => {
    const user = userEvent.setup();
    mount({ fields: [] });
    const empty = (await screen.findByText(fill(text.fields.empty, { on: 'Kontakten' }))).closest('div')!;
    await user.click(within(empty.parentElement!).getAllByRole('button', { name: text.fields.create })[0]!);
    expect(await screen.findByRole('textbox', { name: text.name.new })).toHaveFocus();
  });
});

describe('the kinds of record', () => {
  it('has the four usual ones as tabs, the others in a menu that can be searched', async () => {
    const user = userEvent.setup();
    const { sent } = mount();
    await rowOf('Kundengruppe');
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Kontakte 2', 'Artikel', 'Belege', 'Projekte', text.views.title]);
    await user.click(screen.getByRole('button', { name: new RegExp(text.further.label) }));
    await user.type(screen.getByRole('combobox', { name: text.further.search }), 'buchung');
    await user.click(await screen.findByRole('option', { name: /Buchungen/ }));
    await waitFor(() => expect(sent('list_field_defs').map((i) => i['entityKind'])).toContain('journal_entry'));
    expect(await screen.findByRole('tab', { name: /Buchungen/, selected: true })).toBeInTheDocument();
  });

  it('opens the kind a link names', async () => {
    const { sent } = mount({}, { path: '/customization?tab=item' });
    expect(await screen.findByRole('tab', { name: /Artikel/, selected: true })).toBeInTheDocument();
    await waitFor(() => expect(sent('list_field_defs')[0]).toMatchObject({ entityKind: 'item' }));
  });
});

describe('a new field', () => {
  it('needs a name, its values and Enter: no key and no English name is asked for', async () => {
    const user = userEvent.setup();
    const { sent } = mount({ fields: [website()] });
    const name = await startNew(user);
    expect(name).toHaveFocus();
    await user.type(name, 'Kundengruppe');
    expect(screen.getByRole('combobox', { name: text.fields.typeLabel })).toHaveTextContent(text.fields.type.select);
    expect(screen.queryByRole('textbox', { name: text.fields.key })).toBeNull();
    // A choice without a value is no field: Enter leads to the values.
    await user.keyboard('{Enter}');
    expect(sent('define_field')).toHaveLength(0);
    expect(screen.getByRole('textbox', { name: text.values.typed })).toHaveFocus();
    await user.keyboard('Gross, Mittel, Klein{Enter}');
    await waitFor(() => expect(sent('define_field')).toHaveLength(1));
    const input = sent('define_field')[0]!;
    expect(input).toMatchObject({ entityKind: 'contact', labelI18n: { 'de-CH': 'Kundengruppe' }, type: 'select', sort: 2, options: ['Gross', 'Mittel', 'Klein'] });
    expect(input).not.toHaveProperty('key');
    // The line only adds: the engine refuses a key somebody took meanwhile instead of writing over it.
    expect(input['newField']).toBe(true);
    expect(typeof input['idempotencyKey']).toBe('string');
    // The new row is open with the next value ready to type, and the act can be taken back.
    await waitFor(() => expect(screen.getByRole('textbox', { name: text.values.add })).toHaveFocus());
    expect(screen.getByText(fill(text.said.added, { name: 'Kundengruppe', records: '12 Kontakten' }))).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: undo.undoToast.undo }));
    await waitFor(() => expect(sent('archive_field')).toHaveLength(1));
  });

  it('says a taken name while it is typed and leads to the field that has it', async () => {
    const user = userEvent.setup();
    const { sent } = mount();
    const name = await startNew(user);
    await user.type(name, 'kundenGRUPPE');
    expect(screen.getByText(fill(text.name.taken, { name: 'Kundengruppe' }))).toBeInTheDocument();
    expect(name).toHaveAttribute('aria-invalid', 'true');
    await user.keyboard('{Enter}');
    expect(sent('define_field')).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: text.fields.open }));
    expect(await screen.findByRole('textbox', { name: text.fields.colLabel })).toHaveValue('Kundengruppe');
  });

  it('brings an archived field back instead of making a second one', async () => {
    const user = userEvent.setup();
    const { sent } = mount({ fields: [field(), old()] });
    await user.type(await startNew(user), 'Faxkunde');
    expect(screen.getByText(fill(text.name.archived, { name: 'Faxkunde' }))).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: text.fields.restore }));
    await waitFor(() => expect(sent('restore_field')[0]).toMatchObject({ fieldDefId: 'f_old' }));
    expect(await screen.findByRole('textbox', { name: text.fields.colLabel })).toHaveValue('Faxkunde');
  });

  it('says a name TILL has itself, and what the engine refuses, at the field', async () => {
    const user = userEvent.setup();
    mount({ override: { define_field: () => no('field_name_taken', { fieldDefId: 'f_group', labelI18n: { 'de-CH': 'Kundengruppe' }, archived: false, draft: false }) } });
    const name = await startNew(user);
    await user.type(name, 'Zahlungsfrist');
    expect(screen.getByText(fill(text.name.shipped, { name: 'Zahlungsfrist' }))).toBeInTheDocument();
    await user.clear(name);
    await user.type(name, 'Lieferantennummer{Enter}');
    expect(await screen.findByText(fill(text.name.taken, { name: 'Kundengruppe' }))).toBeInTheDocument();
    expect(name).toHaveValue('Lieferantennummer');
  });

  it('asks for the English name and the key when the person wants all of it, and never changes the field that has the key', async () => {
    const user = userEvent.setup();
    const { sent } = mount({ prefs: { 'customization.field_create': 'all' } });
    await user.type(await startNew(user), 'Lieferantennummer');
    await user.type(screen.getByRole('textbox', { name: text.fields.labelEn }), 'Supplier number');
    const key = screen.getByRole('textbox', { name: text.fields.key });
    await user.type(key, 'start{Enter}');
    expect(screen.getByText(fill(text.name.taken, { name: 'Startdatum' }))).toBeInTheDocument();
    expect(sent('define_field')).toHaveLength(0);
    await user.type(key, '_nr{Enter}');
    await waitFor(() => expect(sent('define_field')[0]).toMatchObject({ key: 'start_nr', labelI18n: { 'de-CH': 'Lieferantennummer', en: 'Supplier number' } }));
  });

  it('says an English name another field has, and a key the engine found taken meanwhile', async () => {
    const user = userEvent.setup();
    const { sent } = mount({ prefs: { 'customization.field_create': 'all' }, override: { define_field: () => no('field_key_taken', { fieldDefId: 'f_new', key: 'beginn', labelI18n: { 'de-CH': 'Neuer Beginn' }, archived: false, draft: false }) } });
    await user.type(await startNew(user), 'Beginn');
    const english = screen.getByRole('textbox', { name: text.fields.labelEn });
    await user.type(english, 'start  DATE{Enter}');
    expect(screen.getByText(fill(text.name.taken, { name: 'Startdatum' }))).toBeInTheDocument();
    expect(english).toHaveFocus();
    expect(sent('define_field')).toHaveLength(0);
    await user.type(english, ' of the contract');
    await user.type(screen.getByRole('textbox', { name: text.fields.key }), 'beginn{Enter}');
    expect(await screen.findByText(fill(text.name.taken, { name: 'Neuer Beginn' }))).toBeInTheDocument();
  });

  it('goes away with Escape', async () => {
    const user = userEvent.setup();
    mount();
    await user.type(await startNew(user), 'Halb');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('textbox', { name: text.name.new })).toBeNull();
    expect(screen.getByRole('button', { name: text.fields.create })).toHaveFocus();
  });
});

describe('an open field', () => {
  it('stores a new name on Enter and takes it back whole', async () => {
    const user = userEvent.setup();
    const { sent, rows } = mount();
    const name = await openRow(user, 'Kundengruppe');
    await user.clear(name);
    await user.type(name, 'Segment{Enter}');
    await waitFor(() => expect(sent('update_field')).toHaveLength(1));
    expect(sent('update_field')[0]).toMatchObject({ fieldDefId: 'f_group', labelI18n: { 'de-CH': 'Segment' } });
    await screen.findByRole('cell', { name: /^Segment/ });
    expect(screen.getByRole('textbox', { name: text.fields.colLabel })).toHaveFocus();
    await user.click(await screen.findByRole('button', { name: undo.undoToast.undo }));
    await waitFor(() => expect(rows.find((f) => f.fieldDefId === 'f_group')!.labelI18n['de-CH']).toBe('Kundengruppe'));
  });

  it('brings the stored name back with Escape and stores nothing', async () => {
    const user = userEvent.setup();
    const { sent } = mount();
    const name = await openRow(user, 'Kundengruppe');
    await user.type(name, 'x{Escape}');
    expect(name).toHaveValue('Kundengruppe');
    await user.tab();
    expect(sent('update_field')).toHaveLength(0);
  });

  it('shows how many records hold each value, retires a used one and lets an unused one go', async () => {
    const user = userEvent.setup();
    const { sent } = mount({ fields: [field({ options: ['Grosskunde', 'Neukunde', 'Partner'], optionCounts: { Grosskunde: 5, Neukunde: 0, Partner: 0 } })] });
    await openRow(user, 'Kundengruppe');
    await user.click(screen.getByRole('button', { name: new RegExp(fill(text.values.remove, { value: 'Neukunde' })) }));
    expect(await screen.findByText(fill(text.said.valueGone, { value: 'Neukunde' }))).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: text.values.add })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: new RegExp(fill(text.values.remove, { value: 'Grosskunde' })) }));
    expect(await screen.findByText(fill(text.said.valueRetired, { value: 'Grosskunde', records: '5 Kontakten' }))).toBeInTheDocument();
    // The last value stays: a choice without one is no field. The retired one can be offered again.
    expect(screen.queryByRole('button', { name: new RegExp(fill(text.values.remove, { value: 'Partner' })) })).toBeNull();
    await user.click(screen.getByRole('button', { name: new RegExp(fill(text.values.offer, { value: 'Grosskunde' })) }));
    await waitFor(() => expect(sent('update_field').at(-1)).toMatchObject({ addOptions: ['Grosskunde'] }));
  });

  it('switches «Pflicht» and says how many records are still empty', async () => {
    const user = userEvent.setup();
    const { sent } = mount();
    await openRow(user, 'Kundengruppe');
    await user.click(screen.getByRole('switch', { name: text.fields.required }));
    await waitFor(() => expect(sent('update_field')[0]).toMatchObject({ required: true }));
    expect(await screen.findByText(fill(text.said.requiredEmpty, { n: 7 }))).toBeInTheDocument();
    expect(screen.getByText(fill(text.values.empty, { n: 7 }))).toBeInTheDocument();
  });

  it('holds the type once a record has a value, and changes it while none has', async () => {
    const user = userEvent.setup();
    const { sent } = mount();
    await openRow(user, 'Kundengruppe');
    expect(screen.queryByRole('combobox', { name: text.fields.typeLabel })).toBeNull();
    expect(screen.getByText(fill(text.values.recorded, { n: 5 }))).toBeInTheDocument();
    await user.click(await rowOf('Startdatum'));
    await user.click(await screen.findByRole('combobox', { name: text.fields.typeLabel }));
    await user.click(screen.getByRole('option', { name: text.fields.type.select }));
    // A choice is stored together with its first value.
    expect(sent('update_field')).toHaveLength(0);
    await waitFor(() => expect(screen.getByRole('textbox', { name: text.values.add })).toHaveFocus());
    await user.keyboard('Früh{Enter}');
    await waitFor(() => expect(sent('update_field')[0]).toMatchObject({ type: 'select', addOptions: ['Früh'] }));
  });

  it('archives with the number of values that stay, and «Rückgängig»', async () => {
    const user = userEvent.setup();
    const { sent } = mount();
    await openRow(user, 'Kundengruppe');
    await user.click(screen.getByRole('button', { name: text.fields.archive }));
    expect(await screen.findByText(fill(text.said.archivedMany, { n: 5 }))).toBeInTheDocument();
    expect(screen.queryByRole('cell', { name: /^Kundengruppe/ })).toBeNull();
    // The keyboard stands on the line that took its place.
    await waitFor(() => expect(screen.getByRole('button', { name: /^Startdatum/ })).toHaveFocus());
    await user.click(screen.getByRole('button', { name: undo.undoToast.undo }));
    await waitFor(() => expect(sent('restore_field')).toHaveLength(1));
    await rowOf('Kundengruppe');
  });

  it('says when a saved view still shows the archived field', async () => {
    const user = userEvent.setup();
    mount({ override: { archive_field: () => ok({ fieldDef: field({ archived: true }), archived: true, referencingViews: 2 }) } });
    await openRow(user, 'Kundengruppe');
    await user.click(screen.getByRole('button', { name: text.fields.archive }));
    expect(await screen.findByText(new RegExp(fill(text.said.inViewMany, { n: 2 })))).toBeInTheDocument();
  });

  it('shows archived fields from the menu, with their way back', async () => {
    const user = userEvent.setup();
    const { sent } = mount({ fields: [field(), old()] });
    await rowOf('Kundengruppe');
    await user.click(screen.getByRole('button', { name: text.fields.more }));
    await user.click(await screen.findByRole('menuitem', { name: fill(text.fields.showArchived, { n: 1 }) }));
    await user.click(await rowOf('Faxkunde'));
    await user.click(await screen.findByRole('button', { name: text.fields.restore }));
    await waitFor(() => expect(sent('restore_field')[0]).toMatchObject({ fieldDefId: 'f_old' }));
  });

  it('shows the field between its neighbours, ready to try, without storing a thing', async () => {
    const user = userEvent.setup();
    const { calls } = mount();
    await openRow(user, 'Startdatum');
    const preview = within(screen.getByRole('group', { name: text.preview.contact }));
    expect(preview.getByRole('combobox', { name: 'Kundengruppe' })).toBeDisabled();
    expect(preview.getByLabelText('Startdatum')).toBeEnabled();
    expect(calls.some((c) => c.verb === 'update_field')).toBe(false);
  });

  it('reads the history of the field in words', async () => {
    const user = userEvent.setup();
    const { sent } = mount();
    await openRow(user, 'Kundengruppe');
    await user.click(screen.getByRole('button', { name: /^Änderungen/ }));
    const history = within(await screen.findByRole('list', { name: text.history.title }));
    expect(history.getByText('«Gruppe» heisst jetzt «Kundengruppe», Neu zur Auswahl: Neukunde')).toBeInTheDocument();
    expect(history.getByText(text.history.create)).toBeInTheDocument();
    expect(sent('config_history')[0]).toMatchObject({ object: 'fields.contact.kundengruppe' });
  });

  it('adds a value as it is typed, a comma included, and keeps one that is there already in the input', async () => {
    const user = userEvent.setup();
    const { sent } = mount();
    await openRow(user, 'Kundengruppe');
    const add = screen.getByRole('textbox', { name: text.values.add });
    await user.type(add, 'Bern, Stadt{Enter}');
    await waitFor(() => expect(sent('update_field')[0]).toMatchObject({ addOptions: ['Bern, Stadt'] }));
    await waitFor(() => expect(add).toHaveValue(''));
    await user.type(add, 'neukunde{Enter}');
    expect(screen.getByText(fill(text.name.taken, { name: 'Neukunde' }))).toBeInTheDocument();
    expect(add).toHaveValue('neukunde');
    expect(sent('update_field')).toHaveLength(1);
  });

  it('checks the English name like the German one before it is stored', async () => {
    const user = userEvent.setup();
    const { sent } = mount();
    await openRow(user, 'Kundengruppe');
    await user.type(screen.getByRole('textbox', { name: text.fields.labelEn }), 'START date{Enter}');
    expect(screen.getByText(fill(text.name.taken, { name: 'Startdatum' }))).toBeInTheDocument();
    expect(sent('update_field')).toHaveLength(0);
  });

  it('says a type is fixed while only an archived record holds a value', async () => {
    const user = userEvent.setup();
    mount({ fields: [field({ filled: 0, held: 1, optionCounts: { Grosskunde: 1, Neukunde: 0 } })] });
    await openRow(user, 'Kundengruppe');
    expect(screen.queryByRole('combobox', { name: text.fields.typeLabel })).toBeNull();
    expect(screen.getByText(text.values.recordedOne)).toBeInTheDocument();
  });

  it('says no number, and never a zero, to who does not read every record', async () => {
    const user = userEvent.setup();
    const bare = field({ filled: undefined, held: undefined, optionCounts: undefined });
    const { container } = mount({ fields: [bare], override: { list_field_defs: () => ok({ entityKind: 'contact', fieldDefs: [bare], withheld: { fields: ['records', 'filled', 'held', 'optionCounts'], capability: 'hr.manage' } }) } });
    await openRow(user, 'Kundengruppe');
    expect(container.querySelector('.own-value__n')).toBeNull();
    expect(within(await rowOf('Kundengruppe')).queryByText(/\d/)).toBeNull();
    await user.click(screen.getByRole('switch', { name: text.fields.required }));
    expect(await screen.findByText(text.said.required)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: new RegExp(fill(text.values.remove, { value: 'Neukunde' })) }));
    expect(await screen.findByText(fill(text.history.removed, { values: 'Neukunde' }))).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: text.fields.archive }));
    expect(await screen.findByText(text.said.archived)).toBeInTheDocument();
  });

  it('says a refusal and keeps what was typed', async () => {
    const user = userEvent.setup();
    mount({ override: { update_field: () => no('too_many_options') } });
    await openRow(user, 'Kundengruppe');
    await user.type(screen.getByRole('textbox', { name: text.values.add }), 'Neu{Enter}');
    expect(await screen.findByText(text.error.too_many_options)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('textbox', { name: text.values.add })).toHaveValue('Neu'));
  });
});

describe('«Speichern» as a button', () => {
  it('collects the changes of a field and stores them in one go', async () => {
    const user = userEvent.setup();
    const { sent } = mount({ prefs: { 'customization.save_mode': 'button' } });
    await openRow(user, 'Kundengruppe');
    await user.click(screen.getByRole('switch', { name: text.fields.required }));
    await user.type(screen.getByRole('textbox', { name: text.values.add }), 'Partner{Enter}');
    expect(screen.getByText(fill(text.pending.many, { n: 2 }))).toBeInTheDocument();
    expect(sent('update_field')).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: text.fields.save }));
    await waitFor(() => expect(sent('update_field')).toHaveLength(1));
    expect(sent('update_field')[0]).toMatchObject({ required: true, addOptions: ['Partner'] });
    await waitFor(() => expect(screen.queryByRole('button', { name: text.fields.save })).toBeNull());
  });

  it('drops them with «Verwerfen»', async () => {
    const user = userEvent.setup();
    const { sent } = mount({ prefs: { 'customization.save_mode': 'button' } });
    await openRow(user, 'Kundengruppe');
    await user.click(screen.getByRole('switch', { name: text.fields.required }));
    await user.click(screen.getByRole('button', { name: text.fields.discard }));
    expect(screen.getByRole('switch', { name: text.fields.required })).toHaveAttribute('aria-checked', 'false');
    expect(sent('update_field')).toHaveLength(0);
  });
});

describe('a proposal of the agent', () => {
  it('is a marked line that a person releases', async () => {
    const user = userEvent.setup();
    const { sent } = mount({ fields: [field(), proposal()] });
    expect(within(await rowOf('Lieferfenster')).getByText(text.draft.mark)).toBeInTheDocument();
    await openRow(user, 'Lieferfenster');
    await user.click(screen.getByRole('button', { name: text.fields.confirm }));
    await waitFor(() => expect(sent('confirm_field')[0]).toMatchObject({ workspaceId: 'ws_test', fieldDefId: 'f_slot' }));
    expect(typeof sent('confirm_field')[0]!['idempotencyKey']).toBe('string');
    expect(await screen.findByText(fill(text.said.confirmed, { name: 'Lieferfenster', records: '12 Kontakten' }))).toBeInTheDocument();
  });

  it('is turned down with a way back', async () => {
    const user = userEvent.setup();
    const { sent } = mount({ fields: [field(), proposal()] });
    await openRow(user, 'Lieferfenster');
    await user.click(screen.getByRole('button', { name: text.fields.discard }));
    expect(await screen.findByText(text.said.dropped)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: undo.undoToast.undo }));
    await waitFor(() => expect(sent('restore_field')[0]).toMatchObject({ fieldDefId: 'f_slot' }));
  });

  it('is seen by a person who may not release it, without the act', async () => {
    const user = userEvent.setup();
    mount({ fields: [proposal()], capabilities: ['read_master_data', 'read_automations'] });
    await user.click(await rowOf('Lieferfenster'));
    expect(await screen.findByText(text.draft.says)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: text.fields.confirm })).toBeNull();
    expect(screen.queryByRole('button', { name: text.fields.discard })).toBeNull();
  });
});

describe('many fields', () => {
  it('finds a field by its type, a value or its state', async () => {
    const user = userEvent.setup();
    mount({ fields: [field({ required: true }), website(), proposal()] });
    await rowOf('Kundengruppe');
    const names = () => screen.getAllByRole('row').slice(1).map((r) => r.textContent ?? '');
    let search = screen.queryByRole('searchbox', { name: text.search.label });
    if (search === null) {
      await user.click(screen.getByRole('button', { name: new RegExp(text.search.label) }));
      search = await screen.findByRole('searchbox', { name: text.search.label });
    }
    await user.type(search, 'grosskunde');
    expect(names()).toEqual([expect.stringMatching(/^Kundengruppe/)]);
    await user.clear(search);
    await user.type(search, 'unbenutzt datum');
    expect(names()).toEqual([expect.stringMatching(/^Startdatum/)]);
    await user.clear(search);
    await user.type(search, 'vorschlag');
    expect(names()).toEqual([expect.stringMatching(/^Lieferfenster/)]);
  });
});

describe('rights', () => {
  it('shows a reader the field in plain text and no way to change it', async () => {
    const user = userEvent.setup();
    mount({ capabilities: ['read_master_data', 'read_automations'] });
    await user.click(await rowOf('Kundengruppe'));
    await screen.findByRole('group', { name: text.preview.contact });
    for (const name of [text.fields.create, text.fields.archive]) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.queryByRole('textbox', { name: text.fields.colLabel })).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Änderungen/ })).toBeNull();
  });

  it('keeps the views apart: a personal one goes with its owner, a shared one needs the right', async () => {
    const user = userEvent.setup();
    const views = { list_saved_views: () => ok({ entityKind: 'contact', savedViews: [VIEW(), VIEW({ viewId: 'view_2', name: 'Team', shared: true, ownerActor: null })] }) };
    const without = mount({ capabilities: ['read_master_data', 'read_automations', 'manage_custom_fields'], override: views });
    await rowOf('Kundengruppe');
    await user.click(screen.getByRole('tab', { name: text.views.title }));
    expect(await screen.findByRole('button', { name: fill(text.rowActions, { name: 'Grosskunden' }) })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: fill(text.rowActions, { name: 'Team' }) })).toBeNull();
    without.unmount();

    const remove = vi.fn<Handler>(() => ok({}));
    mount({ override: { ...views, delete_saved_view: remove } }, { path: '/customization?tab=views' });
    await user.click(await screen.findByRole('button', { name: fill(text.rowActions, { name: 'Team' }) }));
    await user.click(await screen.findByRole('menuitem', { name: text.views.delete }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith(expect.objectContaining({ viewId: 'view_2' })));
    expect(await screen.findByText(text.views.deleted)).toBeInTheDocument();
  });
});

describe('accessibility', () => {
  it('has no axe violation with a row open and the new line showing', async () => {
    const user = userEvent.setup();
    const { container } = mount({ fields: [field({ required: true }), website(), proposal()] });
    await openRow(user, 'Kundengruppe');
    expect(await axe(container)).toHaveNoViolations();
    await user.type(await startNew(user), 'Kundengruppe');
    expect(await axe(container)).toHaveNoViolations();
  });

  it('has none on the views', async () => {
    const { container } = mount({}, { path: '/customization?tab=views' });
    await screen.findByRole('button', { name: fill(text.rowActions, { name: 'Grosskunden' }) });
    // The page's own kinds arrive on their own read: the check waits for both.
    await screen.findByRole('tab', { name: /^Kontakte \d/ });
    expect(await axe(container)).toHaveNoViolations();
  });
});
