/**
 * The question in front of a restore, about the agent's rights (the owner's pick C of 24.12.2026): the card under `ask`, the columns
 * under `off` and `as_backup`, and what goes along with the restore. All data invented.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it } from 'vitest';

import { WorkspaceProvider, useWorkspaceId } from '../../app/workspace';
import type { Right } from '../../components/AgentRights';
import { ALL, CATALOG, POWER, rules } from '../../components/AgentRights/testing';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext } from '../../lib/capabilities';
import { TillClient, type RestResponse } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { resetSettingsCatalogForTests } from '../../lib/settings-index';
import { BackupsPage } from './BackupsPage';

type Input = Record<string, unknown>;
type Route = RestResponse | ((input: Input) => RestResponse);
const OK = (body: Input = {}): RestResponse => ({ status: 200, body: { ok: true, ...body } });
const NO = (body: Input): RestResponse => ({ status: 422, body: { ok: false, ...body } as never });

const BACKUP = { backupId: 'b1', kind: 'backup', artifactRef: '/support/backups/b1.tillbackup', byteSize: 2048, status: 'complete', createdBy: 'studio', createdAt: '2026-12-18T16:40:00.000Z', schemaVersion: 6, lastCheck: null };
const READ = { schemaVersion: 6, entryCount: 1284, balanceOk: true, format: 'sqlite_snapshot' };
const OFFERS: Right[] = [
  { kind: 'autobook', ref: 'std_9', name: 'Hosting, Muster Webdienst', ceiling: { amountMinor: 20000, currency: 'CHF' } },
  { kind: 'schedule', ref: 'std_8', name: 'Abschreibung Röstmaschine', asks: [{ leg: 0, label: 'Abschreibung' }] },
  { kind: 'series', ref: 'rec_9', name: 'Miete Schulungsraum' },
];

function Where() {
  const { pathname, search } = useLocation();
  return <p data-testid="where">{`${useWorkspaceId()} ${pathname}${search}`}</p>;
}

function show(rule: 'off' | 'ask' | 'as_backup', powers: readonly Right[], more: { offers?: Right[]; routes?: Record<string, Route>; can?: (c: string) => boolean } = {}) {
  const calls: [string, Input][] = [];
  const all: Record<string, Route> = {
    list_backups: OK({ backups: [BACKUP], bookDays: [], today: '2026-12-24', unsaved: { entries: 0, since: BACKUP.createdAt } }),
    backup_changes: OK({ counts: {}, total: 0, matching: 0, notCompared: [], postedDiffer: { total: 0, entries: [] }, changes: [] }),
    verify_backup: OK({ ...READ, agentPowers: { rule, powers, addable: more.offers ?? [], more: 0 } }),
    list_workspaces: OK({ workspaces: [{ workspaceId: 'ws_1', name: 'Muster Rösterei AG' }] }),
    settings_list: OK(CATALOG),
    create_backup: OK(),
    restore_backup: OK({ workspaceId: 'ws_new' }),
    ...more.routes,
  };
  render(
    <TillClientProvider
      client={
        new TillClient(async (action, input) => {
          calls.push([action, input as Input]);
          const route = all[action];
          return route === undefined ? { status: 404, body: { ok: false, error: 'unknown_action' } } : typeof route === 'function' ? route(input as Input) : route;
        })
      }
    >
      <I18nProvider>
        <WorkspaceProvider initialId="ws_1">
          <CapabilitiesContext.Provider value={{ can: more.can ?? (() => true), known: true, whoami: null } as never}>
            <MemoryRouter>
              <BackupsPage />
              <Where />
            </MemoryRouter>
          </CapabilitiesContext.Provider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { sent: (verb: string) => calls.filter(([v]) => v === verb).map(([, i]) => i) };
}
const open = async () => {
  await userEvent.click(await screen.findByRole('button', { name: 'Zurückspielen' }));
  return screen.findByRole('region', { name: /^Zurück auf den Stand vom/ });
};
const card = async () => within(await open()).findByRole('region', { name: 'Rechte des Agenten' });
const go = async () => {
  const ask = screen.getByRole('region', { name: /^Zurück auf den Stand vom/ });
  await waitFor(() => expect(within(ask).getByRole('button', { name: 'Zurückspielen' })).toBeEnabled());
  await userEvent.click(within(ask).getByRole('button', { name: 'Zurückspielen' }));
};
const toggle = (box: HTMLElement, name: string) => within(box).getByRole('switch', { name: `${name} wieder erlauben` });
const choices = (sent: (verb: string) => Input[]) => sent('restore_backup').at(-1)?.agentPowerChoices as { kind: string; ref: string; on: boolean; value?: unknown }[];

beforeEach(() => resetSettingsCatalogForTests());

describe('the question about the agent\'s rights', () => {
  it('shows each right with its kind, what it may do and a switch; a dial family never comes along', async () => {
    show('ask', ALL, { offers: OFFERS });
    const box = await card();
    expect(within(box).getByText('0 von 7 ein')).toBeInTheDocument();
    expect(within(box).getAllByRole('switch')).toHaveLength(7);
    expect(within(box).getAllByText('kommt nie mit')).toHaveLength(2);
    expect(within(box).getByRole('img', { name: 'Buchungsregel' })).toBeInTheDocument();
    for (const text of ["Bucht selbst bis CHF 1'250.00", 'Bucht selbst, monatlich', 'Stellt Rechnungen selbst aus', 'Läuft selbst', 'Liest Buchungen für Entwürfe', 'Ein', 'MWST einreichen']) expect(within(box).getByText(text)).toBeInTheDocument();
    expect(await within(box).findByText('Verwerfen und genehmigen')).toBeInTheDocument();
    // The rights say it themselves; neither column repeats them.
    expect(screen.queryByText('Freigaben des Agenten')).toBeNull();
    expect(await axe(box)).toHaveNoViolations();
  });

  it('sends every right as it was left, and only a changed value', async () => {
    const { sent } = show('ask', ALL);
    const box = await card();
    await userEvent.click(toggle(box, 'Strom, Stadtwerk Seeblick'));
    // A press on the row is a press on its switch.
    await userEvent.click(within(box).getByText('Wartung Kaffeemaschinen'));
    expect(within(box).getByText('2 von 7 ein')).toBeInTheDocument();
    await go();
    await waitFor(() => expect(sent('restore_backup')).toHaveLength(1));
    expect(choices(sent)).toEqual([
      { kind: 'autobook', ref: 'std_1', on: true },
      { kind: 'schedule', ref: 'sch_1', on: false },
      { kind: 'series', ref: 'rec_1', on: true },
      { kind: 'setting', ref: 'agent.decide_proposals', on: false },
      { kind: 'setting', ref: 'cash.agent_drafts_takings', on: false },
      { kind: 'automation', ref: 'aut_1', on: false },
      { kind: 'grounding', ref: 'con_1', on: false },
    ]);
  });

  it('allows them all in one press, and the button goes', async () => {
    const { sent } = show('ask', ALL);
    const box = await card();
    await userEvent.click(within(box).getByRole('button', { name: '7 erlauben' }));
    expect(within(box).getByText('7 von 7 ein')).toBeInTheDocument();
    expect(within(box).queryByRole('button', { name: /erlauben$/ })).toBeNull();
    await userEvent.click(toggle(box, 'Miete Rösterei'));
    expect(within(box).getByRole('button', { name: 'Alle erlauben' })).toBeInTheDocument();
    await go();
    await waitFor(() => expect(choices(sent).filter((c) => c.on)).toHaveLength(6));
  });

  it('changes an amount in its row: it switches the right on and says what it was', async () => {
    const { sent } = show('ask', ALL);
    const box = await card();
    await userEvent.click(within(box).getByRole('button', { name: /^Strom, .* ändern$/ }));
    const field = within(box).getByRole('textbox', { name: 'Bucht selbst bis, in CHF' });
    expect(field).toHaveValue("1'250.00");
    await userEvent.clear(field);
    await userEvent.type(field, '800,50{Enter}');
    expect(within(box).getByText('Bucht selbst bis CHF 800.50')).toBeInTheDocument();
    expect(within(box).getByText("in der Sicherung: CHF 1'250.00")).toBeInTheDocument();
    expect(toggle(box, 'Strom, Stadtwerk Seeblick')).toBeChecked();
    await go();
    await waitFor(() => expect(choices(sent)[0]).toEqual({ kind: 'autobook', ref: 'std_1', on: true, value: 80050 }));
  });

  it.each(['', '0', 'abc', '1.234', '-5'])('never takes «%s» for an amount', async (typed) => {
    const { sent } = show('ask', [POWER.rule, POWER.serie]);
    const box = await card();
    await userEvent.click(within(box).getByRole('button', { name: /^Strom, .* ändern$/ }));
    const field = within(box).getByRole('textbox');
    await userEvent.clear(field);
    if (typed !== '') await userEvent.type(field, typed);
    await userEvent.keyboard('{Enter}');
    expect(within(box).getByRole('textbox')).toHaveAttribute('aria-invalid', 'true');
    // Leaving the field gives the old amount back, and nothing was switched.
    await userEvent.click(screen.getByLabelText('Öffnet als eigene Firma'));
    expect(within(box).getByText("Bucht selbst bis CHF 1'250.00")).toBeInTheDocument();
    expect(within(box).getByText('0 von 2 ein')).toBeInTheDocument();
    await go();
    await waitFor(() => expect(choices(sent)).toEqual([{ kind: 'autobook', ref: 'std_1', on: false }, { kind: 'series', ref: 'rec_1', on: false }]));
  });

  it('Escape ends the typing, not the question', async () => {
    show('ask', [POWER.rule]);
    const box = await card();
    await userEvent.click(within(box).getByRole('button', { name: /^Strom, .* ändern$/ }));
    await userEvent.type(within(box).getByRole('textbox'), '9{Escape}');
    expect(within(box).queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('region', { name: /^Zurück auf den Stand vom/ })).toBeInTheDocument();
    expect(within(box).getByText('0 von 1 ein')).toBeInTheDocument();
    expect(within(box).queryByRole('button', { name: /erlauben$/ })).toBeNull();
  });

  it('a press on the switch while the amount is typed takes the amount, once', async () => {
    show('ask', [POWER.rule, POWER.serie]);
    const box = await card();
    await userEvent.click(within(box).getByRole('button', { name: /^Strom, .* ändern$/ }));
    await userEvent.clear(within(box).getByRole('textbox'));
    await userEvent.type(within(box).getByRole('textbox'), '900');
    await userEvent.click(toggle(box, 'Strom, Stadtwerk Seeblick'));
    expect(toggle(box, 'Strom, Stadtwerk Seeblick')).toBeChecked();
    expect(within(box).getByText('Bucht selbst bis CHF 900.00')).toBeInTheDocument();
  });

  it('a setting offers its own wider values, a Dauerbuchung its rhythms', async () => {
    const { sent } = show('ask', ALL);
    const box = await card();
    await userEvent.click(await within(box).findByRole('button', { name: 'Agent entscheidet Vorschläge, Verwerfen und genehmigen, ändern' }));
    expect(screen.getAllByRole('menuitemradio').map((x) => x.textContent)).toEqual(['Nur verwerfen', 'Verwerfen und genehmigen']);
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Nur verwerfen' }));
    expect(within(box).getByText('in der Sicherung: Verwerfen und genehmigen')).toBeInTheDocument();
    await userEvent.click(within(box).getByRole('button', { name: /^Miete Rösterei, .* ändern$/ }));
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Bucht selbst, jährlich' }));
    expect(within(box).getByText('in der Sicherung: Bucht selbst, monatlich')).toBeInTheDocument();
    // One value only is no choice.
    expect(within(box).queryByRole('button', { name: /^Tagesumsatz/ })).toBeNull();
    await go();
    await waitFor(() =>
      expect(choices(sent).filter((c) => c.on)).toEqual([
        { kind: 'schedule', ref: 'sch_1', on: true, value: { every: 'year' } },
        { kind: 'setting', ref: 'agent.decide_proposals', on: true, value: 'reject' },
      ]),
    );
  });

  it('adds a right the backup did not have; amounts are typed before it counts', async () => {
    const { sent } = show('ask', [POWER.rule], { offers: OFFERS });
    const box = await card();
    const add = async (name: RegExp) => {
      await userEvent.click(within(box).getByRole('button', { name: 'Recht hinzufügen' }));
      await userEvent.click(screen.getByRole('menuitem', { name }));
    };
    await add(/^Miete Schulungsraum/);
    expect(within(box).getByText('nicht in der Sicherung')).toBeInTheDocument();
    expect(within(box).getByText('1 von 2 ein')).toBeInTheDocument();
    await add(/^Hosting/);
    expect(within(box).getByRole('textbox')).toHaveValue('200.00');
    await userEvent.keyboard('{Enter}');
    await add(/^Abschreibung/);
    const field = within(box).getByRole('textbox', { name: 'Abschreibung, in CHF' });
    await userEvent.type(field, '1200{Enter}');
    expect(within(box).getByText('Bucht selbst, monatlich ab 01.01.2027')).toBeInTheDocument();
    // Everything offered is taken.
    expect(within(box).queryByRole('button', { name: 'Recht hinzufügen' })).toBeNull();
    // Switched off again, it is offered again and not sent.
    await userEvent.click(toggle(box, 'Miete Schulungsraum'));
    expect(within(box).queryByText('Miete Schulungsraum')).toBeNull();
    await go();
    await waitFor(() =>
      expect(choices(sent)).toEqual([
        { kind: 'autobook', ref: 'std_1', on: false },
        { kind: 'autobook', ref: 'std_9', on: true, value: 20000 },
        { kind: 'schedule', ref: 'std_8', on: true, value: { every: 'month', anchorDay: 1, start: '2027-01-01', asks: { 0: 120000 } } },
      ]),
    );
  });

  it('a right being added is dropped without its amount', async () => {
    show('ask', [POWER.rule], { offers: OFFERS });
    const box = await card();
    await userEvent.click(within(box).getByRole('button', { name: 'Recht hinzufügen' }));
    await userEvent.click(screen.getByRole('menuitem', { name: /^Abschreibung/ }));
    await userEvent.keyboard('{Enter}');
    expect(within(box).getByRole('textbox')).toHaveAttribute('aria-invalid', 'true');
    await userEvent.keyboard('{Escape}');
    expect(within(box).queryByText('Abschreibung Röstmaschine')).toBeNull();
    expect(within(box).getByText('0 von 1 ein')).toBeInTheDocument();
  });

  it('over twelve rights the kinds fold, each with a switch over its own', async () => {
    const { sent } = show('ask', [...rules(12), POWER.serie, POWER.dun]);
    const box = await card();
    const head = within(box).getByRole('button', { name: /^Buchungsregeln/ });
    expect(head).toHaveAttribute('aria-expanded', 'false');
    expect(within(box).queryByText('Regel 1')).toBeNull();
    const all = within(box).getByRole('switch', { name: 'Buchungsregeln, alle 12' });
    await userEvent.click(all);
    expect(all).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(head);
    await userEvent.click(toggle(box, 'Regel 3'));
    expect(all).toHaveAttribute('aria-checked', 'mixed');
    expect(head).toHaveTextContent('1 von 12 aus');
    expect(within(box).getByText('kommt nie mit')).toBeInTheDocument();
    await go();
    await waitFor(() => expect(choices(sent).filter((c) => c.on)).toHaveLength(11));
  });

  describe('a restore without an answer', () => {
    const LOST = { status: 0, body: { ok: false, error: 'transport_error' } } as never;
    const UNSURE = 'Keine Antwort. Ob es gespeichert ist, ist offen.';
    const company = (id: string) => ({ workspaceId: id, name: id, archived: false });
    /** `answers`: what comes back, call by call; the last one stays. `made`: from which call on the new company stands. */
    const lossy = (answers: unknown[], made = 1) => {
      let n = 0;
      const more = { busy: false };
      const shown = show('ask', [POWER.rule, POWER.serie], {
        routes: {
          restore_backup: () => (answers[(n += 1) - 1] ?? answers.at(-1)) as never,
          create_backup: () => (more.busy ? NO({ error: 'store_busy' }) : OK({ backupId: 'bak_new' })),
          list_workspaces: () => OK({ workspaces: [company('ws_1'), ...(n >= made ? [company('ws_9')] : [])] }),
        },
      });
      return { ...shown, more };
    };
    const keysOf = (sent: (verb: string) => Input[]) => new Set(sent('restore_backup').map((i) => i.idempotencyKey)).size;

    it('is asked once more by itself, under its key', async () => {
      const { sent } = lossy([LOST, OK({ workspaceId: 'ws_9' })]);
      await card();
      await go();
      await waitFor(() => expect(screen.queryByRole('region', { name: /^Zurück auf den Stand vom/ })).toBeNull());
      expect(sent('restore_backup')).toHaveLength(2);
      expect(keysOf(sent)).toBe(1);
      expect(screen.queryByText(UNSURE)).toBeNull();
    });

    it('is settled before anything else, whatever was answered, closed or saved meanwhile', async () => {
      const { sent, more } = lossy([LOST, LOST, NO({ error: 'store_busy' }), OK({ workspaceId: 'ws_9' })]);
      const box = await card();
      await go();
      expect(await screen.findByText(UNSURE)).toBeInTheDocument();
      const saves = sent('create_backup').length;
      // Another answer, and the file is locked: the open one is asked, and its refusal proves nothing, for the company stands.
      more.busy = true;
      await userEvent.click(toggle(box, 'Strom, Stadtwerk Seeblick'));
      await go();
      await waitFor(() => expect(sent('restore_backup')).toHaveLength(3));
      expect(await screen.findByText(UNSURE)).toBeInTheDocument();
      expect(screen.queryByText(/nichts geändert/)).toBeNull();
      await userEvent.click(screen.getByRole('button', { name: 'Abbrechen' }));
      await card();
      await go();
      await waitFor(() => expect(sent('restore_backup')).toHaveLength(4));
      expect(keysOf(sent)).toBe(1);
      expect(new Set(sent('restore_backup').map((i) => JSON.stringify(i))).size).toBe(1);
      expect(sent('create_backup')).toHaveLength(saves);
      await waitFor(() => expect(screen.queryByText(UNSURE)).toBeNull());
    });

    it('refused, and no new company stands: it was not made, and the refusal is said', async () => {
      const { sent } = lossy([LOST, LOST, NO({ error: 'store_busy' })], 99);
      await card();
      await go();
      await screen.findByText(UNSURE);
      await go();
      await waitFor(() => expect(screen.queryByText(UNSURE)).toBeNull());
      expect(screen.getByText(/nichts geändert/)).toBeInTheDocument();
      expect(sent('restore_backup')).toHaveLength(3);
    });
  });

  it('the same answer again is the same restore, another right is another one', async () => {
    const { sent } = show('ask', [POWER.rule, POWER.serie], { routes: { restore_backup: NO({ error: 'store_busy' }) } });
    const box = await card();
    await go();
    await waitFor(() => expect(sent('restore_backup')).toHaveLength(1));
    await go();
    await waitFor(() => expect(sent('restore_backup')).toHaveLength(2));
    await userEvent.click(toggle(box, 'Wartung Kaffeemaschinen'));
    await go();
    await waitFor(() => expect(sent('restore_backup')).toHaveLength(3));
    const [a, b, c] = sent('restore_backup').map((i) => i.idempotencyKey);
    expect(a).toBe(b);
    expect(c).not.toBe(a);
  });
});

describe('the two columns', () => {
  const fact = (what: string) => screen.getByText(what).closest('div')?.textContent;

  it('off: they do not come along, and there is no card and no answer about them', async () => {
    const { sent } = show('off', ALL);
    await open();
    expect(fact('Rechte des Agenten')).toBe('Rechte des Agenten9, aus');
    expect(screen.queryByRole('switch', { name: /wieder erlauben/ })).toBeNull();
    await go();
    await waitFor(() => expect(sent('restore_backup')).toHaveLength(1));
    expect(sent('restore_backup')[0]).not.toHaveProperty('agentPowerChoices');
  });

  it('as in the backup: they come back, the dial asks again', async () => {
    show('as_backup', ALL);
    await open();
    expect(fact('Rechte des Agenten')).toBe('Rechte des Agenten7 wie in der Sicherung');
    expect(fact('Mahnen, MWST einreichen')).toBe('Mahnen, MWST einreichenfragt wieder');
  });

  it('a backup without any says nothing about them', async () => {
    show('off', []);
    await open();
    expect(screen.queryByText('Rechte des Agenten')).toBeNull();
  });

  it('who may not be told still gets the question, in the words of before', async () => {
    show('off', [], { routes: { verify_backup: (i) => (i.agentPowers === true ? NO({ error: 'store_busy' }) : OK(READ)) } });
    await open();
    expect(fact('Freigaben des Agenten')).toBe('Freigaben des Agentenneu erteilen');
  });
});

describe('the message after the restore', () => {
  const done = async () => within((await screen.findByText(/ist bereit$/)).closest('[role="status"]') as HTMLElement);

  it('says how many are off, and leads to them in the new company', async () => {
    show('off', ALL, { routes: { restore_backup: OK({ workspaceId: 'ws_new', agentPowersOff: 9 }) } });
    await open();
    await go();
    const card = await done();
    expect(card.getByText('9 Rechte des Agenten sind aus')).toBeInTheDocument();
    expect(card.queryByText(/Im neuen Arbeitsbereich/)).toBeNull();
    await userEvent.click(card.getByRole('button', { name: 'Rechte ansehen' }));
    expect(screen.getByTestId('where')).toHaveTextContent('ws_new /attention?open=restored_agent_powers');
  });

  it('names a right that was wanted and refused, with the reason', async () => {
    const items = [
      { index: 0, kind: 'autobook', ref: 'std_new', refInBackup: 'std_1', ok: false, refusal: { ok: false, error: 'autobook_not_eligible', reason: 'changed' } },
      { index: 2, kind: 'series', ref: 'rec_new', refInBackup: 'rec_1', ok: true, as: 'on', verb: 'update_recurring_schedule' },
    ];
    show('ask', [POWER.rule, POWER.serie], { routes: { restore_backup: OK({ workspaceId: 'ws_new', agentPowersOff: 1, agentPowerChoices: items }) } });
    await userEvent.click(within(await card()).getByRole('button', { name: '2 erlauben' }));
    await go();
    const said = await done();
    expect(said.getByText('Strom, Stadtwerk Seeblick: Die Regel wurde geändert.')).toBeInTheDocument();
    expect(said.getByText('1 Recht des Agenten ist aus')).toBeInTheDocument();
  });

  it('when nothing is off it says what was given and offers no list', async () => {
    show('ask', [POWER.serie], { routes: { restore_backup: OK({ workspaceId: 'ws_new', agentPowerChoices: [{ index: 0, kind: 'series', ref: 'r', refInBackup: 'rec_1', ok: true, as: 'on', verb: 'x' }] }) } });
    await userEvent.click(toggle(await card(), 'Wartung Kaffeemaschinen'));
    await go();
    const said = await done();
    expect(said.getByText('1 Recht erlaubt')).toBeInTheDocument();
    expect(said.queryByRole('button', { name: 'Rechte ansehen' })).toBeNull();
    expect(said.getByRole('button', { name: 'Öffnen' })).toBeInTheDocument();
  });
});

describe('the rule in the gear', () => {
  const RULE = {
    key: 'access.restore_agent_powers',
    value: 'ask',
    default: 'off',
    overridden: true,
    owningCapability: 'manage_members',
    schema: { type: 'enum', values: ['off', 'ask', 'as_backup'] },
    presentation: { valueLabels: { off: { en: 'Switched off', 'de-CH': 'Ausgeschaltet' }, ask: { en: 'Ask each time', 'de-CH': 'Jedes Mal fragen' }, as_backup: { en: 'As in the backup', 'de-CH': 'Wie in der Sicherung' } } },
  };
  /** The engine's own two answers: what is stored is what the next read says. */
  const book = (store?: (input: Input) => RestResponse) => {
    let value = 'ask';
    return {
      settings_list: () => OK({ ...CATALOG, settings: [...CATALOG.settings, { ...RULE, value }] }),
      verify_backup: () => OK({ ...READ, agentPowers: { rule: value, powers: ALL, addable: [], more: 0 } }),
      settings_set: store ?? ((input: Input) => ((value = String(input.value)), OK({ key: input.key, value, overridden: true, changeId: 'ch_1' }))),
    };
  };
  const gear = async () => {
    await userEvent.click(await screen.findByRole('button', { name: 'Ansicht anpassen' }));
    return screen.findByRole('radiogroup', { name: 'Rechte des Agenten nach dem Zurückspielen' });
  };

  it('holds the three answers, stores the pressed one, and the open question follows it', async () => {
    const { sent } = show('ask', ALL, { routes: book() });
    await card();
    const group = await gear();
    expect(within(group).getAllByRole('radio').map((r) => r.textContent)).toEqual(['Ausgeschaltet', 'Jedes Mal fragen', 'Wie in der Sicherung']);
    expect(within(group).getByRole('radio', { name: 'Jedes Mal fragen' })).toBeChecked();
    expect(await axe(group)).toHaveNoViolations();
    await userEvent.click(within(group).getByRole('radio', { name: 'Jedes Mal fragen' }));
    expect(sent('settings_set')).toHaveLength(0);
    await userEvent.click(within(group).getByRole('radio', { name: 'Ausgeschaltet' }));
    expect(sent('settings_set')).toEqual([{ workspaceId: 'ws_1', key: 'access.restore_agent_powers', value: 'off', idempotencyKey: expect.any(String) as string }]);
    expect(within(group).getByRole('radio', { name: 'Ausgeschaltet' })).toBeChecked();
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Rechte des Agenten' })).toBeNull());
    expect(screen.getByText('9, aus')).toBeInTheDocument();
  });

  it('a refused change goes back to what holds and says why', async () => {
    show('ask', ALL, { routes: book(() => NO({ error: 'store_busy' })) });
    const group = await gear();
    await userEvent.click(within(group).getByRole('radio', { name: 'Wie in der Sicherung' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(within(group).getByRole('radio', { name: 'Jedes Mal fragen' })).toBeChecked();
  });

  it('is not offered to who may not change it', async () => {
    show('ask', ALL, { routes: book(), can: (c) => c !== 'manage_members' });
    await userEvent.click(await screen.findByRole('button', { name: 'Ansicht anpassen' }));
    await screen.findByRole('link', { name: 'Alle Einstellungen dieser Seite' });
    expect(screen.queryByRole('radiogroup', { name: /Rechte des Agenten/ })).toBeNull();
  });
});
