/**
 * B02, the Unverrechnet panel and the WIP card (the disjoint `/time` child).
 *
 * The claims: the grouped pile and its total render the numbers the tool returns (P1); the empty
 * pile says so; the Rechnungsentwurf-erstellen CTA is HIDDEN without `billing.generate` (spec §6,
 * never shown-then-rejected) and the whole panel shows a lock without `billing.read`; the CTA calls
 * `billing_generate_invoice` with the selected entries; the WIP card renders the report's value.
 * Copy is asserted through the catalogue, never as a literal typed here.
 */
import { describe, it, expect, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { Unbilled } from './Unbilled';
import de from './messages.de-CH.json';

type CannedHandler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | CannedHandler>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function fakeTransport(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>): Transport {
  return async (action, input) => {
    asked?.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const whoamiWith = (capabilities: string[]): RestResponse =>
  ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'studio', capabilities });

const PREVIEW = () =>
  ok({
    totalRappen: 22500,
    groups: [
      {
        contactId: 'c1',
        currency: 'CHF',
        subtotalRappen: 22500,
        projects: [
          {
            projectId: 'proj_1',
            subtotalRappen: 22500,
            phases: [
              {
                phaseId: null,
                subtotalRappen: 22500,
                entries: [
                  { id: 'te_1', startedAt: '2026-07-10T09:00:00.000Z', minutes: 60, notes: 'Konzept', valueRappen: 15000 },
                  { id: 'te_2', startedAt: '2026-07-11T09:00:00.000Z', minutes: 30, notes: null, valueRappen: 7500 },
                ],
              },
            ],
          },
        ],
      },
    ],
  });

const WIP = () =>
  ok({
    totalRappen: 22500,
    asOf: '2026-07-16',
    rows: [{ projectId: 'proj_1', contactId: 'c1', currency: 'CHF', wipRappen: 22500, minutes: 90, entryCount: 2, oldestEntryDate: '2026-07-10', oldestEntryAgeDays: 6 }],
  });

const baseCanned = (caps: string[] = ['billing.read', 'billing.generate']): Canned => ({
  whoami: whoamiWith(caps),
  billing_unbilled_preview: PREVIEW(),
  billing_wip_report: WIP(),
  project_list: ok({ projects: [{ id: 'proj_1', code: 'P-0001', name: 'Website Relaunch', contactId: 'c1', status: 'active' }] }),
  list_contacts: ok({ contacts: [{ id: 'c1', name: 'Kunde AG' }] }),
  billing_generate_invoice: ok({ invoiceId: 'doc_9', lineIds: ['dl_1'], billedEntryIds: ['te_1', 'te_2'], totalRappen: 22500, currency: 'CHF' }),
});

function renderPanel(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>, onSummary?: (text: string | null) => void) {
  return render(
    <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter>
              <Unbilled onSummary={onSummary} />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

describe('B02 Unverrechnet panel', () => {
  it('renders the grouped pile and the unbilled total the tool returned', async () => {
    renderPanel(baseCanned());
    expect(await screen.findByText('Kunde AG')).toBeInTheDocument();
    // The customer row and the project row carry CHF 225.00 (22500 Rappen), the number the tool returned.
    expect(screen.getAllByText(/225\.00/).length).toBeGreaterThan(0);
    // A project opens its entries below itself (pick A).
    await userEvent.setup().click(screen.getByRole('button', { name: 'Website Relaunch' }));
    expect(screen.getByText('Konzept', { exact: false })).toBeInTheDocument();
  });

  it('says the pile is empty when there is no unbilled time', async () => {
    renderPanel({ ...baseCanned(), billing_unbilled_preview: ok({ groups: [], totalRappen: 0 }) });
    expect(await screen.findByText(de.billing.empty.unbilled)).toBeInTheDocument();
  });

  it('hides the create-draft CTA without billing.generate (never shown-then-rejected)', async () => {
    renderPanel(baseCanned(['billing.read']));
    expect(await screen.findByText('Kunde AG')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.billing.action.generate_draft })).toBeNull();
  });

  it('shows a lock state without billing.read', async () => {
    renderPanel(baseCanned([]));
    expect(await screen.findByText(de.billing.error.permissionDenied)).toBeInTheDocument();
  });

  // UI pass 25.11.2026 (D9): no second WIP card under the pile; each project row carries its oldest entry.
  it('shows the project row with its oldest open entry, and no second WIP card', async () => {
    renderPanel(baseCanned());
    expect(await screen.findByRole('checkbox', { name: de.billing.col.selectProject.replace('{project}', 'P-0001 Website Relaunch') })).toBeInTheDocument();
    expect(screen.getByText(/10\.07\.2026 \(6/)).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: de.billing.wip.title })).not.toBeInTheDocument();
  });

  // U4: "Positionen pro" is chosen for this invoice and travels with the draft.
  it('sends the grouping chosen in the draft bar with the draft', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderPanel(baseCanned(), asked);
    const user = userEvent.setup();
    const all = await screen.findByRole('checkbox', { name: de.billing.col.selectContact.replace('{contact}', 'Kunde AG') });
    await user.click(all);
    await user.click(screen.getByRole('combobox', { name: de.billing.groupBy.label }));
    await user.click(screen.getByRole('option', { name: de.billing.groupBy.activity }));
    await user.click(screen.getByRole('button', { name: de.billing.action.generate_draft }));
    expect(asked.find((a) => a.action === 'billing_generate_invoice')?.input.groupBy).toBe('activity');
  });

  it('generates a draft invoice from the selected entries', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderPanel(baseCanned(), asked);
    const user = userEvent.setup();
    const entryLabel = de.billing.col.selectEntry.replace('{project}', 'P-0001 Website Relaunch');
    await user.click(await screen.findByRole('button', { name: 'Website Relaunch' }));
    const checkboxes = await screen.findAllByRole('checkbox', { name: entryLabel });
    await user.click(checkboxes[0]);
    const cta = screen.getByRole('button', { name: de.billing.action.generate_draft });
    expect(cta).toBeEnabled();
    await user.click(cta);
    const gen = asked.find((a) => a.action === 'billing_generate_invoice');
    expect(gen).toBeDefined();
    expect(gen?.input.contactId).toBe('c1');
    expect(gen?.input.timeEntryIds).toEqual(['te_1']);
  });

  it('says how many minutes stand twice once both entries of the pair are chosen', async () => {
    const canned = baseCanned();
    const preview = JSON.parse(JSON.stringify(PREVIEW())) as { body: { overlaps?: unknown } };
    preview.body.overlaps = [{ entryIds: ['te_1', 'te_2'], userId: 'u', minutes: 45, from: '2026-06-11T08:00:00.000Z' }];
    canned.billing_unbilled_preview = preview as unknown as RestResponse;
    renderPanel(canned);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Website Relaunch' }));
    const boxes = await screen.findAllByRole('checkbox', { name: de.billing.col.selectEntry.replace('{project}', 'P-0001 Website Relaunch') });
    await user.click(boxes[0]);
    expect(screen.queryByText(/stehen doppelt/)).toBeNull();
    await user.click(boxes[1]);
    expect(screen.getByText('0:45 h stehen doppelt in den gewählten Einträgen')).toBeInTheDocument();
  });

  it('counts an hour that is billed already as soon as its twin is chosen, and three entries of one hour as two', async () => {
    const canned = baseCanned();
    const preview = JSON.parse(JSON.stringify(PREVIEW())) as { body: { overlaps?: unknown } };
    preview.body.overlaps = [
      { entryIds: ['te_billed', 'te_1'], userId: 'u', minutes: 60, from: '2026-06-11T08:00:00.000Z', billedEntryId: 'te_billed' },
      { entryIds: ['te_billed', 'te_2'], userId: 'u', minutes: 60, from: '2026-06-11T08:00:00.000Z', billedEntryId: 'te_billed' },
      { entryIds: ['te_1', 'te_2'], userId: 'u', minutes: 60, from: '2026-06-11T08:00:00.000Z' },
    ];
    canned.billing_unbilled_preview = preview as unknown as RestResponse;
    renderPanel(canned);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Website Relaunch' }));
    const boxes = await screen.findAllByRole('checkbox', { name: de.billing.col.selectEntry.replace('{project}', 'P-0001 Website Relaunch') });
    await user.click(boxes[0]);
    expect(screen.getByText('1:00 h stehen doppelt in den gewählten Einträgen')).toBeInTheDocument();
    await user.click(boxes[1]);
    expect(screen.getByText('2:00 h stehen doppelt in den gewählten Einträgen')).toBeInTheDocument();
  });

  it('counts each minute once when two billed entries hold the same or another part of the chosen one', async () => {
    const sumOf = async (from: string) => {
      const canned = baseCanned();
      const preview = JSON.parse(JSON.stringify(PREVIEW())) as { body: { overlaps?: unknown } };
      preview.body.overlaps = [
        { entryIds: ['te_1', 'te_b1'], userId: 'u', minutes: 60, from: '2026-06-11T08:00:00.000Z', billedEntryId: 'te_b1' },
        { entryIds: ['te_1', 'te_b2'], userId: 'u', minutes: 60, from, billedEntryId: 'te_b2' },
      ];
      canned.billing_unbilled_preview = preview as unknown as RestResponse;
      const view = renderPanel(canned);
      const user = userEvent.setup();
      await user.click(await screen.findByRole('button', { name: 'Website Relaunch' }));
      await user.click((await screen.findAllByRole('checkbox', { name: de.billing.col.selectEntry.replace('{project}', 'P-0001 Website Relaunch') }))[0]);
      const text = screen.getByText(/stehen doppelt/).textContent;
      cleanup();
      void view;
      return text;
    };
    expect(await sumOf('2026-06-11T08:00:00.000Z')).toContain('1:00 h');
    expect(await sumOf('2026-06-11T09:30:00.000Z')).toContain('2:00 h');
  });

  it('names the travel a chosen hour carries, because the invoice has no line for it', async () => {
    const canned = baseCanned();
    const preview = JSON.parse(JSON.stringify(PREVIEW())) as { body: { groups: { projects: { phases: { entries: Record<string, unknown>[] }[] }[] }[] } };
    const entry = preview.body.groups[0]?.projects[0]?.phases[0]?.entries[1];
    if (entry !== undefined) entry.travel = { minutes: 45, km: 62, costMinor: 4300 };
    canned.billing_unbilled_preview = preview as unknown as RestResponse;
    renderPanel(canned);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Website Relaunch' }));
    const boxes = await screen.findAllByRole('checkbox', { name: de.billing.col.selectEntry.replace('{project}', 'P-0001 Website Relaunch') });
    await user.click(boxes[0]);
    expect(screen.queryByText(/Reise kommt nicht auf die Rechnung/)).toBeNull();
    await user.click(boxes[1]);
    expect(screen.getByText('Reise kommt nicht auf die Rechnung: 0:45 h, 62 km, Kosten 43.00')).toBeInTheDocument();
  });

  // D239 pj-bill-period: one box on the contact row ticks every open entry of that contact.
  it('ticks every open entry of a contact from its row', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderPanel(baseCanned(), asked);
    const user = userEvent.setup();
    const all = await screen.findByRole('checkbox', { name: de.billing.col.selectContact.replace('{contact}', 'Kunde AG') });
    await user.click(all);
    await user.click(screen.getByRole('button', { name: de.billing.action.generate_draft }));
    const gen = asked.find((a) => a.action === 'billing_generate_invoice');
    expect(gen?.input.timeEntryIds).toEqual(['te_1', 'te_2']);
  });

  // D239 pj-bill-currency: two currencies are two totals, never one sum.
  it('shows one total per currency, never francs and euros added', async () => {
    const canned = baseCanned();
    canned.billing_unbilled_preview = ok({
      ...(PREVIEW().body as Record<string, unknown>),
      totalRappen: null,
      totals: [
        { currency: 'CHF', totalRappen: 22500 },
        { currency: 'EUR', totalRappen: 10000 },
      ],
    });
    // The page header carries the totals, one per currency, never added.
    const summary = vi.fn();
    renderPanel(canned, undefined, summary);
    await waitFor(() => expect(summary.mock.calls.some(([text]) => typeof text === 'string' && /225\.00.*·.*100\.00/.test(text))).toBe(true));
  });

  // D239 pj-bill-release-ui: a draft holding hours gives them back with one click.
  it('gives a draft\'s hours back by hand', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.billing_unbilled_preview = ok({
      ...(PREVIEW().body as Record<string, unknown>),
      drafts: [{ invoiceId: 'doc_9', contactId: 'c1', currency: 'CHF', entryCount: 2, valueRappen: 30000 }],
    });
    canned.billing_release_time = ok({ invoiceId: 'doc_9', releasedEntryIds: ['te_8', 'te_9'], releasedCount: 2 });
    renderPanel(canned, asked);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: new RegExp(de.billing.held.draft) }));
    const button = await screen.findByRole('button', { name: de.billing.drafts.release });
    await user.click(button);
    const rel = asked.find((a) => a.action === 'billing_release_time');
    expect(rel?.input.invoiceId).toBe('doc_9');
  });

  // D239 pj-use-credit: under ask, a credited invoice's hours come back with one click.
  it('makes a credit note\'s hours billable again when asked', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.billing_unbilled_preview = ok({
      ...(PREVIEW().body as Record<string, unknown>),
      credited: [{ creditNoteId: 'cn_1', invoiceId: 'doc_1', contactId: 'c1', entryCount: 1 }],
    });
    canned.billing_release_credited_time = ok({ creditNoteId: 'cn_1', releasedEntryIds: ['te_7'], releasedCount: 1, partialLines: [] });
    renderPanel(canned, asked);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: new RegExp(de.billing.held.cred) }));
    await user.click(await screen.findByRole('button', { name: de.billing.credited.release }));
    expect(asked.find((a) => a.action === 'billing_release_credited_time')?.input.creditNoteId).toBe('cn_1');
  });
});
