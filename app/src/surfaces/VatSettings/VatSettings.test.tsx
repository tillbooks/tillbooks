import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { ALLOW_ALL, CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
import { neverSettles, watchReads } from '../../test-transport';
import VatSettings from './index';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';
import taxCodesFixture from './tax-codes.fixture.json';
import vatReturnDe from '../VatReturn/messages.de-CH.json';
import vatReturnEn from '../VatReturn/messages.en.json';

/**
 * A canned-response transport: each action maps to a fixed RestResponse or a function of its input.
 * Anything unmapped answers 404, mirroring the real bridge for an unknown action.
 */
/**
 * A canned handler exactly as the transport calls it: the request input in, a RestResponse out.
 *
 * Spies are declared `vi.fn<CannedHandler>(...)` rather than bare `vi.fn(...)`, so that
 * `spy.mock.calls[0][0]` is the request the surface actually sent. Inferred from a zero-argument
 * implementation the calls tuple is empty, and every assertion about what the surface asked for is
 * a compile error the moment anyone type-checks this file.
 */
type CannedHandler = (input: Record<string, unknown>) => RestResponse;

type Canned = Record<string, RestResponse | CannedHandler>;

function fakeTransport(canned: Canned): Transport {
  return async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input) : entry;
  };
}

const ok = (data: Record<string, unknown> = {}): RestResponse => ({
  status: 200,
  body: { ok: true, ...data },
});

const reject = (error: string, status = 422): RestResponse => ({
  status,
  body: { ok: false, error },
});

const SEEDED_CODES = [
  { code: 'UST81', kind: 'output', rateBp: 810, formLine: '303', label: 'Normalsatz 8.1%' },
  { code: 'UST26', kind: 'output', rateBp: 260, formLine: '313', label: 'Reduziert 2.6%' },
  { code: 'UST38', kind: 'output', rateBp: 380, formLine: '343', label: 'Beherbergung 3.8%' },
  { code: 'VST-M', kind: 'input', rateBp: 810, formLine: '400', label: 'Vorsteuer Material' },
  { code: 'BEZUG', kind: 'reverse_charge', rateBp: 810, formLine: '383', label: 'Bezugsteuer' },
  { code: 'EXPORT0', kind: 'zero', rateBp: 0, formLine: '220', label: 'Export' },
  { code: 'UST77', kind: 'output', rateBp: 770, formLine: '302', label: 'Alt-Normalsatz 7.7%', active: false },
];

const effektivConfig = {
  method: 'effektiv',
  timing: 'soll',
  registered: true,
  vatNumber: 'CHE-123.456.788 MWST',
  saldoRates: [],
};

/**
 * The chart comes from the PINNED `list_accounts` recording, never from a literal typed here.
 *
 * `test/accounts/studio-list-accounts-fixture.test.mjs` exists because a hand-typed chart invents
 * ids (`acc_3200` for what the engine answers as `acc_28`), and the mapping assertions would then
 * agree with this file instead of with the chart.
 */
const ACCOUNTS = listAccountsFixture.accounts;

const idOf = (number: string) => {
  const row = ACCOUNTS.find((a) => a.number === number);
  if (row === undefined) throw new Error(`the recording carries no account ${number}`);
  return row.id;
};

const saldoConfig = {
  method: 'saldo',
  timing: 'ist',
  registered: true,
  saldoRates: [
    { position: 1, rateBp: 620, formLine: '323' },
    { position: 2, rateBp: 370, formLine: '333' },
  ],
  // F11. Without these the Tätigkeiten panel renders empty and every assertion about it is
  // satisfied by an absent surface.
  saldoActivities: [
    {
      activityId: 'restauration',
      name: 'Restauration',
      activityCode: null,
      position: 1,
      rateBp: 620,
      formLine: '323',
      accounts: [{ accountId: idOf('3200'), number: '3200', name: 'Erlöse aus Handelswaren' }],
    },
    {
      activityId: 'ablieferung',
      name: 'Ablieferung',
      activityCode: null,
      position: 2,
      rateBp: 370,
      formLine: '333',
      accounts: [{ accountId: idOf('3000'), number: '3000', name: 'Erlöse aus eigener Produktion' }],
    },
  ],
  saldoValidFrom: '2026-01-01',
  saldoDeclarationBasis: null,
  saldoDeclarationTaxPeriod: '2026',
};

/** One superseded approval and one open one, so the Bewilligungsverlauf has something to render. */
const SALDO_GENERATIONS = {
  generations: [
    {
      validFrom: '0001-01-01',
      validTo: '2025-12-31',
      createdAt: '2025-01-01T00:00:00.000Z',
      rates: [{ position: 1, rateBp: 530, formLine: '323' }],
      activities: [],
    },
    {
      validFrom: '2026-01-01',
      validTo: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      rates: saldoConfig.saldoRates,
      activities: saldoConfig.saldoActivities,
    },
  ],
  elections: [],
};

/** A register row's verb lives behind the row's one overflow (K-21): open it, then pick the item. */
async function chooseRowAction(code: string, item: string): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: `Aktionen für Code ${code}` }));
  await userEvent.click(screen.getByRole('menuitem', { name: item }));
}

/** The Saldosteuersätze editor's own section, for queries that must not reach the F11 panels. */
function saldoSection(): HTMLElement {
  const section = document.querySelector('.vat-saldo');
  if (section === null) throw new Error('the Saldosteuersätze section is not on screen');
  return section as HTMLElement;
}

function renderVat(canned: Canned, workspaceId: string | null = 'ws_test') {
  const client = new TillClient(fakeTransport(canned));
  return render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          {/* The no-workspace state links to /setup, so the surface needs a router in the tree. */}
          <MemoryRouter>
            <VatSettings />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

/**
 * THE FOUR READS THE SURFACE ACTUALLY MAKES, and why all four are now answered.
 *
 * `VatLoader` issues `vat_config`, `vat_codes`, `list_accounts` and `vat_saldo_generations` in one
 * `Promise.all`, and only the first is load-bearing: the other three degrade to empty rather than
 * blanking the panel. That degradation is correct behaviour and it was hiding this suite's own
 * blind spot. The canned transport answered `404 unknown_action` for anything it did not list, and
 * it listed neither `list_accounts` nor `vat_saldo_generations`, so the F11 panels rendered against
 * empty data and every test here stayed green whether the F11 surface worked or did not exist at
 * all. Feeding them real payloads is the difference between measuring the implementation and
 * assuming it. `noUnansweredReads` below is what stops the gap from reopening.
 */
/**
 * The measured-turnover sentence. Its figure is its own money span (t-money), so the sentence is
 * matched on the line's whole text rather than on one text node.
 */
const MEASURED_LINE = (_content: string, el: Element | null): boolean =>
  el?.classList.contains('vat-eligibility-figure') === true &&
  el.textContent === "Dein steuerbarer Umsatz 2025: CHF 312'400.00.";

/** The G17 eligibility read: measured, a real figure (never a fabricated zero). */
const ELIGIBILITY = ok({
  year: '2025',
  limits: { effectiveFrom: '2024-01-01', turnoverLimitMinor: 502_400_000, taxDueLimitMinor: 10_800_000 },
  measured: { turnoverMinor: 31_240_000, empty: false },
  unavailable: null,
});

const effektivCanned = (): Canned => ({
  vat_config: ok(effektivConfig),
  vat_codes: ok({ taxCodes: SEEDED_CODES }),
  list_accounts: ok({ accounts: ACCOUNTS }),
  vat_saldo_generations: ok({ generations: [], elections: [] }),
  vat_saldo_eligibility: ELIGIBILITY,
});

const saldoCanned = (): Canned => ({
  vat_config: ok(saldoConfig),
  vat_codes: ok({ taxCodes: SEEDED_CODES }),
  list_accounts: ok({ accounts: ACCOUNTS }),
  vat_saldo_generations: ok(SALDO_GENERATIONS),
  vat_saldo_eligibility: ELIGIBILITY,
});

/** A workspace that already HAS Ist stored (through the engine verb, an agent, or before D152). */
const effektivIstConfig = { ...effektivConfig, timing: 'ist' };

const effektivIstCanned = (): Canned => ({ ...effektivCanned(), vat_config: ok(effektivIstConfig) });

/** The three fixtures of the election read model (G17 §8b): they MUST decode to three states. */
const UNDECIDED_CONFIG = ok({ timing: 'soll', registered: false, saldoRates: [] });
const NOT_LIABLE_CONFIG = ok({ method: 'none', timing: 'soll', registered: false, saldoRates: [] });

describe('VatSettings, five states', () => {
  it('shows a loading skeleton while the config resolves', async () => {
    const transport = watchReads(neverSettles);
    const client = new TillClient(transport);
    render(
      <TillClientProvider client={client}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <VatSettings />
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    // The skeleton is the surface's first commit, so it proves nothing on its own: wait for the
    // config read to be genuinely in flight before calling this a loading state.
    await transport.started('vat_config');
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
  });

  it('renders the no-workspace state with a way out, and calls no ctx verb', async () => {
    const configSpy = vi.fn<CannedHandler>(() => ok(effektivConfig));
    renderVat({ vat_config: configSpy, vat_codes: ok({ taxCodes: [] }) }, null);
    expect(
      await screen.findByText('Richte zuerst einen Arbeitsbereich ein, um die MWST zu konfigurieren.'),
    ).toBeInTheDocument();
    // Not a wall: the state carries the link that fixes the reason it is showing.
    expect(screen.getByRole('link', { name: 'Arbeitsbereich einrichten' })).toHaveAttribute(
      'href',
      '/setup',
    );
    expect(configSpy).not.toHaveBeenCalled();
  });

  it('renders the explainer block as the empty state IFF the election is UNDECIDED, with BOTH answers (G17 §8b)', async () => {
    renderVat({
      vat_config: UNDECIDED_CONFIG,
      vat_codes: ok({ taxCodes: [] }),
    });
    expect(
      await screen.findByText('MWST ist für diesen Arbeitsbereich noch nicht aktiviert.'),
    ).toBeInTheDocument();
    // Both answers the election has, including the negative one (row 3.6).
    expect(screen.getByRole('button', { name: 'MWST aktivieren' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Nicht MWST-pflichtig' })).toBeInTheDocument();
    // The block marks its three concepts, at the cap: real buttons, never hover reveals.
    expect(screen.getByRole('button', { name: 'Begriff Saldosteuersatz' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Begriff Vereinbarte Entgelte (Soll)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Begriff Vereinnahmte Entgelte (Ist)' })).toBeInTheDocument();
    // The definition layer is behind a gesture: no concept BODY string in the initial DOM (row 8.1).
    expect(screen.queryByText(/Saldosteuersatzmethode rechnest du die MWST/)).not.toBeInTheDocument();
  });

  it('a marked term opens the concept panel over the same surface; Esc returns focus to the term (rows 1.1)', async () => {
    renderVat({ vat_config: UNDECIDED_CONFIG, vat_codes: ok({ taxCodes: [] }) });
    const term = await screen.findByRole('button', { name: 'Begriff Saldosteuersatz' });
    await userEvent.click(term);
    const dialog = await screen.findByRole('dialog', { name: 'Saldosteuersatz' });
    expect(dialog).toHaveTextContent(/Saldosteuersatzmethode/);
    // Structured citations, in the panel, never inline in the body.
    expect(within(dialog).getByRole('list', { name: 'Rechtsgrundlagen' })).toHaveTextContent('MWSTG Art. 37');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(term).toHaveFocus();
  });

  it('renders the DECIDED negative state (nicht MWST-pflichtig): no explainer, no nag, reversible in place', async () => {
    renderVat({ vat_config: NOT_LIABLE_CONFIG, vat_codes: ok({ taxCodes: [] }) });
    expect(await screen.findByText('Dieser Arbeitsbereich rechnet keine MWST ab.')).toBeInTheDocument();
    // The explainer block emits nothing: the decision exists (row 3.2).
    expect(screen.queryByText('MWST ist für diesen Arbeitsbereich noch nicht aktiviert.')).not.toBeInTheDocument();
    // Reversible from the same surface (row 3.6): MWST aktivieren stays visible.
    expect(screen.getByRole('button', { name: 'MWST aktivieren' })).toBeInTheDocument();
  });

  it('guidance copy is BYTE-IDENTICAL across roles once the action slot is stripped (rows 1.4/8.2, critic F13)', async () => {
    // The DoD phrase is "byte-identical strings", so the assertion compares the RENDERED SUBTREE,
    // not two hand-picked strings: a role-branched consequence line or binding-facts line anywhere
    // on the surface would fail this, which is exactly what the two-string version could not see.
    const viewer: Capabilities = {
      whoami: { actor: 'v', provisioned: true, isMember: true, memberId: 'm', userId: 'u', role: 'viewer', capabilities: [] },
      can: () => false,
      refresh: () => undefined,
    };
    const renderedTextAs = async (caps: Capabilities): Promise<{ text: string; hadActions: boolean }> => {
      const client = new TillClient(fakeTransport({ vat_config: UNDECIDED_CONFIG, vat_codes: ok({ taxCodes: [] }) }));
      const view = render(
        <TillClientProvider client={client}>
          <I18nProvider>
            <WorkspaceProvider initialId="ws_test">
              <CapabilitiesContext.Provider value={caps}>
                <MemoryRouter>
                  <VatSettings />
                </MemoryRouter>
              </CapabilitiesContext.Provider>
            </WorkspaceProvider>
          </I18nProvider>
        </TillClientProvider>,
      );
      await within(view.container).findByText('MWST ist für diesen Arbeitsbereich noch nicht aktiviert.');
      const actions = view.container.querySelectorAll('.vat-explainer-actions');
      const hadActions = actions.length > 0;
      for (const slot of actions) slot.remove();
      const text = view.container.textContent ?? '';
      view.unmount();
      return { text, hadActions };
    };

    const asViewer = await renderedTextAs(viewer);
    const asOwner = await renderedTextAs(ALLOW_ALL);
    // Identical words, different rights: the action slot is the ONE permitted difference.
    expect(asViewer.hadActions).toBe(false);
    expect(asOwner.hadActions).toBe(true);
    expect(asViewer.text.length).toBeGreaterThan(0);
    expect(asOwner.text).toBe(asViewer.text);
  });

  it('answers the election negatively: Nicht MWST-pflichtig posts method none, registered false', async () => {
    const configureSpy = vi.fn<CannedHandler>(() => ok());
    renderVat({
      vat_config: UNDECIDED_CONFIG,
      vat_codes: ok({ taxCodes: [] }),
      vat_configure: configureSpy,
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Nicht MWST-pflichtig' }));
    await waitFor(() => expect(configureSpy).toHaveBeenCalledOnce());
    expect(configureSpy.mock.calls[0][0]).toMatchObject({
      workspaceId: 'ws_test',
      method: 'none',
      timing: 'soll',
      registered: false,
    });
  });

  // US-A05.8: a method stands and nobody said that the company is registered.
  const OPEN = { registered: false, registrationOpen: true };
  const QUESTION = 'Ist dein Unternehmen MWST-pflichtig?';

  it('asks an open registration above the configuration, and «MWST-pflichtig» keeps the method and the timing', async () => {
    const configureSpy = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...effektivCanned(), vat_config: ok({ ...effektivIstConfig, ...OPEN }), vat_configure: configureSpy });
    const question = within(await screen.findByRole('group', { name: QUESTION }));
    expect(screen.getByRole('radio', { name: 'Effektiv' })).toBeChecked();
    expect(screen.queryByText('Dieser Arbeitsbereich rechnet keine MWST ab.')).toBeNull();
    await userEvent.click(question.getByRole('button', { name: 'MWST-pflichtig' }));
    await waitFor(() => expect(configureSpy).toHaveBeenCalledOnce());
    expect(configureSpy.mock.calls[0][0]).toMatchObject({ method: 'effektiv', timing: 'ist', registered: true });
  });

  // US-A05.9: the engine asks from which day a change counts, or why the old entry was wrong.
  const NEEDS_DAY = { changeStarts: ['2025-01-01', '2026-01-01', '2099-01-01'] };
  const DAY_TITLE = 'Ab wann gilt das?';
  const leave = async (answers: CannedHandler) => {
    const configureSpy = vi.fn<CannedHandler>(answers);
    renderVat({ ...effektivCanned(), vat_config: ok({ ...effektivConfig, ...OPEN }), vat_configure: configureSpy });
    const question = within(await screen.findByRole('group', { name: QUESTION }));
    await userEvent.click(question.getByRole('button', { name: 'Nicht MWST-pflichtig' }));
    return { configureSpy, dialog: within(await screen.findByRole('dialog', { name: DAY_TITLE })) };
  };
  const asksOnce = (code: string, correctionStarts: string[] = code === 'vat_method_change_undated' ? [] : ['start']): CannedHandler => (input) =>
    input.methodChange === undefined && input.methodCorrection === undefined ? { status: 422, body: { ok: false, error: code, ...NEEDS_DAY, correctionStarts } } : ok();

  it('asks from which day «Nicht MWST-pflichtig» counts and sends the next possible day with a fresh key', async () => {
    const { configureSpy, dialog } = await leave(asksOnce('vat_method_change_needs_day'));
    await userEvent.click(dialog.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(configureSpy).toHaveBeenCalledTimes(2));
    const [first, second] = configureSpy.mock.calls.map(([input]) => input as Record<string, unknown>);
    expect(second).toMatchObject({ method: 'none', registered: false, methodChange: { validFrom: '2099-01-01' } });
    expect(second!.idempotencyKey).not.toBe(first!.idempotencyKey);
  });

  it('takes «die bisherige Angabe war falsch» only with a reason', async () => {
    const { configureSpy, dialog } = await leave(asksOnce('vat_method_change_needs_day'));
    await userEvent.click(dialog.getByRole('radio', { name: /Die bisherige Angabe war falsch/ }));
    expect(dialog.getByRole('button', { name: 'Speichern' })).toBeDisabled();
    await userEvent.type(dialog.getByLabelText('Grund'), 'War nie eingetragen');
    await userEvent.click(dialog.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(configureSpy).toHaveBeenCalledTimes(2));
    expect(configureSpy.mock.calls[1]![0]).toMatchObject({ methodCorrection: { reason: 'War nie eingetragen', validFrom: 'start' } });
    expect(configureSpy.mock.calls[1]![0]).not.toHaveProperty('methodChange');
  });

  it('asks from where the right entry counts when a dated method stands, the latest first', async () => {
    const { configureSpy, dialog } = await leave(asksOnce('vat_method_change_needs_day', ['start', '2027-01-01']));
    await userEvent.click(dialog.getByRole('radio', { name: 'Die bisherige Angabe war falsch' }));
    const since = dialog.getByRole('combobox', { name: 'Gültig ab' });
    expect(since).toHaveTextContent('01.01.2027');
    await userEvent.click(since);
    await userEvent.click(await screen.findByRole('option', { name: 'Von Anfang an' }));
    await userEvent.type(dialog.getByLabelText('Grund'), 'Falscher Tag');
    await userEvent.click(dialog.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(configureSpy).toHaveBeenCalledTimes(2));
    expect(configureSpy.mock.calls[1]![0]).toMatchObject({ methodCorrection: { reason: 'Falscher Tag', validFrom: 'start' } });
  });

  it('the way back from «not registered» is asked for its day too, over a filed period (critic M1)', async () => {
    const configureSpy = vi.fn<CannedHandler>(asksOnce('vat_method_change_undated'));
    renderVat({ ...effektivCanned(), vat_config: ok({ method: 'none', timing: 'soll', registered: false, saldoRates: [] }), vat_configure: configureSpy, vat_seed_defaults: ok() });
    await userEvent.click(await screen.findByRole('button', { name: 'MWST aktivieren' }));
    const dialog = within(await screen.findByRole('dialog', { name: DAY_TITLE }));
    await userEvent.click(dialog.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(configureSpy).toHaveBeenCalledTimes(2));
    expect(configureSpy.mock.calls[1]![0]).toMatchObject({ method: 'effektiv', registered: true, methodChange: { validFrom: '2099-01-01' } });
  });

  it('offers only a day once a period is filed, and the other answer stands locked with its reason', async () => {
    const { dialog } = await leave((input) => (input.methodChange === undefined ? { status: 422, body: { ok: false, error: 'vat_method_change_undated', ...NEEDS_DAY, correctionStarts: [], filedMonths: ['2026-08', '2026-09'] } } : ok()));
    expect(dialog.getByRole('radio', { name: 'Die bisherige Angabe war falsch' })).toBeDisabled();
    expect(dialog.getByRole('img', { name: 'Bis 30.09.2026 ist eingereicht' })).toBeInTheDocument();
    expect(dialog.getByRole('radio', { name: 'Ab einem Tag' })).toBeChecked();
    expect(dialog.getByLabelText('Gültig ab')).toBeInTheDocument();
  });

  it('a new method in the form is asked for its day, and the day stands beside the method', async () => {
    const ask = asksOnce('vat_method_change_needs_day');
    const configureSpy = vi.fn<CannedHandler>((input) => (input.methodChange === undefined ? ask(input) : ok({ ...effektivConfig, methodValidFrom: '2099-01-01' })));
    renderVat({ ...saldoCanned(), vat_configure: configureSpy });
    await userEvent.click(await screen.findByRole('radio', { name: 'Effektiv' }));
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    const dialog = within(await screen.findByRole('dialog', { name: DAY_TITLE }));
    await userEvent.click(dialog.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(configureSpy).toHaveBeenCalledTimes(2));
    expect(configureSpy.mock.calls[1]![0]).toMatchObject({ method: 'effektiv', methodChange: { validFrom: '2099-01-01' } });
    expect(await screen.findByText('ab 01.01.2099')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('«Nicht MWST-pflichtig» on the open question saves the method none, and a refusal stays readable', async () => {
    const configureSpy = vi.fn<CannedHandler>(() => reject('vat_method_change_undated'));
    renderVat({ ...effektivCanned(), vat_config: ok({ ...effektivConfig, ...OPEN }), vat_configure: configureSpy });
    const question = within(await screen.findByRole('group', { name: QUESTION }));
    await userEvent.click(question.getByRole('button', { name: 'Nicht MWST-pflichtig' }));
    expect(configureSpy.mock.calls[0][0]).toMatchObject({ method: 'none', timing: 'soll', registered: false });
    expect(await question.findByRole('alert')).toBeInTheDocument();
  });

  it('a Saldo method without a rate cannot be confirmed on the question: the form takes the rate', async () => {
    renderVat({ ...effektivCanned(), vat_config: ok({ ...effektivConfig, method: 'saldo', saldoRates: [], ...OPEN }) });
    const question = within(await screen.findByRole('group', { name: QUESTION }));
    expect(question.queryByRole('button', { name: 'MWST-pflichtig' })).toBeNull();
    expect(question.getByRole('button', { name: 'Nicht MWST-pflichtig' })).toBeInTheDocument();
  });

  it('saving the form answers the open question too', async () => {
    renderVat({ ...effektivCanned(), vat_config: ok({ ...effektivConfig, ...OPEN }), vat_configure: ok() });
    await screen.findByRole('group', { name: QUESTION });
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(screen.queryByRole('group', { name: QUESTION })).toBeNull());
  });

  it('a registered company is asked nothing', async () => {
    renderVat(effektivCanned());
    await screen.findByRole('radio', { name: 'Effektiv' });
    expect(screen.queryByRole('group', { name: QUESTION })).toBeNull();
  });

  it('renders an error banner when vat_config rejects', async () => {
    renderVat({ vat_config: reject('invalid_input'), vat_codes: ok({ taxCodes: [] }) });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });

  it('renders a permission-denied padlock on permission_denied', async () => {
    renderVat({ vat_config: reject('permission_denied', 403), vat_codes: ok({ taxCodes: [] }) });
    expect(await screen.findByRole('heading', { name: 'Kein Zugriff' })).toBeInTheDocument();
    // The write controls are hidden, not shown-then-rejected.
    expect(screen.queryByRole('button', { name: 'Speichern' })).not.toBeInTheDocument();
  });

  it('renders the configured success face: the election as checked radios, no value pills (D152)', async () => {
    renderVat(effektivCanned());
    expect(await screen.findByRole('radio', { name: 'Effektiv' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Soll (vereinbart)' })).toBeChecked();
    // The two pills repeated the checked radios right below them (rule 3): gone.
    expect(screen.queryByText('Methode: Effektiv')).toBeNull();
    expect(screen.queryByText('Abrechnungsart: Soll (vereinbart)')).toBeNull();
    expect(document.querySelector('.vat-badge')).toBeNull();
  });

  it('has no axe violations on the configured success render', async () => {
    const { container } = renderVat(effektivCanned());
    await screen.findByRole('radio', { name: 'Effektiv' });
    // Audit the SETTLED render: the eligibility read resolves after mount, and axe on a
    // mid-transition DOM is the same nondeterminism the ask-set race had.
    await screen.findByText(MEASURED_LINE);
    const results = await axe(container, {
      rules: { region: { enabled: false }, 'page-has-heading-one': { enabled: false } },
    });
    expect(results).toHaveNoViolations();
  });
});

describe('VatSettings, Enable MWST', () => {
  it('configures and seeds on Enable', async () => {
    const configureSpy = vi.fn<CannedHandler>(() => ok());
    const seedSpy = vi.fn<CannedHandler>(() => ok());
    renderVat({
      vat_config: UNDECIDED_CONFIG,
      vat_codes: ok({ taxCodes: [] }),
      vat_configure: configureSpy,
      vat_seed_defaults: seedSpy,
    });
    await userEvent.click(await screen.findByRole('button', { name: 'MWST aktivieren' }));
    await waitFor(() => expect(configureSpy).toHaveBeenCalledOnce());
    expect(configureSpy.mock.calls[0][0]).toMatchObject({ workspaceId: 'ws_test', registered: true });
    await waitFor(() => expect(seedSpy).toHaveBeenCalledOnce());
  });
});

describe('VatSettings, method switch effektiv <-> saldo', () => {
  it('reveals the saldo editor only under method=saldo', async () => {
    renderVat(effektivCanned());
    await screen.findByRole('radio', { name: 'Effektiv' });
    // Effektiv: no saldo editor, but the tax-code register is shown.
    expect(screen.queryByRole('heading', { name: 'Saldosteuersätze' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Steuercodes' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('radio', { name: 'Saldosteuersatz' }));
    expect(await screen.findByRole('heading', { name: 'Saldosteuersätze' })).toBeInTheDocument();
    // Switching to saldo hides the effektiv-only tax-code register.
    expect(screen.queryByRole('heading', { name: 'Steuercodes' })).not.toBeInTheDocument();
  });

  it('shows every existing saldo row on the SAME ESTV Ziffer, because the form has one', async () => {
    renderVat(saldoCanned());
    await screen.findByRole('heading', { name: 'Saldosteuersätze' });
    // Scoped to the Saldosteuersätze section, which it was not before. Once the transport answers
    // `vat_saldo_generations` the Tätigkeiten panel renders its own Ziffern too, so the unscoped
    // query matched several nodes.
    const editor = within(saldoSection());
    // Both rates declare on 323. From 01.01.2025 the ESTV form's Steuerberechnung block has one Saldo
    // row per rate ERA and none per rate POSITION, and the split across the approved rates is carried
    // in the Beiblatt to Ziffern 322/323 (MWST-Info 12 Ziff. 18.1.4, A07 §3.1a).
    expect(editor.getAllByText('Ziffer 323')).toHaveLength(2);
    expect(editor.queryByText('Ziffer 333')).toBeNull();
    // Each rate picker carries its position aria-label.
    expect(screen.getByRole('combobox', { name: 'Saldosteuersatz 1' })).toHaveTextContent('6.2%');
    expect(screen.getByRole('combobox', { name: 'Saldosteuersatz 2' })).toHaveTextContent('3.7%');
  });
});

describe('VatSettings, N-rate saldo editing', () => {
  it('adds a 3rd rate that declares on Ziffer 323 like the others, with no special case', async () => {
    renderVat(saldoCanned());
    await screen.findByRole('heading', { name: 'Saldosteuersätze' });
    await userEvent.click(screen.getByRole('button', { name: 'Satz hinzufügen' }));
    const third = await screen.findByLabelText('Saldosteuersatz 3');
    expect(third).toBeInTheDocument();

    // A 3rd rate used to show "Keine feste Ziffer", because the pre-2025 form stopped at two rows.
    // It no longer does: MWSTV Art. 87 was repealed with effect 01.01.2025 and the Beiblatt splits
    // the Entgelt across "die verschiedenen SSS", so the third rate is as ordinary as the first.
    const editor = within(saldoSection());
    expect(editor.getAllByText('Ziffer 323')).toHaveLength(3);
    expect(screen.queryByText(/Keine feste Ziffer/)).toBeNull();
  });

  it('removes a saldo row', async () => {
    renderVat(saldoCanned());
    await screen.findByRole('heading', { name: 'Saldosteuersätze' });
    await userEvent.click(screen.getByRole('button', { name: 'Satz 2 entfernen' }));
    await waitFor(() => expect(screen.queryByLabelText('Saldosteuersatz 2')).not.toBeInTheDocument());
    expect(screen.getByLabelText('Saldosteuersatz 1')).toBeInTheDocument();
  });

  it('blocks a duplicate rate client-side and disables Save', async () => {
    // Rendered with NO Tätigkeit mapped, which is the shape this test has always had and the claim
    // it has always made: the rate editor flags the duplicate and Save goes disabled. The separate
    // test below covers what happens to the Tätigkeiten panel in the same state, and it is red.
    renderVat({ ...saldoCanned(), vat_config: ok({ ...saldoConfig, saldoActivities: [] }) });
    await screen.findByRole('heading', { name: 'Saldosteuersätze' });
    // Set rate 2 to the same value as rate 1 (620) -> duplicate.
    await userEvent.click(screen.getByRole('combobox', { name: 'Saldosteuersatz 2' }));
    await userEvent.click(within(screen.getByRole('listbox', { name: 'Saldosteuersatz 2' })).getByRole('option', { name: '6.2%' }));
    expect(await screen.findByText('Dieser Satz ist bereits erfasst.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Speichern' })).toBeDisabled();
  });

  it("a duplicate rate must not collide the Tätigkeit picker's option keys", async () => {
    /*
     * FAILING ON PURPOSE, AND IT NAMES A REAL DEFECT IN THE SURFACE.
     *
     * `VatConfigured` passes `chosenRates` to `ActivityEditor` as `approvedRates`, and
     * `chosenRates` is `rates.filter((r) => r > 0)` with no de-duplication (VatSettings.tsx:386,
     * :543). `ActivityEditor` then renders one `<option key={bp}>` per approved rate inside EVERY
     * Tätigkeit's rate picker (:845). So the moment an operator sets two Saldosteuersätze to the
     * same value, which the surface itself expects, flags inline and blocks with a disabled Save,
     * React gets two children with key `620` and logs "the behavior is unsupported".
     *
     * Two consequences, and the second is the one that matters on a tax form. The picker offers
     * "6.2%" twice with nothing to tell the two apart, and `saldoZifferForPosition(
     * approvedRates.indexOf(a.rateBp) + 1)` at :826 resolves BOTH duplicates to the FIRST
     * position, so a Tätigkeit sitting on the second 6.2% row renders Ziffer 323 where the row
     * itself is flagged as position 2. The Ziffer is what the turnover is declared under.
     *
     * The fix belongs in `VatSettings.tsx`, which this wave's testing pass does not own: pass
     * DISTINCT chosen rates to `ActivityEditor` (a `[...new Set(chosenRates)]` at the call site),
     * which repairs the key collision and the `indexOf` ambiguity in one move. Keying the option
     * by index alone would silence React and leave the wrong Ziffer.
     */
    renderVat(saldoCanned());
    await screen.findByText('Tätigkeiten');
    await userEvent.click(screen.getByRole('combobox', { name: 'Saldosteuersatz 2' }));
    await userEvent.click(within(screen.getByRole('listbox', { name: 'Saldosteuersatz 2' })).getByRole('option', { name: '6.2%' }));
    expect(await screen.findByText('Dieser Satz ist bereits erfasst.')).toBeInTheDocument();
    // The console guard in `src/test-console.ts` is what fails this test: React's duplicate-key
    // error is emitted during the render above. The assertion below is the human-readable half.
    //
    // Scoped to ONE Tätigkeit row's picker. The first draft counted every `<option>` in the
    // Saldosteuersätze section and found 22 against 11 distinct, which is just the ESTV ladder
    // rendered once per rate row and says nothing at all. Check the probe before reading a number
    // as the defect. The rate picker is the shared <Select> now, so its options paint only once open
    // and portal to <body>: open THIS row's combobox and read the offered rates by data-value.
    const row = document.querySelector('.vat-activity-row');
    expect(row).not.toBeNull();
    const picker = within(row as HTMLElement).getByRole('combobox');
    await userEvent.click(picker);
    const offered = screen
      .getAllByRole('option')
      .map((o) => o.getAttribute('data-value'))
      .filter((v) => v !== null && v !== '');
    expect(new Set(offered).size).toBe(offered.length);
  });

  it('sends the ordered saldo rates to vat_configure on save', async () => {
    const configureSpy = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...saldoCanned(), vat_configure: configureSpy });
    await screen.findByRole('heading', { name: 'Saldosteuersätze' });
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(configureSpy).toHaveBeenCalledOnce());
    expect(configureSpy.mock.calls[0][0]).toMatchObject({
      workspaceId: 'ws_test',
      method: 'saldo',
      timing: 'ist',
      saldoRates: [{ rateBp: 620 }, { rateBp: 370 }],
    });
  });

  it('surfaces the engine invalid_saldo_rate inline', async () => {
    renderVat({ ...saldoCanned(), vat_configure: reject('invalid_saldo_rate') });
    await screen.findByRole('heading', { name: 'Saldosteuersätze' });
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(await screen.findByText('Satz nicht auf der aktuellen ESTV-Liste.')).toBeInTheDocument();
  });
});

describe('VatSettings, the canned transport answers what the surface asks', () => {
  it('answers all four reads, so no panel can render empty and pass by accident', async () => {
    /*
     * THE GUARD OVER THIS FILE'S OWN BLIND SPOT, and the reason it is a test rather than a comment.
     *
     * `fakeTransport` answers `404 unknown_action` for any verb it does not list, and `VatLoader`
     * degrades three of its four reads to empty rather than blanking the surface. Those two correct
     * behaviours combined into one silent failure: this suite listed only `vat_config` and
     * `vat_codes`, so the F11 Tätigkeiten panel and the Bewilligungsverlauf rendered against empty
     * data and all 22 tests stayed green whether the F11 surface worked or did not exist at all.
     *
     * A suite that cannot fail is worse than no suite, because it is counted. This test watches the
     * calls the surface really makes and fails when the fixture does not answer one, which is the
     * only version of this that survives the next verb being added to the loader.
     */
    const asked: string[] = [];
    const canned = saldoCanned();
    const transport: Transport = async (action, input) => {
      asked.push(action);
      const entry = canned[action];
      if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
      return typeof entry === 'function' ? entry(input) : entry;
    };
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter>
              <VatSettings />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await screen.findByRole('heading', { name: 'Saldosteuersätze' });
    // DETERMINISM (the landing-gate race): the heading proves only the Promise.all loader settled.
    // `vat_saldo_eligibility` is fired by SaldoEligibility's own mount effect, so under parallel
    // load the ask-set assertion could run before that fifth read went out (expected 5, saw 4,
    // green isolated, red in the full studio suite). Await the DOM evidence that the read
    // COMPLETED, the measured-figure line the ELIGIBILITY fixture produces, before reading `asked`.
    await screen.findByText(MEASURED_LINE);

    expect([...asked].sort()).toEqual([
      'list_accounts',
      'vat_codes',
      'vat_config',
      'vat_saldo_eligibility',
      'vat_saldo_generations',
    ]);
    const unanswered = asked.filter((action) => canned[action] === undefined);
    expect(unanswered).toEqual([]);
  });
});

describe('VatSettings, the F11 panels, measured rather than assumed', () => {
  it('renders each Tätigkeit with its rate, its Ziffer and its mapped Ertragskonto', async () => {
    renderVat(saldoCanned());
    await screen.findByText('Tätigkeiten');

    expect(screen.getByLabelText('Name der Tätigkeit 1')).toHaveValue('Restauration');
    expect(screen.getByLabelText('Name der Tätigkeit 2')).toHaveValue('Ablieferung');

    // Exactly one Ertragskonto is CHECKED per Tätigkeit, and it is the one the config mapped.
    const rows = [...document.querySelectorAll('.vat-activity-row')];
    expect(rows).toHaveLength(2);
    // Read off the LABEL text, not off `input.value`. The checkbox carries no value attribute (the
    // surface keys the label by `accountId` and toggles by number), so a first draft asserting on
    // `.value` compared against jsdom's default `'on'` and failed against correct code.
    const checkedIn = (row: Element) =>
      [...row.querySelectorAll('label.vat-account')]
        .filter((l) => (l.querySelector('input[type=checkbox]') as HTMLInputElement).checked)
        .map((l) => l.textContent);
    expect(checkedIn(rows[0] as Element)).toEqual(['3200 Erlöse aus Handelswaren']);
    expect(checkedIn(rows[1] as Element)).toEqual(['3000 Erlöse aus eigener Produktion']);

    // Only INCOME accounts are offered: turnover is never booked on an expense account, so mapping
    // one to a Tätigkeit could only ever mislead. Derived from the recording, not restated.
    const income = ACCOUNTS.filter((a) => a.type === 'income' && !a.archived);
    expect(income.length).toBeGreaterThan(1);
    for (const a of income) expect(screen.getAllByText(`${a.number} ${a.name}`)).toHaveLength(rows.length);
    const expense = ACCOUNTS.find((a) => a.type === 'expense');
    expect(expense).toBeTruthy();
    expect(screen.queryByText(`${expense?.number} ${expense?.name}`)).toBeNull();
  });

  it('renders the Bewilligungsverlauf with the superseded approval closed and its rate intact', async () => {
    // Under Saldo no rate is stamped on a journal line, so this list is the only thing on any screen
    // that says what a filed period was computed with. An empty render is not a thinner panel here,
    // it is the evidence gone.
    renderVat(saldoCanned());
    await screen.findByText('Bewilligungsverlauf');
    expect(screen.getByText('Ab 01.01.2026, laufend')).toBeInTheDocument();
    expect(screen.getByText('01.01.0001 bis 31.12.2025')).toBeInTheDocument();
    // The rate, without a Ziffer: see A07 §3.1a. What this panel has to preserve is WHICH RATE a
    // filed period was computed with, and that is exactly what is asserted.
    // SCOPED to the history panel: '5.3%' is also an <option> in every rate picker.
    const rates = [...document.querySelectorAll('.vat-history-rates')].map((n) => n.textContent);
    expect(rates).toContain('5.3%');
  });

  it('does not render the Bewilligungsverlauf when the engine reports no approval', async () => {
    // The falsifiability half. Without this, the assertion above passes for a panel that renders its
    // heading unconditionally, which is exactly the shape the empty-fixture bug had.
    renderVat({ ...saldoCanned(), vat_saldo_generations: ok({ generations: [], elections: [] }) });
    await screen.findByRole('heading', { name: 'Saldosteuersätze' });
    expect(screen.queryByText('Bewilligungsverlauf')).toBeNull();
    expect(document.querySelectorAll('.vat-history-rates')).toHaveLength(0);
  });

  it('sends the elected Art. 88 Abs. 6 basis for the Steuerperiode', async () => {
    const electSpy = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...saldoCanned(), vat_saldo_declaration_basis: electSpy });
    await screen.findByText('Abrechnungsart der Steuerperiode 2026');
    await userEvent.click(screen.getByLabelText('Gesamter Umsatz zum höchsten Satz (Art. 88 Abs. 6)'));
    await waitFor(() => expect(electSpy).toHaveBeenCalledOnce());
    expect(electSpy.mock.calls[0][0]).toMatchObject({
      workspaceId: 'ws_test',
      taxPeriod: '2026',
      basis: 'highest_rate',
    });
  });

  it('sends the Tätigkeit mapping on an ordinary save, by account NUMBER', async () => {
    const configureSpy = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...saldoCanned(), vat_configure: configureSpy });
    await screen.findByText('Tätigkeiten');
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(configureSpy).toHaveBeenCalledOnce());
    expect(configureSpy.mock.calls[0][0]).toMatchObject({
      saldoRates: [{ rateBp: 620 }, { rateBp: 370 }],
      saldoActivities: [
        { activityId: 'restauration', name: 'Restauration', rateBp: 620, accounts: ['3200'] },
        { activityId: 'ablieferung', name: 'Ablieferung', rateBp: 370, accounts: ['3000'] },
      ],
    });
  });

  it('has no axe violations on the saldo render, where the F11 panels live', async () => {
    // The effektiv render is already audited above. Every control F11 added is on the SALDO render
    // and none of it was ever reached by that audit.
    const { container } = renderVat(saldoCanned());
    await screen.findByText('Bewilligungsverlauf');
    // Audit the SETTLED render (same reason as the effektiv audit above).
    await screen.findByText(MEASURED_LINE);
    expect(await axe(container)).toHaveNoViolations();
  });
});

/**
 * THE vat_configure WIRE, PINNED (D152 cognitive-load pass, statutory setting).
 *
 * The D152 pass changed how the election LOOKS (labels only, the sentences behind an (i)) and one
 * thing about what it allows: Ist can no longer be newly chosen from the Studio. Nothing about what
 * a save SENDS may move. These payloads are exact (`toEqual`, not `toMatchObject`), and this block
 * was committed and run green against the surface BEFORE the D152 change, then again after it, so
 * the two runs are the before/after diff of the wire: identical. D153 (04.10.2026) put one confirm in
 * front of the Ist-to-Soll save; the payload behind that confirm is still pinned exactly here.
 *
 * The Ist cases are the critical half. A workspace that already HAS `timing:'ist'` stored must
 * save `ist` back when the person leaves it alone, never a silent `soll`.
 */
/** The settled election: the method radios are on screen and the eligibility read has landed. */
async function settled(): Promise<void> {
  await screen.findByRole('radio', { name: 'Effektiv' });
  await screen.findByText(MEASURED_LINE);
}

async function saveAndCapture(spy: ReturnType<typeof vi.fn<CannedHandler>>): Promise<Record<string, unknown>> {
  await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
  await waitFor(() => expect(spy).toHaveBeenCalledOnce());
  return spy.mock.calls[0][0];
}

/**
 * Answer the D153 one-way confirm. Saving Soll over a STORED Ist asks first; the payload that the
 * confirm sends is the payload the save would have sent before D153 (pinned below).
 */
async function confirmLeaveIst(): Promise<void> {
  const dialog = await screen.findByRole('alertdialog', { name: 'Auf Soll wechseln?' });
  await userEvent.click(within(dialog).getByRole('button', { name: 'Fortfahren' }));
}

describe('VatSettings, the vat_configure payload is unchanged by D152', () => {
  it('a Soll workspace saved untouched sends exactly its stored election', async () => {
    const spy = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...effektivCanned(), vat_configure: spy });
    await settled();
    expect(await saveAndCapture(spy)).toEqual({
      workspaceId: 'ws_test',
      method: 'effektiv',
      timing: 'soll',
      registered: true,
      vatNumber: 'CHE-123.456.788 MWST',
      idempotencyKey: expect.any(String),
    });
  });

  it('an Ist workspace saved untouched sends ist back, never a silent soll', async () => {
    const spy = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...effektivIstCanned(), vat_configure: spy });
    await settled();
    expect(screen.getByRole('radio', { name: 'Ist (vereinnahmt)' })).toBeChecked();
    expect(await saveAndCapture(spy)).toEqual({
      workspaceId: 'ws_test',
      method: 'effektiv',
      timing: 'ist',
      registered: true,
      vatNumber: 'CHE-123.456.788 MWST',
      idempotencyKey: expect.any(String),
    });
  });

  it('an Ist workspace moved to Soll sends soll', async () => {
    const spy = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...effektivIstCanned(), vat_configure: spy });
    await settled();
    await userEvent.click(screen.getByRole('radio', { name: 'Soll (vereinbart)' }));
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    // D153: the one-way step asks first; the payload behind the confirm is the pre-D152 one, exact.
    await confirmLeaveIst();
    await waitFor(() => expect(spy).toHaveBeenCalledOnce());
    expect(spy.mock.calls[0][0]).toEqual({
      workspaceId: 'ws_test',
      method: 'effektiv',
      timing: 'soll',
      registered: true,
      vatNumber: 'CHE-123.456.788 MWST',
      idempotencyKey: expect.any(String),
    });
  });

  it('an Ist workspace moved to Soll and back sends ist: the stored state stays choosable', async () => {
    const spy = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...effektivIstCanned(), vat_configure: spy });
    await settled();
    await userEvent.click(screen.getByRole('radio', { name: 'Soll (vereinbart)' }));
    await userEvent.click(screen.getByRole('radio', { name: 'Ist (vereinnahmt)' }));
    expect((await saveAndCapture(spy)).timing).toBe('ist');
  });

  it('a Saldo workspace on Ist saved untouched sends its whole stored election', async () => {
    const spy = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...saldoCanned(), vat_configure: spy });
    await screen.findByText('Tätigkeiten');
    await screen.findByText(MEASURED_LINE);
    expect(await saveAndCapture(spy)).toEqual({
      workspaceId: 'ws_test',
      method: 'saldo',
      timing: 'ist',
      registered: true,
      idempotencyKey: expect.any(String),
      saldoRates: [{ rateBp: 620 }, { rateBp: 370 }],
      saldoActivities: [
        { activityId: 'restauration', name: 'Restauration', rateBp: 620, accounts: ['3200'] },
        { activityId: 'ablieferung', name: 'Ablieferung', rateBp: 370, accounts: ['3000'] },
      ],
    });
  });

  it('a Soll workspace moved to Saldosteuersatz with a rate sends the saldo election on soll', async () => {
    const spy = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...effektivCanned(), vat_configure: spy });
    await settled();
    await userEvent.click(screen.getByRole('radio', { name: 'Saldosteuersatz' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Satz hinzufügen' }));
    await userEvent.click(screen.getByRole('combobox', { name: 'Saldosteuersatz 1' }));
    await userEvent.click(screen.getByRole('option', { name: '6.2%' }));
    expect(await saveAndCapture(spy)).toEqual({
      workspaceId: 'ws_test',
      method: 'saldo',
      timing: 'soll',
      registered: true,
      vatNumber: 'CHE-123.456.788 MWST',
      idempotencyKey: expect.any(String),
      saldoRates: [{ rateBp: 620 }],
      saldoActivities: [],
    });
  });
});

/** The (i) card whose words include `text`: the shared Tooltip's role=tooltip bubble. */
function cardWith(text: string | RegExp): HTMLElement {
  const card = screen.getAllByRole('tooltip', { hidden: true }).find((el) =>
    typeof text === 'string' ? (el.textContent ?? '').includes(text) : text.test(el.textContent ?? ''),
  );
  if (card === undefined) throw new Error(`no (i) card holds ${String(text)}`);
  return card;
}

/** The config panel's words OUTSIDE the (i) cards: what a person reads at rest. */
function restingWords(): string[] {
  const panel = document.querySelector('.vat-panel');
  if (panel === null) throw new Error('the config panel is not on screen');
  const clone = panel.cloneNode(true) as HTMLElement;
  for (const card of clone.querySelectorAll('[role="tooltip"]')) card.remove();
  return (clone.textContent ?? '').split(/\s+/).filter((w) => /\p{L}/u.test(w));
}

describe('VatSettings, the election at rest (D152 cognitive load)', () => {
  it('shows labels only: every sentence and the MWSTG paragraphs sit in (i) cards, closed', async () => {
    renderVat(effektivCanned());
    await settled();
    // The resting panel is labels and one state line: Methode, Effektiv, Saldosteuersatz,
    // Abrechnungsart, Soll (vereinbart), "Ist: rechnet TILL noch nicht", MWST-Nummer, Speichern.
    expect(restingWords().length).toBeLessThanOrEqual(16);
    // Each sentence still exists, word for word, inside a closed card.
    for (const sentence of [
      'Du rechnest die MWST auf deinem Umsatz zum gesetzlichen Satz ab und ziehst die Vorsteuer separat ab.',
      'Du rechnest den Umsatz zu einem von der ESTV bewilligten Satz ab.',
      'Die MWST wird fällig, wenn du die Rechnung stellst',
      'Ein Wechsel gilt erst ab Beginn einer Steuerperiode.',
      'Die gewählte Abrechnungsart musst du mindestens eine Steuerperiode behalten.',
    ]) {
      expect(cardWith(sentence)).not.toHaveClass('is-open');
    }
    // The measured eligibility comparison moved into the Saldo card with its figure.
    expect(cardWith("Dein steuerbarer Umsatz 2025: CHF 312'400.00.")).toHaveTextContent(/Zulässig bis/);
  });

  it('keeps every MWSTG article reference, each in the card it anchors', async () => {
    renderVat(effektivCanned());
    await settled();
    expect(cardWith('MWSTG Art. 37 Abs. 1 und 4')).toHaveTextContent(/Ein Wechsel gilt erst ab Beginn/);
    expect(cardWith('MWSTG Art. 39 Abs. 3')).toHaveTextContent(/mindestens eine Steuerperiode behalten/);
    expect(cardWith('MWSTG Art. 39 Abs. 2')).toHaveTextContent(/nur nach vereinbarten Entgelten \(Soll\)/);
  });

  it('each radio names its sentence as its description, the group its binding facts', async () => {
    renderVat(effektivCanned());
    await settled();
    expect(screen.getByRole('radio', { name: 'Effektiv' })).toHaveAccessibleDescription(
      'Du rechnest die MWST auf deinem Umsatz zum gesetzlichen Satz ab und ziehst die Vorsteuer separat ab.',
    );
    expect(screen.getByRole('radio', { name: 'Soll (vereinbart)' })).toHaveAccessibleDescription(
      /Die MWST wird fällig, wenn du die Rechnung stellst/,
    );
    expect(screen.getByRole('radiogroup', { name: 'Methode' })).toHaveAccessibleDescription(/MWSTG Art\. 37 Abs\. 1 und 4/);
    expect(screen.getByRole('radiogroup', { name: 'Abrechnungsart' })).toHaveAccessibleDescription(/MWSTG Art\. 39 Abs\. 3/);
  });

  it('opens an (i) card on keyboard focus and closes it on Escape', async () => {
    renderVat(effektivCanned());
    await settled();
    const trigger = screen.getByRole('button', { name: 'Wann ein Wechsel der Methode gilt' });
    const card = cardWith('MWSTG Art. 37 Abs. 1 und 4');
    expect(card).not.toHaveClass('is-open');
    act(() => trigger.focus());
    expect(card).toHaveClass('is-open');
    await userEvent.keyboard('{Escape}');
    expect(card).not.toHaveClass('is-open');
  });

  it('a Soll workspace cannot newly choose Ist: no Ist radio, the one line with its (i) instead', async () => {
    renderVat(effektivCanned());
    await settled();
    expect(screen.queryByRole('radio', { name: 'Ist (vereinnahmt)' })).toBeNull();
    const timing = screen.getByRole('radiogroup', { name: 'Abrechnungsart' });
    expect(within(timing).getAllByRole('radio')).toHaveLength(1);
    expect(screen.getByText('Ist: rechnet TILL noch nicht')).toBeInTheDocument();
    // Its (i) explains both what Ist is and why TILL does not offer it.
    expect(screen.getByRole('button', { name: 'Warum TILL Ist noch nicht rechnet' })).toBeInTheDocument();
    expect(cardWith('Die MWST wird fällig, wenn die Zahlung eingeht.')).toHaveTextContent(/MWSTG Art\. 39 Abs\. 2/);
    // Not the stored-state warning: this workspace is on Soll.
    expect(document.querySelector('.vat-ist-line--stored')).toBeNull();
  });

  it('an Ist workspace shows its stored Ist truthfully: checked, with the standing warning line', async () => {
    renderVat(effektivIstCanned());
    await settled();
    expect(screen.getByRole('radio', { name: 'Ist (vereinnahmt)' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Soll (vereinbart)' })).not.toBeChecked();
    const line = document.querySelector('.vat-ist-line--stored');
    expect(line).not.toBeNull();
    expect(line).toHaveTextContent('Ist: rechnet TILL noch nicht');
    // The 44-word limitation is no longer a standing paragraph: it is the line's (i) card.
    expect(cardWith(/nur nach vereinbarten Entgelten \(Soll\)/).closest('.vat-ist-line--stored')).not.toBeNull();
    expect(screen.getByRole('radio', { name: 'Ist (vereinnahmt)' })).toHaveAccessibleDescription(
      /Die MWST wird fällig, wenn die Zahlung eingeht/,
    );
  });

  it('once a save lands Soll on an Ist workspace, Ist cannot be chosen again', async () => {
    const spy = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...effektivIstCanned(), vat_configure: spy });
    await settled();
    await userEvent.click(screen.getByRole('radio', { name: 'Soll (vereinbart)' }));
    // Before the save the stored Ist is still choosable (the move can be undone).
    expect(screen.getByRole('radio', { name: 'Ist (vereinnahmt)' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await confirmLeaveIst();
    await waitFor(() => expect(spy).toHaveBeenCalledOnce());
    expect(spy.mock.calls[0][0].timing).toBe('soll');
    await screen.findByText('Gespeichert');
    // The engine now holds Soll, so the Ist radio is gone and the line is the plain fact again.
    expect(screen.queryByRole('radio', { name: 'Ist (vereinnahmt)' })).toBeNull();
    expect(document.querySelector('.vat-ist-line--stored')).toBeNull();
    // A Soll-to-Soll save asks nothing: there is no one-way step left to confirm.
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(spy.mock.calls[1][0].timing).toBe('soll');
  });

  it('a REFUSED save leaves the stored Ist in place, still checked and still choosable', async () => {
    const spy = vi.fn<CannedHandler>(() => reject('invalid_vat_number'));
    renderVat({ ...effektivIstCanned(), vat_configure: spy });
    await settled();
    await userEvent.click(screen.getByRole('radio', { name: 'Soll (vereinbart)' }));
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await confirmLeaveIst();
    await waitFor(() => expect(spy).toHaveBeenCalledOnce());
    await screen.findByText('Format muss CHE-###.###.### MWST sein.');
    // Nothing landed, so the engine still holds Ist and the surface still says so.
    expect(screen.getByRole('radio', { name: 'Ist (vereinnahmt)' })).toBeInTheDocument();
    expect(document.querySelector('.vat-ist-line--stored')).not.toBeNull();
  });

  it('a failed eligibility read offers its retry beside the Saldo (i); an unmeasurable one does not', async () => {
    let calls = 0;
    renderVat({
      ...effektivCanned(),
      vat_saldo_eligibility: () => {
        calls += 1;
        return calls === 1 ? reject('internal_error', 500) : ELIGIBILITY;
      },
    });
    await screen.findByRole('radio', { name: 'Effektiv' });
    const retry = await screen.findByRole('button', { name: 'Erneut versuchen' });
    expect(cardWith('Der Umsatz konnte nicht geladen werden.')).toBeInTheDocument();
    await userEvent.click(retry);
    await screen.findByText(MEASURED_LINE);
    expect(screen.queryByRole('button', { name: 'Erneut versuchen' })).toBeNull();
  });

  it('an engine that cannot measure (an Ist workspace) gets the words and no standing retry', async () => {
    renderVat({
      ...effektivIstCanned(),
      vat_saldo_eligibility: ok({ year: '2025', measured: null, unavailable: { reason: 'ist' } }),
    });
    await screen.findByRole('radio', { name: 'Effektiv' });
    await waitFor(() => expect(cardWith('Der Umsatz konnte nicht geladen werden.')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Erneut versuchen' })).toBeNull();
  });

  it('D153: leaving a stored Ist asks first; Cancel writes nothing and keeps Ist selected', async () => {
    const spy = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...effektivIstCanned(), vat_configure: spy });
    await settled();
    await userEvent.click(screen.getByRole('radio', { name: 'Soll (vereinbart)' }));
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Auf Soll wechseln?' });
    expect(dialog).toHaveAccessibleDescription('Nach dem Speichern kannst du Ist hier nicht mehr wählen. Fortfahren?');
    // Nothing is written while the question stands.
    expect(spy).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(spy).not.toHaveBeenCalled();
    expect(screen.getByRole('radio', { name: 'Ist (vereinnahmt)' })).toBeChecked();
    expect(document.querySelector('.vat-ist-line--stored')).not.toBeNull();
    // A save after the cancel is an untouched Ist save: no question, ist on the wire.
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(spy).toHaveBeenCalledOnce());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(spy.mock.calls[0][0]).toEqual({
      workspaceId: 'ws_test',
      method: 'effektiv',
      timing: 'ist',
      registered: true,
      vatNumber: 'CHE-123.456.788 MWST',
      idempotencyKey: expect.any(String),
    });
  });

  it('D153: Escape on the confirm is a Cancel too: nothing written, Ist kept', async () => {
    const spy = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...effektivIstCanned(), vat_configure: spy });
    await settled();
    await userEvent.click(screen.getByRole('radio', { name: 'Soll (vereinbart)' }));
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await screen.findByRole('alertdialog', { name: 'Auf Soll wechseln?' });
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(spy).not.toHaveBeenCalled();
    expect(screen.getByRole('radio', { name: 'Ist (vereinnahmt)' })).toBeChecked();
  });

  it('D153: an untouched save on a Soll workspace and an untouched Ist save never ask', async () => {
    const spy = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...effektivCanned(), vat_configure: spy });
    await settled();
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(spy).toHaveBeenCalledOnce());
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('F2: a save that moves off Ist re-measures, so the Saldo (i) does not stay unavailable', async () => {
    let stored: 'ist' | 'soll' = 'ist';
    const eligibilitySpy = vi.fn<CannedHandler>(() =>
      stored === 'ist' ? ok({ year: '2025', measured: null, unavailable: { reason: 'ist' } }) : ELIGIBILITY,
    );
    renderVat({
      ...effektivIstCanned(),
      vat_saldo_eligibility: eligibilitySpy,
      vat_configure: (input) => {
        stored = input.timing === 'ist' ? 'ist' : 'soll';
        return ok();
      },
    });
    await screen.findByRole('radio', { name: 'Effektiv' });
    await waitFor(() => expect(cardWith('Der Umsatz konnte nicht geladen werden.')).toBeInTheDocument());
    expect(eligibilitySpy).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('radio', { name: 'Soll (vereinbart)' }));
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await confirmLeaveIst();
    await screen.findByText('Gespeichert');
    // Re-measured after the timing landed: the figure replaces the unavailable line.
    await screen.findByText(MEASURED_LINE);
    expect(eligibilitySpy).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Der Umsatz konnte nicht geladen werden.')).toBeNull();
  });

  it('F2: a save that leaves the timing as it was does not re-measure', async () => {
    const eligibilitySpy = vi.fn<CannedHandler>(() => ELIGIBILITY);
    const spy = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...effektivCanned(), vat_saldo_eligibility: eligibilitySpy, vat_configure: spy });
    await settled();
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await screen.findByText('Gespeichert');
    expect(eligibilitySpy).toHaveBeenCalledTimes(1);
  });

  it('has no axe violations on an Ist workspace at rest', async () => {
    const { container } = renderVat(effektivIstCanned());
    await settled();
    const results = await axe(container, {
      rules: { region: { enabled: false }, 'page-has-heading-one': { enabled: false } },
    });
    expect(results).toHaveNoViolations();
  });
});

describe('VatSettings, save confirmation (D33 defect 1)', () => {
  it('shows and KEEPS the "Gespeichert" confirmation after a config save, with no skeleton flash', async () => {
    // LOADING-PROOF-EXEMPT: A success-path test that names the skeleton only to assert its ABSENCE
    // after a save. It reads the saved config before it asserts, so a surface that never read would
    // fail earlier.
    //
    // The read still answers the ORIGINAL config (timing: ist). Under the old behaviour the save
    // ran a full surface reload that flipped to the skeleton and remounted the panel: the edited
    // timing reverted and the just-set "Gespeichert" line was unmounted the instant it rendered.
    // (Since D152 Ist cannot be newly chosen, so the edit is the other direction: Ist to Soll.)
    const configureSpy = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...effektivIstCanned(), vat_configure: configureSpy });
    await screen.findByRole('radio', { name: 'Effektiv' });

    // Edit the config, then save.
    await userEvent.click(screen.getByRole('radio', { name: 'Soll (vereinbart)' }));
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await confirmLeaveIst();
    await waitFor(() => expect(configureSpy).toHaveBeenCalledOnce());

    // The confirmation is actually observable.
    expect(await screen.findByText('Gespeichert')).toBeInTheDocument();

    // It SURVIVES: no reload, so a tick later the line is still there, no loading skeleton has
    // appeared (nothing carries aria-busy), and the edited Soll timing is kept rather than reverted.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByText('Gespeichert')).toBeInTheDocument();
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
    expect(screen.getByRole('radio', { name: 'Soll (vereinbart)' })).toBeChecked();
  });

  it('does NOT re-read the surface on a config save (the panel stays mounted)', async () => {
    const configSpy = vi.fn<CannedHandler>(() => ok(effektivConfig));
    const configureSpy = vi.fn<CannedHandler>(() => ok());
    renderVat({
      vat_config: configSpy,
      vat_codes: ok({ taxCodes: SEEDED_CODES }),
      vat_configure: configureSpy,
    });
    await screen.findByRole('radio', { name: 'Effektiv' });
    expect(configSpy).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(configureSpy).toHaveBeenCalledOnce());

    // The config read is NOT fired a second time: the save persists via vat_configure and the panel
    // keeps its own state, exactly like the Setup surface's per-panel saved line.
    expect(configSpy).toHaveBeenCalledTimes(1);
  });
});

describe('VatSettings, vat number', () => {
  it('surfaces invalid_vat_number inline on the UID field', async () => {
    renderVat({ ...effektivCanned(), vat_configure: reject('invalid_vat_number') });
    await screen.findByRole('radio', { name: 'Effektiv' });
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(await screen.findByText('Format muss CHE-###.###.### MWST sein.')).toBeInTheDocument();
  });

  it('says that a digit is wrong when the form is right', async () => {
    renderVat({ ...effektivCanned(), vat_configure: { status: 422, body: { ok: false, error: 'invalid_vat_number', reason: 'check_digit' } } });
    await screen.findByRole('radio', { name: 'Effektiv' });
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(await screen.findByText(/Letzte Ziffer passt nicht/)).toBeInTheDocument();
    expect(screen.queryByText(/Format muss/)).toBeNull();
  });
});

describe('VatSettings, tax-code register', () => {
  it('lists each code with its ESTV Ziffer and status', async () => {
    renderVat(effektivCanned());
    await screen.findByRole('heading', { name: 'Steuercodes' });
    const ust81Row = screen.getByText('UST81').closest('tr') as HTMLElement;
    expect(within(ust81Row).getByText('303')).toBeInTheDocument();
    expect(within(ust81Row).getByText('Umsatzsteuer')).toBeInTheDocument();
    expect(within(ust81Row).getByText('8.1%')).toBeInTheDocument();
    expect(within(ust81Row).getByText('aktiv')).toBeInTheDocument();
    // The archived legacy code coexists, marked archived, with a Reactivate control (never an
    // Archive one: it is already archived).
    const ust77Row = screen.getByText('UST77').closest('tr') as HTMLElement;
    expect(within(ust77Row).getByText('archiviert')).toBeInTheDocument();
    await userEvent.click(within(ust77Row).getByRole('button', { name: 'Aktionen für Code UST77' }));
    expect(screen.getByRole('menuitem', { name: 'Reaktivieren' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Archivieren' })).not.toBeInTheDocument();
  });

  it('seeds default codes from the empty register', async () => {
    const seedSpy = vi.fn<CannedHandler>(() => ok());
    renderVat({
      vat_config: ok(effektivConfig),
      vat_codes: ok({ taxCodes: [] }),
      vat_seed_defaults: seedSpy,
    });
    await screen.findByRole('heading', { name: 'Steuercodes' });
    await userEvent.click(screen.getByRole('button', { name: 'Standardcodes anlegen' }));
    await waitFor(() => expect(seedSpy).toHaveBeenCalledOnce());
    expect(seedSpy.mock.calls[0][0]).toMatchObject({ workspaceId: 'ws_test' });
  });

  it('archives an active code via vat_code_deactivate after a confirm (never deletes)', async () => {
    const archiveSpy = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...effektivCanned(), vat_code_deactivate: archiveSpy });
    await screen.findByRole('heading', { name: 'Steuercodes' });
    // The row button only opens the confirm; the write happens on the dialog's confirm action.
    await chooseRowAction('UST81', 'Archivieren');
    const dialog = await screen.findByRole('alertdialog');
    expect(archiveSpy).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Archivieren' }));
    await waitFor(() => expect(archiveSpy).toHaveBeenCalledOnce());
    expect(archiveSpy.mock.calls[0][0]).toMatchObject({ workspaceId: 'ws_test', code: 'UST81' });
  });

  it('erf-V8: archiving names the accounts that still propose the code', async () => {
    renderVat({ ...effektivCanned(), vat_code_deactivate: () => ok({ code: 'UST81', stillProposedBy: [{ accountId: 'a1', number: '3200', name: 'Warenertrag' }, { accountId: 'a2', number: '3400', name: 'Dienstleistungsertrag' }] }) });
    await screen.findByRole('heading', { name: 'Steuercodes' });
    await chooseRowAction('UST81', 'Archivieren');
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Archivieren' }));
    expect(await screen.findByText('Code UST81 wird noch vorgeschlagen bei 3200 Warenertrag, 3400 Dienstleistungsertrag. Gib diesen Konten einen anderen Code.')).toBeInTheDocument();
  });

  it('V2: a new code with a name that is taken shows what stands and overwrites only on a yes', async () => {
    const save = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...effektivCanned(), vat_code_upsert: save });
    await screen.findByRole('heading', { name: 'Steuercodes' });
    await userEvent.click(screen.getByRole('button', { name: /Steuercode hinzufügen|Code hinzufügen/ }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Code' }), ' UST81');
    await userEvent.type(screen.getByPlaceholderText('8.1'), '2.6');
    await userEvent.type(screen.getByPlaceholderText('303'), '313');
    const form = screen.getByRole('textbox', { name: 'Code' }).closest('form') as HTMLElement;
    await userEvent.click(within(form).getByRole('button', { name: 'Speichern' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'UST81 gibt es schon' });
    expect(within(dialog).getByText('Heute: Umsatzsteuer, 8.1%, Ziffer 303. Neu: Umsatzsteuer, 2.6%, Ziffer 313.')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    expect(save).not.toHaveBeenCalled();
    await userEvent.click(within(form).getByRole('button', { name: 'Speichern' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Überschreiben' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]![0]).toMatchObject({ code: 'UST81', rateBp: 260, formLine: '313', ifExists: 'replace' });
  });

  it('V2: an archived code says so, keeps its name when none is typed, and codes that cannot be read save nothing', async () => {
    const save = vi.fn<CannedHandler>(() => ok());
    const list = vi.fn<CannedHandler>(() => ok({ taxCodes: [{ code: 'ALT', kind: 'output', rateBp: 770, formLine: '302', label: 'Alter Satz', active: false, validFrom: '2018-01-01' }] }));
    renderVat({ ...effektivCanned(), vat_codes: list, vat_code_upsert: save });
    await screen.findByRole('heading', { name: 'Steuercodes' });
    await userEvent.click(screen.getByRole('button', { name: 'Code hinzufügen' }));
    const form = within(screen.getByRole('textbox', { name: 'Code' }).closest('form') as HTMLElement);
    await userEvent.type(form.getByRole('textbox', { name: 'Code' }), 'ALT');
    await userEvent.type(form.getByPlaceholderText('8.1'), '8.1');
    await userEvent.type(form.getByPlaceholderText('303'), '303');
    list.mockImplementationOnce(() => reject('workspace_not_found', 404));
    await userEvent.click(form.getByRole('button', { name: 'Speichern' }));
    expect(await form.findByRole('alert')).toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();
    await userEvent.click(form.getByRole('button', { name: 'Speichern' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(dialog.getByText('Heute: Umsatzsteuer, 7.7%, Ziffer 302, archiviert. Neu: Umsatzsteuer, 8.1%, Ziffer 303.')).toBeInTheDocument();
    await userEvent.click(dialog.getByRole('button', { name: 'Überschreiben' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]![0]).toMatchObject({ code: 'ALT', rateBp: 810, label: 'Alter Satz', validFrom: '2018-01-01' });
  });

  it('V5: a box the form does not have is said beside «Speichern», and the form keeps what was typed', async () => {
    renderVat({ ...effektivCanned(), vat_code_upsert: () => reject('tax_code_not_on_form', 422) });
    await screen.findByRole('heading', { name: 'Steuercodes' });
    await userEvent.click(screen.getByRole('button', { name: 'Code hinzufügen' }));
    const form = screen.getByRole('textbox', { name: 'Code' }).closest('form') as HTMLElement;
    await userEvent.type(within(form).getByRole('textbox', { name: 'Code' }), 'NEU');
    await userEvent.type(within(form).getByPlaceholderText('303'), '999');
    await userEvent.click(within(form).getByRole('button', { name: 'Speichern' }));
    expect(await within(form).findByText(/kennt das amtliche MWST-Formular für diese Art nicht/)).toBeInTheDocument();
    expect(within(form).getByPlaceholderText('303')).toHaveValue('999');
  });

  it('US-A05.6: a code without tax takes its own words per language, and shows what the paper says today', async () => {
    const save = vi.fn<CannedHandler>(() => ok());
    const words = { de: 'Steuerbefreit (Art. 23 MWSTG)', fr: 'Exonéré', it: 'Esente', en: 'Zero-rated' };
    const codes = SEEDED_CODES.map((c) => (c.code === 'EXPORT0' ? { ...c, paperWords: words, paperText: { fr: 'Exportation' } } : c));
    renderVat({ ...effektivCanned(), vat_codes: ok({ taxCodes: codes }), vat_code_upsert: save });
    await screen.findByRole('heading', { name: 'Steuercodes' });
    await chooseRowAction('EXPORT0', 'Text auf dem Beleg');
    const dialog = await screen.findByRole('dialog', { name: 'Text auf dem Beleg für EXPORT0' });
    const german = within(dialog).getByLabelText('Deutsch');
    expect(german).toHaveAttribute('placeholder', words.de);
    expect(within(dialog).getByLabelText('Französisch')).toHaveValue('Exportation');
    await userEvent.type(german, 'Ausfuhr');
    await userEvent.tab();
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0]).toMatchObject({ code: 'EXPORT0', kind: 'zero', rateBp: 0, formLine: '220', label: 'Export', paperText: { de: 'Ausfuhr' } });
    expect(save.mock.calls[0][0].paperText, 'the French one is not touched').toEqual({ de: 'Ausfuhr' });
  });

  it('cancelling the archive confirm writes nothing', async () => {
    const archiveSpy = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...effektivCanned(), vat_code_deactivate: archiveSpy });
    await screen.findByRole('heading', { name: 'Steuercodes' });
    await chooseRowAction('UST81', 'Archivieren');
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(archiveSpy).not.toHaveBeenCalled();
  });

  it('reactivates an archived code via vat_code_reactivate with no confirm (the restorative mirror)', async () => {
    const reactivateSpy = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...effektivCanned(), vat_code_reactivate: reactivateSpy });
    await screen.findByRole('heading', { name: 'Steuercodes' });
    // Reactivating is the safe direction: it writes straight away, no alertdialog.
    await chooseRowAction('UST77', 'Reaktivieren');
    await waitFor(() => expect(reactivateSpy).toHaveBeenCalledOnce());
    expect(reactivateSpy.mock.calls[0][0]).toMatchObject({ workspaceId: 'ws_test', code: 'UST77' });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  async function openRateChange(spy: ReturnType<typeof vi.fn<CannedHandler>>) {
    renderVat({ ...effektivCanned(), vat_rate_change: spy });
    await screen.findByRole('heading', { name: 'Steuercodes' });
    await userEvent.click(screen.getByRole('button', { name: 'Mehr' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Satzänderung prüfen' }));
    return screen.findByRole('dialog', { name: 'Satzänderung prüfen' });
  }
  const today = { normalBp: 810, reducedBp: 260, accommodationBp: 380 };

  it('US-A05.7: a day and a rate are compared on leaving the field, and the list goes with the fields it answers', async () => {
    const row = { status: 'sent', contactId: 'c1', contactName: 'Kundin Muster', taxCode: 'UST81', oldRateBp: 810, newRateBp: 850, currency: 'CHF', netMinor: 100000 };
    const spy = vi.fn<CannedHandler>((input) =>
      input.effectiveFrom === undefined
        ? ok({ change: null, currentRates: today, rows: [], total: 0 })
        : ok({
            change: { effectiveFrom: '2030-01-01', newRates: { normalBp: 850, reducedBp: 260, accommodationBp: 380 } },
            currentRates: today,
            rows: [
              { ...row, kind: 'quote', id: 'q1', label: 'OF-1', reason: 'no_date', from: null, to: null, taxDifferenceMinor: 400 },
              { ...row, kind: 'order', id: 'o1', label: 'AU-1', reason: 'no_date', from: null, to: null, taxDifferenceMinor: 400 },
              { ...row, kind: 'sales_order', id: 'so1', label: 'SO-1', reason: 'no_date', from: null, to: null, taxDifferenceMinor: 400 },
              { ...row, kind: 'series', id: 's1', label: 'Abo', reason: 'spans', from: '2029-07-01', to: '2030-06-30', taxDifferenceMinor: null },
            ],
            total: 4,
          }),
    );
    const dialog = await openRateChange(spy);
    const normal = within(dialog).getByLabelText('Normal, %');
    await waitFor(() => expect(normal).toHaveAttribute('placeholder', '8.1'));
    // A day alone compares nothing: the engine is asked once, for the next change on its table.
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Gültig ab/ }), '01.01.2030');
    await userEvent.click(normal);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(within(dialog).queryByRole('table')).toBeNull();
    await userEvent.type(normal, '8.5');
    expect(spy, 'nothing is asked while typing').toHaveBeenCalledTimes(1);
    await userEvent.tab();
    expect(await within(dialog).findByRole('link', { name: /Offerte OF-1/ })).toHaveAttribute('href', '/documents/q1');
    expect(within(dialog).getByRole('link', { name: /Auftrag AU-1/ })).toHaveAttribute('href', '/documents/o1');
    expect(within(dialog).getByRole('link', { name: /Auftrag SO-1/ })).toHaveAttribute('href', '/sales-orders');
    expect(spy.mock.calls[1][0]).toMatchObject({ effectiveFrom: '2030-01-01', normalBp: 850 });
    expect(spy.mock.calls[1][0]).not.toHaveProperty('reducedBp');
    expect(within(dialog).getAllByText('ohne Datum')).toHaveLength(3);
    expect(within(dialog).getByText('aufzuteilen')).toBeInTheDocument();
    // The rate taken away takes the list away.
    await userEvent.clear(normal);
    await userEvent.tab();
    await waitFor(() => expect(within(dialog).queryByRole('link')).toBeNull());
  });

  it('US-A05.7: a day that is not ahead is said at its field', async () => {
    const spy = vi.fn<CannedHandler>((input) =>
      input.effectiveFrom === undefined ? ok({ change: null, currentRates: today, rows: [], total: 0 }) : { status: 400, body: { ok: false, error: 'invalid_input', field: 'effectiveFrom', reason: 'not_in_the_future' } },
    );
    const dialog = await openRateChange(spy);
    await userEvent.type(within(dialog).getByLabelText('Normal, %'), '8.5');
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Gültig ab/ }), '01.01.2020');
    await userEvent.tab();
    expect(await within(dialog).findByText('Wähle einen Tag nach heute.')).toBeInTheDocument();
    expect(within(dialog).queryByRole('table')).toBeNull();
  });

  it('US-A05.6: a sentence is stored on leaving its field, one language at a time, and «Rückgängig» takes it back', async () => {
    const codes = effektivCanned();
    const spy = vi.fn<CannedHandler>(() => ok());
    renderVat({
      ...codes,
      vat_codes: () => ok({ taxCodes: [{ code: 'AUSLAND0', kind: 'zero', rateBp: 0, formLine: '221', label: 'Ausland', active: true, paperWords: { de: 'Leistung im Ausland (Art. 7 und 8 MWSTG)', fr: 'f', it: 'i', en: 'e' } }] }),
      vat_code_upsert: spy,
    });
    await screen.findByRole('heading', { name: 'Steuercodes' });
    await chooseRowAction('AUSLAND0', 'Text auf dem Beleg');
    const dialog = await screen.findByRole('dialog', { name: 'Text auf dem Beleg für AUSLAND0' });
    const german = within(dialog).getByLabelText('Deutsch');
    expect(german).toHaveAttribute('placeholder', 'Leistung im Ausland (Art. 7 und 8 MWSTG)');
    expect(within(dialog).queryByRole('button', { name: 'Speichern' })).toBeNull();
    await userEvent.click(german);
    await userEvent.tab();
    expect(spy, 'nothing written, nothing stored').not.toHaveBeenCalled();
    await userEvent.type(german, 'Eigener Satz{Enter}');
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    expect(spy.mock.calls[0][0]).toMatchObject({ code: 'AUSLAND0', kind: 'zero', paperText: { de: 'Eigener Satz' } });
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    expect(spy.mock.calls[1][0].paperText).toEqual({ de: '' });
    await waitFor(() => expect(german).toHaveValue(''));
    // Escape leaves the field too.
    await userEvent.type(within(dialog).getByLabelText('Englisch'), 'Own words');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(3));
    expect(spy.mock.calls[2][0].paperText).toEqual({ en: 'Own words' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('upserts a new code via vat_code_upsert', async () => {
    const upsertSpy = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...effektivCanned(), vat_code_upsert: upsertSpy });
    await screen.findByRole('heading', { name: 'Steuercodes' });
    await userEvent.click(screen.getByRole('button', { name: 'Code hinzufügen' }));
    await userEvent.type(screen.getByLabelText('Code', { selector: ':not(th)' }), 'UST81-NEW');
    await userEvent.type(screen.getByLabelText('Satz in %'), '8.1');
    await userEvent.type(screen.getByLabelText('Ziffer', { selector: ':not(th)' }), '303');
    // The add form's own Save (the second Speichern on the page) submits the upsert.
    const forms = screen.getAllByRole('button', { name: 'Speichern' });
    await userEvent.click(forms[forms.length - 1]);
    await waitFor(() => expect(upsertSpy).toHaveBeenCalledOnce());
    expect(upsertSpy.mock.calls[0][0]).toMatchObject({
      workspaceId: 'ws_test',
      code: 'UST81-NEW',
      kind: 'output',
      rateBp: 810,
      formLine: '303',
    });
  });
});

/**
 * The rate of a new code is typed the way a person says it, in percent, and stored as it always was, in basis
 * points (8.1 -> 810). K-58 had made the basis points explicit («Satz (Basispunkte)», 810 = 8.1%), which still
 * asked a bookkeeper to know a developer's unit. The wire contract is unchanged.
 */
describe('the tax-code rate is typed in percent and stored in basis points', () => {
  /** The add form's own Save is the LAST Speichern button on the page. */
  function addFormSave(): HTMLElement {
    const saves = screen.getAllByRole('button', { name: 'Speichern' });
    return saves[saves.length - 1];
  }

  async function openForm() {
    const upsertSpy = vi.fn<CannedHandler>(() => ok());
    renderVat({ ...effektivCanned(), vat_code_upsert: upsertSpy });
    await screen.findByRole('heading', { name: 'Steuercodes' });
    await userEvent.click(screen.getByRole('button', { name: 'Code hinzufügen' }));
    await userEvent.type(screen.getByLabelText('Code', { selector: ':not(th)' }), 'NEU');
    return { upsertSpy, rate: screen.getByLabelText('Satz in %') };
  }

  it('asks for percent and names no basis points anywhere', async () => {
    const { rate } = await openForm();
    expect(rate).toHaveAttribute('placeholder', '8.1');
    expect(document.body.textContent).not.toMatch(/Basispunkt|810/);
  });

  it.each([
    ['2.6', 260],
    ['3.8', 380],
    ['8.1', 810],
    ['8,1', 810],
    ['', 0],
  ])('typed %j is sent as %i', async (typed, bp) => {
    const { upsertSpy, rate } = await openForm();
    if (typed !== '') await userEvent.type(rate, typed);
    await userEvent.click(addFormSave());
    await waitFor(() => expect(upsertSpy).toHaveBeenCalledOnce());
    expect(upsertSpy.mock.calls[0][0]).toMatchObject({ code: 'NEU', rateBp: bp });
  });

  const RANGE = 'Bitte einen Satz von 0 bis 100 eingeben, zum Beispiel 8.1.';
  const DECIMALS = 'Höchstens zwei Nachkommastellen, zum Beispiel 8.25.';

  it.each([
    ['810', RANGE],
    ['acht', RANGE],
    ['-8.1', RANGE],
    ['8.1.1', RANGE],
    ['8.111', DECIMALS],
  ])('%j is refused on leaving the field, by the limit it breaks, and nothing is sent', async (typed, message) => {
    const { upsertSpy, rate } = await openForm();
    await userEvent.type(rate, typed);
    await userEvent.tab();
    const error = screen.getByText(message);
    expect(rate).toHaveAttribute('aria-invalid', 'true');
    expect(rate.getAttribute('aria-describedby')).toContain(error.id);
    expect(addFormSave()).toBeDisabled();
    await userEvent.click(addFormSave());
    expect(upsertSpy).not.toHaveBeenCalled();
  });

  it('a rate half typed («8.») is not called wrong, and going back to correct one takes the error away', async () => {
    const { upsertSpy, rate } = await openForm();
    await userEvent.type(rate, '8.');
    expect(screen.queryByText(RANGE)).toBeNull();
    expect(rate).not.toHaveAttribute('aria-invalid');
    await userEvent.tab();
    expect(screen.getByText(RANGE)).toBeInTheDocument();
    await userEvent.type(rate, '1');
    expect(screen.queryByText(RANGE)).toBeNull();
    await userEvent.click(addFormSave());
    await waitFor(() => expect(upsertSpy).toHaveBeenCalledOnce());
    expect(upsertSpy.mock.calls[0][0]).toMatchObject({ rateBp: 810 });
  });

  it('saving with the Enter key names the error too, and sends nothing', async () => {
    const { upsertSpy, rate } = await openForm();
    await userEvent.type(rate, '8.{Enter}');
    expect(screen.getByText(RANGE)).toBeInTheDocument();
    expect(upsertSpy).not.toHaveBeenCalled();
  });
});

describe('the tax-code register names each code', () => {
  it('shows the full name of codes that share a kind, and the rate in percent', async () => {
    renderVat({ ...effektivCanned(), vat_codes: ok({ taxCodes: taxCodesFixture.taxCodes }) });
    const table = await screen.findByRole('table');
    expect(within(table).getByRole('columnheader', { name: 'Bezeichnung' })).toBeInTheDocument();
    const row = within(table).getByRole('row', { name: /VST-M26/ });
    expect(within(row).getByText('Vorsteuer Material, Waren, Dienstleistungen 2.6% (reduziert)')).toBeInTheDocument();
    expect(within(row).getByText('2.6%')).toBeInTheDocument();
    const names = taxCodesFixture.taxCodes.map((c) => c.label);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(within(table).getByText(name)).toBeInTheDocument();
  });
});

/**
 * K-17 (kaizen round 1): `vat.return.istNotImplemented` is ONE key with THREE render sites (the
 * standing condition on an Ist workspace, the election-time line on a NON-Ist workspace, and A07's
 * refusal in VatReturn). Since D152 the first two are the SAME element: the (i) card of the line
 * "Ist: rechnet TILL noch nicht", which on an Ist workspace carries the warn glyph. The old wording opened with a present-tense claim
 * about the workspace ("Dieser Arbeitsbereich rechnet nach vereinnahmten Entgelten (Ist) ab."),
 * true at the banner and FALSE at the election, so a Soll workspace was told it files on Ist. G17
 * mandates the single key, so the fix is a STATE-NEUTRAL rewording, not a split: the key now leads
 * with the product limitation and never asserts what the workspace currently does. The third
 * render site keeps its own assertion in VatReturn.test.tsx ("lieber keine Zahlen als falsche").
 */
describe('K-17: the shared IST limitation key is true at every render site', () => {
  it('makes no present-tense claim about the workspace timing, in either locale', () => {
    const de = (vatReturnDe as { vat: { return: { istNotImplemented: string } } }).vat.return.istNotImplemented;
    const en = (vatReturnEn as { vat: { return: { istNotImplemented: string } } }).vat.return.istNotImplemented;
    // The removed openers: a sentence that states what THIS workspace does is wrong at one site.
    expect(de).not.toMatch(/Dieser Arbeitsbereich rechnet/);
    expect(en).not.toMatch(/This workspace files/);
    // The limitation leads, state-neutral: TILL's own capability, not the workspace's election.
    expect(de).toMatch(/^TILL rechnet/);
    expect(en).toMatch(/^TILL currently calculates/);
  });

  it('renders as the standing condition on an Ist workspace (config.timing === ist)', async () => {
    renderVat(saldoCanned());
    const sentence = await screen.findByText(/nur nach vereinbarten Entgelten \(Soll\)/);
    expect(sentence.closest('.vat-ist-line--stored')).not.toBeNull();
  });

  it('renders at election time behind the Ist line on a Soll workspace', async () => {
    renderVat(effektivCanned());
    const sentence = await screen.findByText(/nur nach vereinbarten Entgelten \(Soll\)/);
    expect(sentence.closest('.vat-ist-line')).not.toBeNull();
    expect(sentence.closest('.vat-ist-line--stored')).toBeNull();
  });
});

describe('MWST-Einstellungen, the full width of a settings page (D214 rules)', () => {
  // Comments out, so a rule's selector and body are only themselves.
  const css = readFileSync(resolve(process.cwd(), 'src/surfaces/VatSettings/VatSettings.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const body = (selector: string) => new RegExp(`(^|\\})\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(css)?.[2] ?? '';

  it('the surface carries no reading-width cap', () => {
    expect(body('.vat-surface')).not.toBe('');
    expect(body('.vat-surface')).not.toMatch(/max-width/);
  });

  it('a paragraph keeps a readable measure, at a specificity its own rules (60ch) still win over', () => {
    expect(body(':where(.vat-surface) p')).toMatch(/max-width:\s*72ch/);
    expect(body('.vat-explainer-body')).toMatch(/max-width:\s*60ch/);
  });

  it('a plain field keeps a field width instead of stretching across the page', () => {
    expect(body(".vat-surface .form-row:not([class*='form-row--'])")).toMatch(/max-width:\s*22rem/);
  });
});

describe('VatSettings, a half-typed tax code (D315)', () => {
  it('survives a change of page and is gone once saved', async () => {
    const canned = { ...effektivCanned(), vat_code_upsert: ok({ code: 'X1' }) };
    const open = async () => {
      const page = renderVat(canned);
      await userEvent.click(await screen.findByRole('button', { name: 'Code hinzufügen' }));
      return page;
    };
    const form = () => within(document.querySelector<HTMLElement>('.vat-add-code')!);
    const code = () => form().getByLabelText('Code');
    let page = await open();
    await userEvent.type(code(), 'X1');
    page.unmount();
    page = await open();
    expect(code()).toHaveValue('X1');
    await userEvent.click(form().getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(document.querySelector('.vat-add-code')).toBeNull());
    await screen.findByRole('heading', { name: 'Steuercodes' });
    await userEvent.click(screen.getByRole('button', { name: 'Code hinzufügen' }));
    expect(code()).toHaveValue('');
    page.unmount();
    await open();
    expect(code()).toHaveValue('');
  });
});
