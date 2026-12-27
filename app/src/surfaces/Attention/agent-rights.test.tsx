/**
 * The Pendenz of the agent's rights after a restore (the owner's pick C of 24.12.2026): the line, its rows, and every state the
 * picked page draws. The engine is a small book of its own here, so a press can be taken back and read again. All data invented.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it } from 'vitest';

import { WorkspaceProvider, useWorkspace } from '../../app/workspace';
import type { Right } from '../../components/AgentRights';
import { ALL, CATALOG, POWER, rules } from '../../components/AgentRights/testing';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext } from '../../lib/capabilities';
import { TillClient, type RestResponse } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, resetPrefsModuleForTests } from '../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../lib/settings-index';
import { prefsStore } from '../Bank/test-prefs';
import { groupedOf } from './testing';
import { Attention } from './index';

type Input = Record<string, unknown>;
type Route1 = RestResponse | ((input: Input) => RestResponse | undefined);
const OK = (body: Input = {}): RestResponse => ({ status: 200, body: { ok: true, ...body } });
const NO = (body: Input): RestResponse => ({ status: 422, body: { ok: false, ...body } as never });

const VERB: Record<string, (r: Right) => { verb: string; input: Input }> = {
  autobook: (r) => ({ verb: 'switch_on_restored_autobook', input: { id: `p_${r.ref}` } }),
  schedule: (r) => ({ verb: 'set_vorlage_schedule', input: { vorlageId: 'std_rent', ...r.rhythm, asks: { 0: 250000 }, mode: 'post' } }),
};
/** The list's row of a right: its id and the call that switches it on; a dial after a restore is a right like any other. */
const open = (r: Right, more: Partial<Right> = {}): Right => {
  const { staysOff: _s, ...rest } = r;
  return { ...rest, id: `p_${r.ref}`, switchOn: VERB[r.kind]?.(r) ?? { verb: 'x', input: {} }, ...(r.kind === 'setting' ? { now: 'off' } : {}), ...(r.ref === 'vat-file' ? { oneByOne: true as const } : {}), ...more };
};
const LOST = { status: 0, body: { ok: false, error: 'transport_error' } } as RestResponse;
const TEN = ALL.map((r) => open(r));

const TASK = { queueId: 'checklist_items_due', entityKind: 'checklist_items_due', entityId: 'c1', titleKey: 'attention.item.checklistItems.title', titleParams: {}, since: '2026-12-20T08:00:00.000Z', urgency: 'overdue', deepLink: { route: '/abschluss', params: {} } };

function Where() {
  const { pathname, search } = useLocation();
  const { setWorkspaceId } = useWorkspace();
  return (
    <>
      <p data-testid="where">{`${pathname}${search}`}</p>
      <button type="button" onClick={() => setWorkspaceId('ws_2')}>
        Andere Firma
      </button>
      <button type="button" onClick={() => setWorkspaceId('ws_1')}>
        Erste Firma
      </button>
    </>
  );
}

function show(rights: readonly Right[], more: { hidden?: number; offers?: Right[]; routes?: Record<string, Route1>; can?: (c: string) => boolean; at?: string; others?: Input[]; lost?: Record<string, number>; then?: Record<string, RestResponse> } = {}) {
  const calls: [string, Input][] = [];
  let list = [...rights];
  let opened = 0;
  const lost = new Map(Object.entries(more.lost ?? {}));
  const memo = new Map<string, RestResponse>();
  const hidden = more.hidden ?? 0;
  const line = (n: number) => ({ queueId: 'restored_agent_powers', entityKind: 'restored_agent_powers', entityId: 'ws_1', titleKey: 'attention.item.restoredAgentPowers.title', titleParams: { count: n }, since: '2026-12-24T09:00:00.000Z', urgency: 'open', deepLink: { route: '/attention', params: { open: 'restored_agent_powers' } } });
  const all: Record<string, (input: Input) => RestResponse> = {
    attention_list: (i) => OK(groupedOf([...(i.workspaceId === 'ws_1' && list.length + hidden > 0 ? [line(list.length + hidden)] : []), ...(more.others ?? [TASK])], { grouping: 'by_kind' })),
    list_restored_agent_powers: (i) => (i.addable === undefined ? OK({ powers: list, ...(hidden === 0 ? {} : { notShown: hidden }) }) : OK({ powers: list, addable: (more.offers ?? []).filter((o) => o.kind === i.addable), more: 0 })),
    apply_restored_agent_powers: (i) => {
      const choices = i.choices as { id?: string }[];
      list = list.filter((r) => !choices.some((c) => c.id === r.id));
      return OK({ items: choices.map((_, index) => ({ index, ok: true, as: 'on', verb: 'x' })), open: list.length });
    },
    leave_restored_agent_powers_off: (i) => {
      list = list.filter((r) => !(i.ids as string[]).includes(r.id as string));
      return OK({ leftOff: i.ids });
    },
    // As the engine does it: the same right, at its place, under a new id.
    reopen_restored_agent_powers: (i) => {
      const items = (i.ids as string[]).map((id) => ({ id, ok: true, listId: `${id.replace(/~\d+$/, '')}~${(opened += 1)}` }));
      const back = items.flatMap((x) => rights.filter((r) => r.id === x.id.replace(/~\d+$/, '')).map((r) => ({ ...r, id: x.listId })));
      list = rights.flatMap((r) => back.find((b) => b.ref === r.ref) ?? list.find((l) => l.ref === r.ref) ?? []);
      return OK({ items, open: list.length });
    },
    settings_list: () => OK(CATALOG),
  };
  const client = new TillClient(async (action, raw) => {
    const input = raw as Input;
    calls.push([action, input]);
    const own = more.routes?.[action];
    const act = () => (typeof own === 'function' ? own(input) : own) ?? all[action]?.(input) ?? ({ status: 200, body: { ok: true } } as RestResponse);
    const times = lost.get(action);
    if (times === undefined) return act();
    // The engine does the call once under its key, whatever becomes of the answer.
    const key = `${action} ${String(input.idempotencyKey)}`;
    const told = memo.get(key) ?? act();
    memo.set(key, told);
    lost.set(action, times - 1);
    return times > 0 ? LOST : (more.then?.[action] ?? told);
  });
  const view = render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_1">
          <PrefsProvider store={prefsStore({})}>
            <CapabilitiesContext.Provider value={{ can: more.can ?? (() => true), known: true, whoami: null } as never}>
              <MemoryRouter initialEntries={[more.at ?? '/attention?open=restored_agent_powers']}>
                <Routes>
                  <Route path="/attention" element={<Attention />} />
                  <Route path="*" element={<p>Andere Seite</p>} />
                </Routes>
                <Where />
              </MemoryRouter>
            </CapabilitiesContext.Provider>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { ...view, sent: (verb: string) => calls.filter(([v]) => v === verb).map(([, i]) => i), calls, elsewhere: (change: (was: Right[]) => Right[]) => void (list = change(list)) };
}
const box = () => screen.findByRole('group', { name: 'Rechte des Agenten' });
const rows = async () => {
  const list = await box();
  await within(list).findAllByRole('list');
  return list;
};
const line = (name: RegExp | string) => screen.findByRole('button', { name });
const sw = (list: HTMLElement, name: string) => within(list).findByRole('switch', { name: `${name} wieder erlauben` });
const said = (sent: (verb: string) => Input[]) => sent('apply_restored_agent_powers').map((i) => i.choices);

beforeEach(() => {
  resetPrefsModuleForTests();
  resetSettingsCatalogForTests();
});

describe('the line', () => {
  it('stands first in Zu erledigen, closed, and opens in place', async () => {
    const { sent } = show(TEN, { at: '/attention' });
    const button = await line(/^9 Rechte des Agenten sind aus/);
    expect(button).toHaveTextContent('24.12.');
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(button.closest('ul')?.querySelector('li')).toBe(button.closest('li'));
    expect(sent('list_restored_agent_powers')).toHaveLength(0);
    await userEvent.click(button);
    const list = await rows();
    expect(within(list).getAllByRole('switch')).toHaveLength(9);
    expect(within(list).getByText('nur einzeln').closest('li')).toHaveTextContent('MWST einreichen');
    expect(await axe(list)).toHaveNoViolations();
    await userEvent.click(button);
    expect(screen.queryByRole('group', { name: 'Rechte des Agenten' })).toBeNull();
  });

  it('arrives open when it was asked for by name', async () => {
    show(TEN);
    expect(await rows()).toBeInTheDocument();
  });

  it('is not there without rights', async () => {
    show([]);
    await screen.findByRole('heading', { name: /Zu erledigen/ });
    expect(screen.queryByText(/Rechte des Agenten/)).toBeNull();
  });
});

describe('one right', () => {
  it('counts at the press, stays where it is, and goes back at the same place', async () => {
    const { sent } = show(TEN);
    const list = await rows();
    await userEvent.click(await sw(list, 'Wartung Kaffeemaschinen'));
    expect(said(sent)).toEqual([[{ id: 'p_rec_1' }]]);
    expect(await sw(list, 'Wartung Kaffeemaschinen')).toBeChecked();
    expect(await line(/^8 Rechte des Agenten sind aus/)).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: 'Rest aus lassen' })).toBeInTheDocument();
    await userEvent.click(await sw(list, 'Wartung Kaffeemaschinen'));
    await waitFor(() => expect(sent('update_recurring_schedule')).toMatchObject([{ scheduleId: 'rec_1', patch: { autoIssue: false } }]));
    expect(await sw(list, 'Wartung Kaffeemaschinen')).not.toBeChecked();
    expect(sent('reopen_restored_agent_powers')).toMatchObject([{ workspaceId: 'ws_1', ids: ['p_rec_1'] }]);
    expect(await line(/^9 Rechte des Agenten sind aus/)).toBeInTheDocument();
    // The row stands in the list again, under a new id.
    await userEvent.click(await sw(list, 'Wartung Kaffeemaschinen'));
    await waitFor(() => expect(said(sent)[1]).toEqual([{ id: 'p_rec_1~1' }]));
  });

  it('taken back it is still there after the page is loaded again, off, and goes on once more, a booking rule too', async () => {
    const { sent } = show(TEN);
    const list = await rows();
    await userEvent.click(await sw(list, 'Strom, Stadtwerk Seeblick'));
    await userEvent.click(await sw(list, 'Strom, Stadtwerk Seeblick'));
    await waitFor(() => expect(sent('reopen_restored_agent_powers')).toHaveLength(1));
    // Another company and back: the page starts anew and reads the list.
    await userEvent.click(screen.getByRole('button', { name: 'Andere Firma' }));
    await userEvent.click(screen.getByRole('button', { name: 'Erste Firma' }));
    const fresh = await rows();
    expect(within(fresh).getAllByRole('switch')).toHaveLength(9);
    expect(await sw(fresh, 'Strom, Stadtwerk Seeblick')).not.toBeChecked();
    await userEvent.click(await sw(fresh, 'Strom, Stadtwerk Seeblick'));
    await waitFor(() => expect(said(sent)[1]).toEqual([{ id: 'p_std_1~1' }]));
    expect(await sw(fresh, 'Strom, Stadtwerk Seeblick')).toBeChecked();
  });

  it('without the right to open it again it goes off all the same, and is given again by its name', async () => {
    const { sent } = show(TEN, { can: (c) => c !== 'manage_settings' });
    const list = await rows();
    await userEvent.click(await sw(list, 'Mahnen'));
    await userEvent.click(await sw(list, 'Mahnen'));
    await waitFor(() => expect(sent('set_agent_dial')).toHaveLength(1));
    expect(await sw(list, 'Mahnen')).not.toBeChecked();
    expect(sent('reopen_restored_agent_powers')).toHaveLength(0);
    await userEvent.click(await sw(list, 'Mahnen'));
    await waitFor(() => expect(said(sent)[1]).toEqual([{ kind: 'dial', ref: 'dun' }]));
  });

  it('one that could not be opened again is off, and says so', async () => {
    show(TEN, { routes: { reopen_restored_agent_powers: (i) => OK({ items: (i.ids as string[]).map((id) => ({ id, ok: false, refusal: { ok: false, error: 'restored_power_changed' } })) }) } });
    const list = await rows();
    await userEvent.click(await sw(list, 'Mahnen'));
    await userEvent.click(await sw(list, 'Mahnen'));
    expect(await screen.findByText('Das wurde inzwischen geändert.')).toBeInTheDocument();
    expect(await sw(list, 'Mahnen')).not.toBeChecked();
  });

  it.each([
    ['Strom, Stadtwerk Seeblick', 'revoke_rule_autobook', { standardId: 'std_1' }, 'p_std_1~1'],
    ['Miete Rösterei', 'set_vorlage_schedule', { vorlageId: 'std_rent', mode: 'propose', every: 'month', asks: { 0: 250000 } }, 'p_sch_1~1'],
    ['Mahnen', 'set_agent_dial', { capability: 'dun', level: 'ask' }, 'p_dun~1'],
    ['Agent entscheidet Vorschläge', 'settings_set', { key: 'agent.decide_proposals', value: 'off' }, 'p_agent.decide_proposals~1'],
    ['Willkommensbrief an neue Kunden', 'disable_automation_rule', { ruleId: 'aut_1' }, 'p_aut_1~1'],
    ['Bohnenhandel Seeblick GmbH', 'update_contact', { contactId: 'con_1', patch: { ledgerGroundingEnabled: false } }, 'p_con_1~1'],
  ])('%s: taken back by the verb of its kind, given again as the row of the list', async (name, verb, input, again) => {
    const { sent } = show(TEN);
    const list = await rows();
    await userEvent.click(await sw(list, name));
    await userEvent.click(await sw(list, name));
    await waitFor(() => expect(sent(verb)[0]).toMatchObject(input));
    await userEvent.click(await sw(list, name));
    await waitFor(() => expect(said(sent)[1]).toEqual([{ id: again }]));
  });

  it('a new amount switches the rule on, and the rule keeps its pencil', async () => {
    const { sent } = show(TEN);
    const list = await rows();
    await userEvent.click(within(list).getByRole('button', { name: /^Strom, .* ändern$/ }));
    const field = within(list).getByRole('textbox', { name: 'Bucht selbst bis, in CHF' });
    await userEvent.clear(field);
    await userEvent.keyboard('{Enter}');
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(said(sent)).toEqual([]);
    await userEvent.type(field, '500{Enter}');
    await waitFor(() => expect(said(sent)).toEqual([[{ id: 'p_std_1', value: 50000 }]]));
    expect(await within(list).findByText('Bucht selbst bis CHF 500.00')).toBeInTheDocument();
    expect(within(list).getByText("in der Sicherung: CHF 1'250.00")).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: /^Strom, .* ändern$/ })).toBeInTheDocument();
    // A changed value stands in the full ink; a right that is only on stays dim, as drawn.
    expect(within(list).getByText('Bucht selbst bis CHF 500.00').closest('li')).toHaveAttribute('data-set');
    expect(within(list).getByText('Miete Rösterei').closest('li')).not.toHaveAttribute('data-set');
  });

  it('a rule that books takes another limit: taken back and given again with it, one act', async () => {
    let go: (r: RestResponse) => void = () => undefined;
    const slow = new Promise<RestResponse>((r) => (go = r));
    const { sent } = show(TEN, { routes: { revoke_rule_autobook: (() => slow) as never } });
    const list = await rows();
    await userEvent.click(await sw(list, 'Strom, Stadtwerk Seeblick'));
    expect(await sw(list, 'Strom, Stadtwerk Seeblick')).toBeChecked();
    await userEvent.click(within(list).getByRole('button', { name: /^Strom, .* ändern$/ }));
    await userEvent.clear(within(list).getByRole('textbox', { name: 'Bucht selbst bis, in CHF' }));
    await userEvent.keyboard('300{Enter}');
    // Meanwhile the ring stands where the switch was.
    expect(await within(list).findByRole('img', { name: 'Wird eingeschaltet' })).toBeInTheDocument();
    await act(async () => go(OK()));
    await waitFor(() => expect(said(sent)[1]).toEqual([{ id: 'p_std_1~1', value: 30000 }]));
    expect(sent('revoke_rule_autobook')).toMatchObject([{ standardId: 'std_1' }]);
    expect(sent('reopen_restored_agent_powers')).toMatchObject([{ ids: ['p_std_1'] }]);
    expect(await sw(list, 'Strom, Stadtwerk Seeblick')).toBeChecked();
    expect(within(list).getByText('Bucht selbst bis CHF 300.00')).toBeInTheDocument();
    expect(within(list).getByText("in der Sicherung: CHF 1'250.00")).toBeInTheDocument();
  });

  it('when the new limit is refused the rule ends off, with the refusal in its row, never on with the old limit', async () => {
    let asked = 0;
    const { sent } = show(TEN, {
      routes: { apply_restored_agent_powers: () => ((asked += 1) === 1 ? undefined : OK({ items: [{ index: 0, ok: false, refusal: { ok: false, error: 'autobook_ceiling_above_earned' } }] })) },
    });
    const list = await rows();
    await userEvent.click(await sw(list, 'Strom, Stadtwerk Seeblick'));
    expect(await sw(list, 'Strom, Stadtwerk Seeblick')).toBeChecked();
    await userEvent.click(within(list).getByRole('button', { name: /^Strom, .* ändern$/ }));
    await userEvent.clear(within(list).getByRole('textbox', { name: 'Bucht selbst bis, in CHF' }));
    await userEvent.keyboard('9000{Enter}');
    const row = (await within(list).findByText(/Der Betrag ist höher, als die Regel verdient hat\./)).closest('li') as HTMLElement;
    expect(row).toHaveTextContent('Strom, Stadtwerk Seeblick');
    expect(sent('revoke_rule_autobook')).toHaveLength(1);
    expect(await sw(list, 'Strom, Stadtwerk Seeblick')).not.toBeChecked();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('when the rule cannot be taken back it stays on with the limit it had, and says so', async () => {
    const { sent } = show(TEN, { routes: { revoke_rule_autobook: NO({ error: 'store_busy' }) } });
    const list = await rows();
    await userEvent.click(await sw(list, 'Strom, Stadtwerk Seeblick'));
    await userEvent.click(await within(list).findByRole('button', { name: /^Strom, .* ändern$/ }));
    await userEvent.clear(within(list).getByRole('textbox', { name: 'Bucht selbst bis, in CHF' }));
    await userEvent.keyboard('300{Enter}');
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(await sw(list, 'Strom, Stadtwerk Seeblick')).toBeChecked();
    expect(said(sent)).toHaveLength(1);
    expect(within(list).getByText("Bucht selbst bis CHF 1'250.00")).toBeInTheDocument();
  });

  it.each([
    ['changed since the list was read', [{ id: 'std_2' }], /Die Regel wurde geändert\./, true],
    ['decided by somebody else', [{ id: 'std_1' }], /Jemand hat darüber schon entschieden\./, false],
  ])('a rule %s: the row stays with its sentence and its way out, also after the list is read again', async (_what, standards, sentence, pressable) => {
    const gone = TEN.filter((r) => r.ref !== 'std_1');
    let refused = false;
    const { sent } = show(TEN, {
      routes: {
        apply_restored_agent_powers: () => ((refused = true), OK({ items: [{ index: 0, ok: false, refusal: { ok: false, error: 'restored_power_not_open', reason: 'it is switched on already, was left off, or was changed since' } }] })),
        list_restored_agent_powers: (i) => (refused && i.addable === undefined ? OK({ powers: gone }) : undefined),
        list_bank_standards: OK({ standards }),
      },
    });
    const list = await rows();
    await userEvent.click(await sw(list, 'Strom, Stadtwerk Seeblick'));
    const row = (await within(list).findByText(sentence)).closest('li') as HTMLElement;
    await waitFor(() => expect(sent('list_restored_agent_powers').filter((i) => i.addable === undefined)).toHaveLength(2));
    expect(sent('list_bank_standards')).toMatchObject([{ scope: 'bank' }]);
    expect(row).toHaveTextContent('Strom, Stadtwerk Seeblick');
    expect(within(list).getByText(sentence)).toBeInTheDocument();
    // A changed rule books nothing and stays as drawn. Decided elsewhere it may be on there: the row offers no switch and no pencil, and is not counted.
    await waitFor(() => expect(within(row).queryAllByRole('switch')).toHaveLength(pressable ? 1 : 0));
    expect(within(row).queryAllByRole('button', { name: /ändern$/ })).toHaveLength(pressable ? 1 : 0);
    if (pressable) expect(await sw(list, 'Strom, Stadtwerk Seeblick')).not.toBeChecked();
    // A changed rule is off and counts as that; one decided elsewhere is told, not counted.
    expect(await line(pressable ? /^9 Rechte des Agenten sind aus/ : /^8 Rechte des Agenten sind aus/)).toBeInTheDocument();
    await userEvent.click(within(row).getByRole('button', { name: 'Zur Regel' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/bank?rules=open');
  });

  it('under a changed rhythm stands what the backup had, in the words of the value', async () => {
    show(TEN);
    const list = await rows();
    await userEvent.click(await within(list).findByRole('button', { name: /^Miete Rösterei, .* ändern$/ }));
    expect(screen.getByRole('menu')).toHaveClass('overflow-menu-list--plain');
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Bucht selbst, vierteljährlich' }));
    expect(await within(list).findByText('in der Sicherung: Bucht selbst, monatlich')).toBeInTheDocument();
  });

  it('a setting that is on can be given another of its values', async () => {
    const { sent } = show(TEN);
    const list = await rows();
    await userEvent.click(await sw(list, 'Agent entscheidet Vorschläge'));
    await userEvent.click(await within(list).findByRole('button', { name: /^Agent entscheidet Vorschläge, .* ändern$/ }));
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Nur verwerfen' }));
    await waitFor(() => expect(said(sent)[1]).toEqual([{ kind: 'setting', ref: 'agent.decide_proposals', value: 'reject' }]));
  });

  it('while the engine works a sign stands where the switch was', async () => {
    let go: (r: RestResponse) => void = () => undefined;
    const slow = new Promise<RestResponse>((r) => (go = r));
    show(TEN, { routes: { apply_restored_agent_powers: (() => slow) as never } });
    const list = await rows();
    await userEvent.click(await sw(list, 'Mahnen'));
    expect(await within(list).findByRole('img', { name: 'Wird eingeschaltet' })).toBeInTheDocument();
    expect(within(list).queryByRole('switch', { name: 'Mahnen wieder erlauben' })).toBeNull();
    await act(async () => go(OK({ items: [{ index: 0, ok: true, as: 'on' }] })));
    expect(await sw(list, 'Mahnen')).toBeChecked();
  });

  it('a refused one says why in its row, with the way to its rule, and no bulk press tries it again', async () => {
    const { sent } = show(TEN, { routes: { apply_restored_agent_powers: () => OK({ items: [{ index: 0, ok: false, refusal: { ok: false, error: 'autobook_not_eligible' } }] }) } });
    const list = await rows();
    await userEvent.click(await sw(list, 'Strom, Stadtwerk Seeblick'));
    const row = (await within(list).findByText(/Die Regel wurde geändert\./)).closest('li') as HTMLElement;
    expect(row).toHaveTextContent('Strom, Stadtwerk Seeblick');
    expect(await sw(list, 'Strom, Stadtwerk Seeblick')).not.toBeChecked();
    await userEvent.click(within(list).getByRole('button', { name: '7 erlauben' }));
    await waitFor(() => expect(said(sent)[1]).not.toContainEqual({ id: 'p_std_1' }));
    await userEvent.click(within(row).getByRole('button', { name: 'Zur Regel' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/bank?rules=open');
  });

  it('a call that fails as a whole switches nothing and says so', async () => {
    show(TEN, { routes: { apply_restored_agent_powers: NO({ error: 'store_busy' }) } });
    const list = await rows();
    await userEvent.click(await sw(list, 'Mahnen'));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(await sw(list, 'Mahnen')).not.toBeChecked();
  });
});

describe('several at once', () => {
  it('«n erlauben» is one call, never takes what goes one by one, and is undone together', async () => {
    const { sent } = show(TEN);
    const list = await rows();
    await userEvent.click(within(list).getByRole('button', { name: '8 erlauben' }));
    await waitFor(() => expect(said(sent)).toHaveLength(1));
    expect(said(sent)[0]).toHaveLength(8);
    expect(said(sent)[0]).not.toContainEqual({ id: 'p_vat-file' });
    expect(await screen.findByText('8 Rechte erlaubt, «MWST einreichen» nur einzeln')).toBeInTheDocument();
    expect(await line(/^1 Recht des Agenten ist aus/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    expect(await line(/^9 Rechte des Agenten sind aus/)).toBeInTheDocument();
    expect(sent('reopen_restored_agent_powers')).toHaveLength(1);
    expect(sent('reopen_restored_agent_powers')[0]?.ids).toHaveLength(8);
  });

  it('when everything is on the line says so and stays, though the feed counts it no more', async () => {
    show([open(POWER.serie), open(POWER.contact)]);
    const list = await rows();
    await userEvent.click(within(list).getByRole('button', { name: 'Alle erlauben' }));
    expect(await line(/^Rechte des Agenten: alle erlaubt/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Aktualisieren' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /alle erlaubt/ })).toBeInTheDocument());
    expect(await sw(await rows(), 'Wartung Kaffeemaschinen')).toBeChecked();
  });

  it('«Rest aus lassen» is told at once and takes the line away; Rückgängig opens the rows again, still off', async () => {
    const { sent } = show(TEN);
    const list = await rows();
    await userEvent.click(await sw(list, 'Mahnen'));
    await userEvent.click(await within(list).findByRole('button', { name: 'Rest aus lassen' }));
    expect(await screen.findByText('1 Recht erlaubt, 8 bleiben aus')).toBeInTheDocument();
    expect(sent('leave_restored_agent_powers_off')).toHaveLength(1);
    expect(sent('leave_restored_agent_powers_off')[0]?.ids).toHaveLength(8);
    expect(screen.queryByRole('button', { name: /Rechte des Agenten/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    expect(await line(/^8 Rechte des Agenten sind aus/)).toBeInTheDocument();
    expect(await screen.findByText('Zurückgenommen: 8 Rechte bleiben aus')).toBeInTheDocument();
    expect(sent('reopen_restored_agent_powers')[0]?.ids).toEqual(sent('leave_restored_agent_powers_off')[0]?.ids);
    expect(said(sent)).toHaveLength(1);
    await userEvent.click(await sw(await rows(), 'Wartung Kaffeemaschinen'));
    await waitFor(() => expect((said(sent)[1] as { id: string }[])[0]?.id).toMatch(/^p_rec_1~/));
  });

  it('with nothing else to do the page says so, also read again, and Rückgängig still brings the line back', async () => {
    show([open(POWER.serie)], { others: [] });
    await userEvent.click(within(await rows()).getByRole('button', { name: 'Aus lassen' }));
    expect(await screen.findByText('1 Recht bleibt aus')).toBeInTheDocument();
    expect(screen.getByText('Nichts offen.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Aktualisieren' }));
    expect(await screen.findByText('Nichts offen.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    expect(await line(/^1 Recht des Agenten ist aus/)).toBeInTheDocument();
    expect(screen.queryByText('Nichts offen.')).toBeNull();
  });

  it('refused, nothing leaves the list; what somebody else had decided is not opened again', async () => {
    const one = show([open(POWER.serie)], { routes: { leave_restored_agent_powers_off: NO({ error: 'store_busy' }) } });
    await userEvent.click(within(await rows()).getByRole('button', { name: 'Aus lassen' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(await sw(await rows(), 'Wartung Kaffeemaschinen')).not.toBeChecked();
    one.unmount();
    const two = show([open(POWER.serie), open(POWER.contact)], { routes: { leave_restored_agent_powers_off: OK({ leftOff: ['p_con_1'] }) } });
    await userEvent.click(within(await rows()).getByRole('button', { name: 'Alle aus lassen' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(two.sent('reopen_restored_agent_powers')).toMatchObject([{ ids: ['p_con_1'] }]));
  });

  it('over twelve rights the kinds fold; a kind is one press and one call', async () => {
    const { sent } = show([...rules(12), POWER.serie].map((r) => open(r)));
    const list = await box();
    const all = await within(list).findByRole('switch', { name: 'Buchungsregeln, alle 12' });
    expect(within(list).queryByText('Regel 1')).toBeNull();
    await userEvent.click(all);
    await waitFor(() => expect(said(sent)).toHaveLength(1));
    expect(said(sent)[0]).toHaveLength(12);
    await waitFor(() => expect(within(list).getByRole('button', { name: /^Buchungsregeln/ })).toHaveTextContent('0 von 12 aus'));
  });

  it('a call larger than the company allows is split, not lost', async () => {
    const many = rules(12).map((r) => open(r));
    const { sent } = show(many, { routes: { apply_restored_agent_powers: (i) => ((i.choices as unknown[]).length > 5 ? NO({ error: 'batch_too_large', max: 5, count: 12 }) : undefined) } });
    await userEvent.click(within(await rows()).getByRole('button', { name: 'Alle erlauben' }));
    expect(await screen.findByText('12 Rechte erlaubt')).toBeInTheDocument();
    expect(said(sent).map((c) => (c as unknown[]).length)).toEqual([12, 5, 5, 2]);
  });
});

describe('who may not', () => {
  const LOCKED = [open(POWER.serie), open(POWER.decide, { missingRight: 'manage_settings' })];
  const PEOPLE = {
    list_members: OK({ members: [{ displayName: 'Nora Beispiel', email: null, role: 'owner', status: 'active' }, { displayName: 'Beat Muster', email: null, role: 'viewer', status: 'active' }] }),
    list_roles: OK({ roles: [{ id: 'owner', capabilities: ['manage_settings', 'read_master_data', 'read_sales', 'manage_agent_dial', 'read_automations'] }, { id: 'viewer', capabilities: ['read_sales'] }] }),
  };

  it('a lock names the right and who holds it; the rest is counted, never named', async () => {
    const { sent } = show(LOCKED, { hidden: 2, routes: PEOPLE, offers: [POWER.contact], can: (c) => c !== 'manage_settings' });
    const list = await rows();
    expect(await within(list).findByRole('img', { name: 'Dafür brauchst du das Recht «Firmen- und Mandanteneinstellungen». Nora Beispiel hat es.' })).toBeInTheDocument();
    expect(within(list).getAllByRole('switch')).toHaveLength(1);
    expect(within(list).getByText('2 weitere siehst du nicht')).toBeInTheDocument();
    expect(within(list).getByText('Nora Beispiel sieht sie')).toBeInTheDocument();
    expect(await line(/^4 Rechte des Agenten sind aus/)).toBeInTheDocument();
    // Leaving off is a right of its own, and nothing is offered.
    expect(within(list).queryByRole('button', { name: /aus lassen/i })).toBeNull();
    expect(within(list).queryByRole('button', { name: 'Recht hinzufügen' })).toBeNull();
    expect(sent('list_restored_agent_powers').every((i) => i.addable === undefined)).toBe(true);
    await userEvent.click(within(list).getByText('Agent entscheidet Vorschläge'));
    expect(said(sent)).toEqual([]);
  });

  it('names nobody to a person who may not read the members', async () => {
    const { sent } = show(LOCKED, { hidden: 1, routes: PEOPLE, can: (c) => c !== 'read_members' });
    const list = await rows();
    expect(within(list).getByRole('img', { name: 'Dafür brauchst du das Recht «Firmen- und Mandanteneinstellungen».' })).toBeInTheDocument();
    expect(within(list).getByText('1 weiteres siehst du nicht')).toBeInTheDocument();
    expect(sent('list_members')).toHaveLength(0);
    expect(within(list).queryByText(/Nora/)).toBeNull();
  });

  it('what somebody else has to give stays in the list when the rest is left off', async () => {
    const { sent } = show(LOCKED, { routes: PEOPLE });
    await userEvent.click(within(await rows()).getByRole('button', { name: 'Alle aus lassen' }));
    expect(await line(/^1 Recht des Agenten ist aus/)).toBeInTheDocument();
    expect(sent('leave_restored_agent_powers_off')).toMatchObject([{ ids: ['p_rec_1'] }]);
  });
});

const UNSURE = 'Keine Antwort. Ob es gespeichert ist, ist offen.';
const READ_AGAIN = 'Keine Antwort. Die Seite ist neu gelesen und zeigt, was gilt.';
const again = async () => userEvent.click(await screen.findByRole('button', { name: 'Nochmals' }));
const keysOf = (calls: readonly Input[]) => new Set(calls.map((i) => i.idempotencyKey)).size;
/** No count, no switch, and nothing that says that all is allowed or that nothing was changed. */
const claimsNothing = () => {
  expect(screen.queryAllByRole('switch')).toHaveLength(0);
  expect(screen.queryByText(/nichts geändert|sind aus|ist aus|alle erlaubt/i)).toBeNull();
};
const STROM = 'Strom, Stadtwerk Seeblick';

describe('an answer that is lost', () => {
  it('one lost answer: the same call goes out again under its key, and the row says what the engine did', async () => {
    const { sent } = show(TEN, { lost: { apply_restored_agent_powers: 1 } });
    await userEvent.click(await sw(await rows(), STROM));
    await waitFor(async () => expect(await sw(await rows(), STROM)).toBeChecked());
    expect(sent('apply_restored_agent_powers')).toHaveLength(2);
    expect(keysOf(sent('apply_restored_agent_powers'))).toBe(1);
    expect(screen.queryByText(/nichts geändert|Keine Antwort/)).toBeNull();
    expect(await line(/^8 Rechte des Agenten sind aus/)).toBeInTheDocument();
  });

  it('while the second call is out, the line counts nothing', async () => {
    let answer: (r: RestResponse) => void = () => undefined;
    let n = 0;
    show(TEN, { routes: { apply_restored_agent_powers: () => ((n += 1) === 1 ? LOST : (new Promise<RestResponse>((r) => (answer = r)) as never)) } });
    await userEvent.click(await sw(await rows(), STROM));
    await waitFor(() => expect(n).toBe(2));
    expect(screen.queryByText(/sind aus/)).toBeNull();
    answer(OK({ items: [{ index: 0, ok: true, as: 'on', verb: 'x' }] }));
    expect(await line(/^8 Rechte des Agenten sind aus/)).toBeInTheDocument();
  });

  it('no answer at all: nothing is claimed, «Nochmals» asks the same call, and then the list is read again', async () => {
    const { sent } = show(TEN, { lost: { apply_restored_agent_powers: 3 } });
    await userEvent.click(await sw(await rows(), STROM));
    expect(await screen.findByText(UNSURE)).toBeInTheDocument();
    claimsNothing();
    await again();
    await waitFor(() => expect(sent('apply_restored_agent_powers')).toHaveLength(3));
    expect(screen.getByText(UNSURE)).toBeInTheDocument();
    claimsNothing();
    await again();
    expect(await screen.findByText(READ_AGAIN)).toBeInTheDocument();
    expect(await line(/^8 Rechte des Agenten sind aus/)).toBeInTheDocument();
    expect(within(await rows()).queryByText(STROM)).toBeNull();
    expect(sent('apply_restored_agent_powers')).toHaveLength(4);
    expect(keysOf(sent('apply_restored_agent_powers'))).toBe(1);
  });

  it('a refusal after a lost answer says nothing about the first call: the list does', async () => {
    show(TEN, { lost: { apply_restored_agent_powers: 1 }, then: { apply_restored_agent_powers: NO({ error: 'store_busy' }) } });
    await userEvent.click(await sw(await rows(), STROM));
    expect(await screen.findByText(READ_AGAIN)).toBeInTheDocument();
    expect(screen.queryByText(/nichts geändert/)).toBeNull();
    expect(within(await rows()).queryByText(STROM)).toBeNull();
  });

  it('a right taken back, refused after a lost answer, does not stay on', async () => {
    show(TEN, { lost: { revoke_rule_autobook: 2 }, then: { revoke_rule_autobook: NO({ error: 'store_busy' }) } });
    const list = await rows();
    await userEvent.click(await sw(list, STROM));
    await waitFor(async () => expect(await sw(list, STROM)).toBeChecked());
    await userEvent.click(await sw(list, STROM));
    await screen.findByText(UNSURE);
    claimsNothing();
    await again();
    expect(await screen.findByText(READ_AGAIN)).toBeInTheDocument();
    expect(within(await rows()).queryByRole('switch', { checked: true })).toBeNull();
  });

  it('what somebody else did while the page did not know is what it shows then', async () => {
    const { elsewhere } = show(TEN, { lost: { apply_restored_agent_powers: 2 } });
    await userEvent.click(await sw(await rows(), STROM));
    await screen.findByText(UNSURE);
    elsewhere((was) => [...TEN.filter((r) => r.name === STROM), ...was]);
    await again();
    await screen.findByText(READ_AGAIN);
    expect(await sw(await rows(), STROM)).not.toBeChecked();
  });

  it('the list cannot be read again either: still no claim', async () => {
    let reads = 0;
    show(TEN, { lost: { apply_restored_agent_powers: 2 }, routes: { list_restored_agent_powers: (i) => (i.addable === undefined && (reads += 1) > 1 ? LOST : (undefined as never)) } });
    await userEvent.click(await sw(await rows(), STROM));
    await again();
    expect(await screen.findByText('Die Rechte konnten nicht geladen werden.')).toBeInTheDocument();
    claimsNothing();
  });

  it.each([
    ['setting', POWER.decide, 'settings_set'],
    ['autobook', POWER.rule, 'revoke_rule_autobook'],
    ['dial', POWER.dun, 'set_agent_dial'],
    ['grounding', POWER.contact, 'update_contact'],
    ['automation', POWER.letter, 'disable_automation_rule'],
    ['series', POWER.serie, 'update_recurring_schedule'],
    ['schedule', POWER.rent, 'set_vorlage_schedule'],
  ])('switching off a right of the kind %s is asked again until it is answered, and stands in the list again', async (_, right, verb) => {
    const { sent } = show([open(right as Right)], { lost: { [verb]: 2, reopen_restored_agent_powers: 2 } });
    await userEvent.click(within(await rows()).getAllByRole('switch')[0] as HTMLElement);
    await waitFor(async () => expect(within(await rows()).getAllByRole('switch')[0]).toBeChecked());
    await userEvent.click(within(await rows()).getAllByRole('switch')[0] as HTMLElement);
    await again();
    await waitFor(() => expect(sent('reopen_restored_agent_powers')).toHaveLength(2));
    claimsNothing();
    await again();
    await screen.findByText(READ_AGAIN);
    expect(within(await rows()).getAllByRole('switch')[0]).not.toBeChecked();
    expect(sent(verb)).toHaveLength(3);
    expect(keysOf(sent(verb))).toBe(1);
    expect(keysOf(sent('reopen_restored_agent_powers'))).toBe(1);
  });

  it('two writes without an answer: one press asks both, and nothing is claimed before both are answered', async () => {
    const { sent } = show([open(POWER.rule as Right), open(POWER.serie as Right), open(POWER.letter as Right)], { lost: { revoke_rule_autobook: 2, update_recurring_schedule: 3 } });
    const list = await rows();
    const names = [STROM, 'Wartung Kaffeemaschinen'];
    for (const name of names) await userEvent.click(await sw(list, name));
    for (const name of names) await waitFor(async () => expect(await sw(list, name)).toBeChecked());
    const both = [await sw(list, names[0] as string), await sw(list, names[1] as string)];
    act(() => both.forEach((x) => x.click()));
    await waitFor(() => expect([sent('revoke_rule_autobook').length, sent('update_recurring_schedule').length]).toEqual([2, 2]));
    await again();
    await waitFor(() => expect([sent('revoke_rule_autobook').length, sent('update_recurring_schedule').length]).toEqual([3, 3]));
    expect(screen.getByRole('button', { name: 'Nochmals' })).toBeInTheDocument();
    claimsNothing();
    await again();
    expect(await screen.findByText(READ_AGAIN)).toBeInTheDocument();
    expect(within(await rows()).queryByRole('switch', { checked: true })).toBeNull();
  });

  it('an older «Rückgängig» does not count any more after a lost answer, by button or by key', async () => {
    const { sent } = show(TEN, { lost: { set_agent_dial: 2 } });
    await userEvent.click(within(await rows()).getByRole('button', { name: /^\d+ erlauben$/ }));
    await screen.findByRole('button', { name: 'Rückgängig' });
    const on = within(await rows()).getAllByRole('switch', { checked: true }).length;
    expect(on).toBeGreaterThan(5);
    await userEvent.click(await sw(await rows(), 'Mahnen'));
    await screen.findByText(UNSURE);
    expect(screen.queryByRole('button', { name: 'Rückgängig' })).toBeNull();
    await userEvent.keyboard('{Control>}z{/Control}');
    await again();
    await screen.findByText(READ_AGAIN);
    await userEvent.keyboard('{Control>}z{/Control}');
    expect(screen.queryByText(/^Zurückgenommen/)).toBeNull();
    expect(sent('revoke_rule_autobook')).toHaveLength(0);
  });

  it('while the list is read again, the line stays and claims nothing', async () => {
    let answer: () => void = () => undefined;
    let reads = 0;
    show([open(POWER.rule as Right)], {
      lost: { leave_restored_agent_powers_off: 2 },
      routes: { list_members: NO({ error: 'capability_denied' }), list_restored_agent_powers: (i) => (i.addable === undefined && (reads += 1) > 1 ? (new Promise<RestResponse>((r) => (answer = () => r(OK({ powers: [], notShown: 2 })))) as never) : (undefined as never)) },
    });
    await userEvent.click(within(await rows()).getByRole('button', { name: 'Aus lassen' }));
    await again();
    await waitFor(() => expect(reads).toBe(2));
    expect(await line(/^Rechte des Agenten/)).toBeInTheDocument();
    claimsNothing();
    act(() => answer());
    // Two this person may not see are still off, so the line stays with them.
    expect(await line(/^2 Rechte des Agenten sind aus/)).toBeInTheDocument();
  });

  it('leaving them off is taken back without an answer: the list says what is open', async () => {
    show(TEN, { lost: { reopen_restored_agent_powers: 2 } });
    await userEvent.click(within(await rows()).getByRole('button', { name: 'Alle aus lassen' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await again();
    expect(await screen.findByText(READ_AGAIN)).toBeInTheDocument();
    expect(await line(/^9 Rechte des Agenten sind aus/)).toBeInTheDocument();
  });

  it('one switch that is refused does not keep the others from being opened again', async () => {
    const { sent } = show([open(POWER.rule as Right), open(POWER.serie as Right)], { routes: { revoke_rule_autobook: NO({ error: 'store_busy' }) } });
    await userEvent.click(within(await rows()).getByRole('button', { name: 'Alle erlauben' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(sent('reopen_restored_agent_powers')).toHaveLength(1));
    expect(sent('reopen_restored_agent_powers')[0]?.ids).toHaveLength(1);
  });

  it('nothing can be pressed before the list is read anew, so no older list meets a new act', async () => {
    let answer: () => void = () => undefined;
    let reads = 0;
    const { sent } = show(TEN, {
      lost: { apply_restored_agent_powers: 1 },
      then: { apply_restored_agent_powers: NO({ error: 'store_busy' }) },
      routes: { list_restored_agent_powers: (i) => (i.addable === undefined && (reads += 1) > 1 ? (new Promise<RestResponse>((r) => (answer = () => r(OK({ powers: TEN.slice(1) })))) as never) : (undefined as never)) },
    });
    await userEvent.click(await sw(await rows(), STROM));
    await waitFor(() => expect(reads).toBe(2));
    claimsNothing();
    expect(screen.queryByRole('button', { name: /erlauben/ })).toBeNull();
    act(() => answer());
    expect(await screen.findByText(READ_AGAIN)).toBeInTheDocument();
    expect(within(await rows()).getAllByRole('switch').length).toBeGreaterThan(5);
    expect(sent('apply_restored_agent_powers')).toHaveLength(2);
  });

  it('another limit whose second step has no answer: one press ends the whole act, and the list says what holds', async () => {
    const { sent } = show([open(POWER.rule as Right)], { lost: { reopen_restored_agent_powers: 2 } });
    await userEvent.click(await sw(await rows(), STROM));
    await waitFor(async () => expect(await sw(await rows(), STROM)).toBeChecked());
    await userEvent.click(within(await rows()).getByRole('button', { name: /ändern|Betrag|Limite/i }));
    const field = within(await rows()).getByRole('textbox');
    await userEvent.clear(field);
    await userEvent.type(field, '900{Enter}');
    await screen.findByText(UNSURE);
    claimsNothing();
    await again();
    expect(await screen.findByText(READ_AGAIN)).toBeInTheDocument();
    expect(sent('apply_restored_agent_powers')).toHaveLength(2);
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('«Alle aus lassen» without an answer: the line stays and claims nothing, and goes once the list says that nothing is left', async () => {
    const { sent } = show(TEN, { lost: { leave_restored_agent_powers_off: 2 } });
    await userEvent.click(within(await rows()).getByRole('button', { name: 'Alle aus lassen' }));
    await screen.findByText(UNSURE);
    claimsNothing();
    expect(await line(/^Rechte des Agenten/)).toBeInTheDocument();
    await again();
    expect(await screen.findByText(READ_AGAIN)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Rechte des Agenten/ })).toBeNull();
    expect(keysOf(sent('leave_restored_agent_powers_off'))).toBe(1);
  });
});

describe('adding and failing', () => {
  it('an added rule is given once with the typed limit, and not at all when its switch is pressed first', async () => {
    const hosting: Right = { kind: 'autobook', ref: 'std_9', name: 'Hosting, Muster Webdienst', ceiling: { amountMinor: 20000, currency: 'CHF' } };
    const { sent } = show([open(POWER.serie)], { offers: [hosting] });
    const list = await rows();
    const add = async () => {
      await userEvent.click(await within(list).findByRole('button', { name: 'Recht hinzufügen' }));
      await userEvent.click(screen.getByRole('menuitem', { name: /^Hosting/ }));
    };
    await add();
    await userEvent.click(await sw(list, 'Hosting, Muster Webdienst'));
    expect(within(list).queryByText('Hosting, Muster Webdienst')).toBeNull();
    expect(said(sent)).toEqual([]);
    await add();
    const field = within(list).getByRole('textbox');
    await userEvent.clear(field);
    await userEvent.type(field, '99.50{Enter}');
    await waitFor(() => expect(said(sent)).toEqual([[{ kind: 'autobook', ref: 'std_9', value: 9950 }]]));
    expect(await within(list).findByText('Bucht selbst bis CHF 99.50')).toBeInTheDocument();
    expect(sent('revoke_rule_autobook')).toHaveLength(0);
  });

  it('adds a right; an amount is typed before the engine is asked; switched off it is offered again', async () => {
    const hosting: Right = { kind: 'autobook', ref: 'std_9', name: 'Hosting, Muster Webdienst', ceiling: { amountMinor: 20000, currency: 'CHF' } };
    const plan: Right = { kind: 'schedule', ref: 'std_8', name: 'Abschreibung Röstmaschine', asks: [{ leg: 0, label: 'Abschreibung' }] };
    const blocked: Right = { kind: 'autobook', ref: 'std_7', name: 'Unverdient', blocked: { ok: false, error: 'autobook_not_earned' } as never };
    const { sent } = show([open(POWER.serie)], {
      offers: [hosting, plan, blocked],
      routes: { vorlage_schedules: OK({ schedules: [{ scheduleId: 'sch_new', liveVersionId: 'std_8', status: 'active' }] }) },
    });
    const list = await rows();
    await userEvent.click(await within(list).findByRole('button', { name: 'Recht hinzufügen' }));
    expect(screen.queryByRole('menuitem', { name: /Unverdient/ })).toBeNull();
    await userEvent.click(screen.getByRole('menuitem', { name: /^Hosting/ }));
    // A rule stands on with the limit it has earned, its amount open. It is given once, when the amount is left: Escape keeps the limit.
    expect(await sw(list, 'Hosting, Muster Webdienst')).toBeChecked();
    expect(within(list).getByText('nicht in der Sicherung')).toBeInTheDocument();
    expect(said(sent)).toEqual([]);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(said(sent)).toEqual([[{ kind: 'autobook', ref: 'std_9', value: 20000 }]]));
    expect(await sw(list, 'Hosting, Muster Webdienst')).toBeChecked();
    // Given, its limit is in force: another one would cost the rule the right it has earned.
    expect(within(list).queryByRole('button', { name: /^Hosting, .* ändern$/ })).toBeNull();
    await userEvent.click(within(list).getByRole('button', { name: 'Recht hinzufügen' }));
    // The menu opens below its button and looks as drawn.
    expect(screen.getByRole('menu')).toHaveClass('overflow-menu-list--below', 'overflow-menu-list--plain');
    await userEvent.click(screen.getByRole('menuitem', { name: /^Abschreibung/ }));
    // The amount is named by what it is: the leg's own word.
    await userEvent.type(within(list).getByRole('textbox', { name: 'Abschreibung, in CHF' }), '99.95{Enter}');
    await waitFor(() => expect((said(sent)[1] as { value: { asks: unknown } }[])[0]?.value.asks).toEqual({ 0: 9995 }));
    await userEvent.click(await sw(list, 'Abschreibung Röstmaschine'));
    await waitFor(() => expect(sent('clear_vorlage_schedule')).toMatchObject([{ scheduleId: 'sch_new' }]));
    await waitFor(() => expect(within(list).queryByText('Abschreibung Röstmaschine')).toBeNull());
  });

  it('a Dauerbuchung whose amounts are known is on at once; a leg named like its Vorlage is «Betrag»', async () => {
    const known: Right = { kind: 'schedule', ref: 'std_6', name: 'Leasing Lieferwagen', asks: [{ leg: 0, label: 'Leasing Lieferwagen', amountMinor: 45000 }], rhythm: { every: 'month', anchorDay: 10, start: '2027-01-01', end: null } };
    const same: Right = { kind: 'schedule', ref: 'std_5', name: 'Nebenkosten Lager', asks: [{ leg: 0, label: 'Nebenkosten Lager' }] };
    const rule: Right = { kind: 'setting', ref: 'access.restore_agent_powers', name: { en: 'Agent rights after a restore', 'de-CH': 'Rechte des Agenten nach dem Wiederherstellen' }, wider: ['as_backup'] };
    const { sent } = show([open(POWER.serie)], { offers: [known, same, rule] });
    const list = await rows();
    await userEvent.click(await within(list).findByRole('button', { name: 'Recht hinzufügen' }));
    // One word for a restore on this screen, as in the gear.
    expect(screen.getByRole('menuitem', { name: /^Rechte des Agenten nach dem Zurückspielen/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('menuitem', { name: /^Leasing/ }));
    await waitFor(() => expect(said(sent)).toHaveLength(1));
    expect((said(sent)[0] as { kind: string; ref: string; value: { asks: unknown } }[])[0]).toMatchObject({ kind: 'schedule', ref: 'std_6', value: { every: 'month', asks: { 0: 45000 } } });
    expect(within(list).queryByRole('textbox')).toBeNull();
    expect(await sw(list, 'Leasing Lieferwagen')).toBeChecked();
    await userEvent.click(within(list).getByRole('button', { name: 'Recht hinzufügen' }));
    await userEvent.click(screen.getByRole('menuitem', { name: /^Nebenkosten/ }));
    expect(within(list).getByRole('textbox', { name: 'Betrag, in CHF' })).toBeInTheDocument();
    expect(said(sent)).toHaveLength(1);
  });

  it('a Dauerbuchung of the list is not offered again by its Vorlage', async () => {
    const plan = open(ALL.find((r) => r.kind === 'schedule') as Right);
    show([plan], { offers: [{ kind: 'schedule', ref: 'std_rent', name: 'Miete Rösterei' }, POWER.contact] });
    const list = await rows();
    await userEvent.click(await within(list).findByRole('button', { name: 'Recht hinzufügen' }));
    expect(screen.getAllByRole('menuitem')).toHaveLength(1);
  });

  it('a list that does not load says so, can be tried again and copied', async () => {
    let fail = true;
    show(TEN, { routes: { list_restored_agent_powers: () => (fail ? NO({ error: 'store_busy' }) : undefined) } });
    const alert = await screen.findByText('Die Rechte konnten nicht geladen werden.');
    const holder = alert.closest('[role="alert"]') as HTMLElement;
    expect(within(holder).getByRole('button', { name: 'Meldung kopieren' })).toBeInTheDocument();
    fail = false;
    await userEvent.click(within(holder).getByRole('button', { name: 'Nochmals' }));
    expect(within(await rows()).getAllByRole('switch')).toHaveLength(9);
  });
});
