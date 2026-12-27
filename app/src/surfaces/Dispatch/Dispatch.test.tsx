/**
 * The Versand surface: G05 §10's human face over the Textbausteine editor and the Protokoll.
 *
 * The house discipline: every claim about a GATE mounts a real `CapabilitiesProvider` over a
 * transport that answers `whoami`, the loading assertion waits for the read to have STARTED, and
 * copy is asserted through the catalogue, never as a literal typed here.
 *
 * The §10-specific claims worth singling out: both tabs render; an unsaved slot is PREFILLED with
 * the engine's own built-in text (the leaf `dispatchDefaultText`, never a literal typed here), tagged
 * "Standard", with no Speichern and no reset until the text differs, and an untouched standard never
 * reaches the write verb (D152 rule 1); the explanations sit behind an (i) as a tooltip tied by
 * aria-describedby, not as prose at rest (D152 rule 4); saving drives the REAL verb
 * WITHOUT an idempotencyKey (the naturally-idempotent shape is part of the contract); an
 * `unknown_variable` refusal renders its named message with the valid set; the variable chips
 * insert by keyboard (they are buttons); the Protokoll renders outcome as glyph + label with a
 * document link per row; and without `manage_dispatch_texts` Speichern is PRE-disabled with the
 * reason beside it while both tabs stay readable.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { neverSettles, watchReads } from '../../test-transport';
import Dispatch from './index';
import de from './messages.de-CH.json';
import en from './messages.en.json';
import { dispatchDefaultText } from '../../../../src/core/customization/dispatchDefaults.js';
import { DISPATCH_READ_VERB } from '../../../../src/core/customization/dispatchKinds.js';

const STANDARD_INVOICE = dispatchDefaultText('invoice', 'de-CH');
const STANDARD_QUOTE = dispatchDefaultText('quote', 'de-CH');

type CannedHandler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | CannedHandler>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const reject = (error: string, extra: Record<string, unknown> = {}, status = 422): RestResponse => ({
  status,
  body: { ok: false, error, ...extra },
});

function fakeTransport(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>): Transport {
  return async (action, input) => {
    asked?.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

// --- The engine's own payload shapes -----------------------------------------------------------

const ROW = (over: Record<string, unknown> = {}) => ({
  dispatchId: 'dsp_1',
  documentKind: 'invoice',
  documentId: 'doc_1',
  dunningRunId: null,
  contactId: 'c_1',
  recipientEmail: 'kunde@example.ch',
  channel: 'smtp',
  locale: 'de-CH',
  subjectResolved: 'Rechnung R-2026-0001',
  bodyResolved: '',
  dispatchTextDefaulted: true,
  outcome: 'sent',
  degradeReason: null,
  actor: 'studio',
  sentAt: '2026-07-16T00:00:00.000Z',
  ...over,
});

const TEXT = (over: Record<string, unknown> = {}) => ({
  dispatchTextId: 'dsptxt_1',
  documentKind: 'invoice',
  locale: 'de-CH',
  subject: 'Eigener Betreff {{invoice_number}}',
  body: 'Eigener Text {{contact_name}}',
  updatedAt: '2026-07-16T00:00:00.000Z',
  updatedBy: 'studio',
  ...over,
});

const whoamiWith = (capabilities: string[]): RestResponse =>
  ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities });

const baseCanned = (): Canned => ({
  whoami: whoamiWith(['read_master_data', 'manage_dispatch_texts']),
  list_dispatches: ok({ dispatches: [ROW()], texts: [TEXT()] }),
  dispatch_preview: ok({
    messages: [
      {
        recipient: null,
        contactId: null,
        locale: 'de-CH',
        subject: 'Eigener Betreff R-2026-0001',
        body: 'Eigener Text Muster AG',
        attachments: [],
        flags: [],
        defaulted: false,
      },
    ],
    sample: true,
  }),
});

function tree(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>) {
  return (
    <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_1">
          <CapabilitiesProvider>
            <MemoryRouter>
              <Dispatch />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
}

describe('Dispatch', () => {
  it('LOADING: shows the skeleton while the log read is really in flight', async () => {
    const transport = watchReads(neverSettles);
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_1">
            <MemoryRouter>
              <Dispatch />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await transport.started('list_dispatches');
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
  });

  it('ERROR: a failed list renders the retryable banner, not a crash', async () => {
    render(tree({ ...baseCanned(), list_dispatches: reject('unexpected_error', {}, 500) }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });

  it('PERMISSION-DENIED (read): a refused list renders the padlock copy', async () => {
    render(
      tree({
        ...baseCanned(),
        whoami: whoamiWith([]),
        list_dispatches: reject('permission_denied', {}, 403),
      }),
    );
    expect(await screen.findByText(de.dispatch.permissionDenied.read)).toBeInTheDocument();
  });

  it('PERMISSION-DENIED (write): Speichern is PRE-disabled with the reason beside it, the editor stays readable', async () => {
    render(tree({ ...baseCanned(), whoami: whoamiWith(['read_master_data']) }));
    expect(await screen.findByLabelText(de.dispatch.texts.subject)).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: de.dispatch.texts.save })).toBeDisabled(),
    );
    expect(screen.getByText(de.dispatch.needsPermission)).toBeInTheDocument();
    // The reset only edits the fields, which nobody without the capability can save.
    expect(screen.queryByRole('button', { name: de.dispatch.texts.reset })).not.toBeInTheDocument();
  });

  it('SUCCESS (Textbausteine): tabs and the saved slot prefill render; the preview resolves', async () => {
    render(tree(baseCanned()));
    // The prefill lands in the post-load effect, one tick after the field first renders: wait for
    // the VALUE, not merely the element (a race only visible under gate contention).
    const subject = await screen.findByLabelText(de.dispatch.texts.subject);
    await waitFor(() => expect(subject).toHaveValue('Eigener Betreff {{invoice_number}}'));
    expect(screen.getByRole('tab', { name: de.dispatch.tab.texts })).toHaveAttribute('aria-selected', 'true');
    // K-11: the kind is a Segmented value, a radio in a named group, the chosen one checked.
    expect(screen.getByRole('radio', { name: de.dispatch.kind.invoice })).toHaveAttribute('aria-checked', 'true');
    expect(await screen.findByText('Eigener Betreff R-2026-0001')).toBeInTheDocument();
    expect(screen.getByText(de.dispatch.texts.previewSaved)).toBeInTheDocument();
  });

  it('STANDARD PREFILL (D152 rule 1): an unsaved slot shows the built-in text as an editable value, tagged Standard, nothing to save or reset', async () => {
    render(tree({ ...baseCanned(), list_dispatches: ok({ dispatches: [], texts: [] }) }));
    const subject = await screen.findByLabelText(de.dispatch.texts.subject);
    const body = screen.getByLabelText(de.dispatch.texts.body);
    // The engine's own literal, read through the same leaf the send falls back to.
    await waitFor(() => expect(subject).toHaveValue(STANDARD_INVOICE.subject));
    expect(body).toHaveValue(STANDARD_INVOICE.body);
    // Each field carries its "Standard" tag, and a screen reader hears it as the field's description.
    expect(screen.getAllByText(de.dispatch.texts.standard)).toHaveLength(2);
    expect(subject).toHaveAccessibleDescription(de.dispatch.texts.standard);
    expect(body).toHaveAccessibleDescription(de.dispatch.texts.standard);
    // Nothing differs, so nothing to save and nothing to reset: absent, not disabled.
    expect(screen.queryByRole('button', { name: de.dispatch.texts.save })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.dispatch.texts.reset })).not.toBeInTheDocument();
  });

  it('STANDARD PREFILL: switching the kind prefills that kind\'s built-in text', async () => {
    const user = userEvent.setup();
    render(tree({ ...baseCanned(), list_dispatches: ok({ dispatches: [], texts: [] }) }));
    const subject = await screen.findByLabelText(de.dispatch.texts.subject);
    await waitFor(() => expect(subject).toHaveValue(STANDARD_INVOICE.subject));
    await user.click(screen.getByRole('radio', { name: de.dispatch.kind.quote }));
    await waitFor(() => expect(subject).toHaveValue(STANDARD_QUOTE.subject));
    expect(screen.getByLabelText(de.dispatch.texts.body)).toHaveValue(STANDARD_QUOTE.body);
  });

  it('UNCHANGED STANDARD: submitting it writes NO stored override (the slot stays unsaved)', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned: Canned = {
      ...baseCanned(),
      list_dispatches: ok({ dispatches: [], texts: [] }),
      dispatch_text_upsert: ok({ dispatchText: TEXT() }),
    };
    const user = userEvent.setup();
    render(tree(canned, asked));
    const subject = await screen.findByLabelText(de.dispatch.texts.subject);
    await waitFor(() => expect(subject).toHaveValue(STANDARD_INVOICE.subject));
    // Enter in the subject submits the form, the one route to save that has no button to hide.
    await user.click(subject);
    await user.keyboard('{Enter}');
    // An edit that comes back to the standard is the standard again: still nothing to write.
    await user.type(subject, 'x');
    await user.keyboard('{Backspace}');
    expect(subject).toHaveValue(STANDARD_INVOICE.subject);
    expect(screen.queryByRole('button', { name: de.dispatch.texts.save })).not.toBeInTheDocument();
    await user.keyboard('{Enter}');
    // Give a stray write every chance to land before asserting its absence.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(asked.some((x) => x.action === 'dispatch_text_upsert')).toBe(false);
    expect(screen.queryByText(de.dispatch.texts.saved)).not.toBeInTheDocument();
  });

  it('EDIT AND RESET: an edit drops that field\'s tag and brings Speichern and the reset; the reset restores the standard and both leave', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const user = userEvent.setup();
    render(tree({ ...baseCanned(), list_dispatches: ok({ dispatches: [], texts: [] }) }, asked));
    const subject = await screen.findByLabelText(de.dispatch.texts.subject);
    await waitFor(() => expect(subject).toHaveValue(STANDARD_INVOICE.subject));
    await user.type(subject, ' (Kopie)');
    // Only the edited field loses its tag; the untouched body keeps its own.
    expect(screen.getAllByText(de.dispatch.texts.standard)).toHaveLength(1);
    expect(subject).not.toHaveAccessibleDescription(de.dispatch.texts.standard);
    expect(screen.getByLabelText(de.dispatch.texts.body)).toHaveAccessibleDescription(de.dispatch.texts.standard);
    expect(screen.getByRole('button', { name: de.dispatch.texts.save })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: de.dispatch.texts.reset }));
    expect(subject).toHaveValue(STANDARD_INVOICE.subject);
    expect(screen.getAllByText(de.dispatch.texts.standard)).toHaveLength(2);
    expect(screen.queryByRole('button', { name: de.dispatch.texts.save })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.dispatch.texts.reset })).not.toBeInTheDocument();
    // On an unsaved slot the reset only discards the edit: no write of either kind.
    expect(asked.some((x) => x.action === 'dispatch_text_upsert' || x.action === 'dispatch_text_reset')).toBe(false);
  });

  /**
   * A canned engine with ONE saved invoice/de-CH slot that the reset verb really deletes: the list and
   * the preview answer from that state, so the assertions after the reset see the reload, not a
   * locally faked value.
   */
  const savedSlotEngine = (resetAnswer?: RestResponse): Canned => {
    let slotSaved = true;
    return {
      ...baseCanned(),
      list_dispatches: () => ok({ dispatches: [], texts: slotSaved ? [TEXT()] : [] }),
      dispatch_preview: () =>
        ok({
          messages: [
            slotSaved
              ? { subject: 'Eigener Betreff R-2026-0001', body: 'Eigener Text Muster AG', defaulted: false }
              : { subject: 'Rechnung R-2026-0001 von Ihre Firma', body: 'Guten Tag Muster AG', defaulted: true },
          ].map((m) => ({ recipient: null, contactId: null, locale: 'de-CH', attachments: [], flags: [], ...m })),
          sample: true,
        }),
      dispatch_text_reset: () => {
        if (resetAnswer !== undefined) return resetAnswer;
        slotSaved = false;
        return ok({ documentKind: 'invoice', locale: 'de-CH', defaulted: true, removedDispatchTextId: 'dsptxt_1' });
      },
    };
  };

  it('SAVED CUSTOM TEXT: the reset calls dispatch_text_reset directly, then the fields show the standard, tagged, and the preview is the built-in text', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const user = userEvent.setup();
    render(tree(savedSlotEngine(), asked));
    const subject = await screen.findByLabelText(de.dispatch.texts.subject);
    await waitFor(() => expect(subject).toHaveValue('Eigener Betreff {{invoice_number}}'));
    expect(screen.queryByText(de.dispatch.texts.standard)).not.toBeInTheDocument();
    expect(await screen.findByText(de.dispatch.texts.previewSaved)).toBeInTheDocument();
    // The saved text is what is in force: nothing to save, the reset offered.
    expect(screen.queryByRole('button', { name: de.dispatch.texts.save })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: de.dispatch.texts.reset }));

    await waitFor(() => expect(subject).toHaveValue(STANDARD_INVOICE.subject));
    expect(screen.getByLabelText(de.dispatch.texts.body)).toHaveValue(STANDARD_INVOICE.body);
    const reset = asked.filter((x) => x.action === 'dispatch_text_reset');
    expect(reset).toHaveLength(1);
    expect(reset[0]?.input).toEqual({ workspaceId: 'ws_1', documentKind: 'invoice', locale: 'de-CH' });
    // No save step and no stored copy of the standard: the reset IS the write.
    expect(asked.some((x) => x.action === 'dispatch_text_upsert')).toBe(false);
    expect(screen.getAllByText(de.dispatch.texts.standard)).toHaveLength(2);
    expect(await screen.findByText(de.dispatch.texts.previewDefault)).toBeInTheDocument();
    expect(screen.queryByText(de.dispatch.texts.previewSaved)).not.toBeInTheDocument();
    expect(screen.getByText(de.dispatch.texts.resetDone)).toBeInTheDocument();
    // Back to an unsaved slot at the standard: nothing to save and nothing to reset.
    expect(screen.queryByRole('button', { name: de.dispatch.texts.save })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.dispatch.texts.reset })).not.toBeInTheDocument();
  });

  it('SAVED CUSTOM TEXT: a refused reset keeps the saved text and names the refusal', async () => {
    const user = userEvent.setup();
    render(tree(savedSlotEngine(reject('permission_denied', {}, 403))));
    const subject = await screen.findByLabelText(de.dispatch.texts.subject);
    await waitFor(() => expect(subject).toHaveValue('Eigener Betreff {{invoice_number}}'));
    await user.click(screen.getByRole('button', { name: de.dispatch.texts.reset }));
    expect(within(await screen.findByRole('alert')).getByText(de.dispatch.needsPermission)).toBeInTheDocument();
    expect(subject).toHaveValue('Eigener Betreff {{invoice_number}}');
    expect(screen.queryByText(de.dispatch.texts.resetDone)).not.toBeInTheDocument();
  });

  it('ACCESSIBILITY: the prefilled editor, its tags and its (i) triggers have no axe violations', async () => {
    const { container } = render(tree({ ...baseCanned(), list_dispatches: ok({ dispatches: [], texts: [] }) }));
    const subject = await screen.findByLabelText(de.dispatch.texts.subject);
    await waitFor(() => expect(subject).toHaveValue(STANDARD_INVOICE.subject));
    expect(await axe(container)).toHaveNoViolations();
  });

  it('WORDS ON DEMAND (D152 rule 4): no lede and no hint prose at rest; each explanation is the tooltip of an (i) tied by aria-describedby', async () => {
    render(tree({ ...baseCanned(), list_dispatches: ok({ dispatches: [], texts: [] }) }));
    await screen.findByLabelText(de.dispatch.texts.subject);
    // The paragraphs the audit measured at rest are gone from the surface.
    expect(document.querySelector('.dispatch-lede')).toBeNull();
    expect(document.querySelectorAll('.dispatch-editor p')).toHaveLength(0);
    // The preview keeps its one-line state ("Eingebauter Standardtext" / "Eigener Text") only. It arrives
    // from its own `dispatch_preview` call, a round trip after the editor's, so wait for it before counting:
    // read synchronously, a loaded box saw [] here and failed the gate (15.10.2026).
    await screen.findByText(de.dispatch.texts.previewSaved);
    expect([...document.querySelectorAll('.dispatch-preview p.dispatch-muted')].map((p) => p.textContent)).toEqual([
      de.dispatch.texts.previewSaved,
    ]);
    for (const [label, hint] of [
      [de.dispatch.texts.variablesInfo, de.dispatch.texts.variablesHint],
      [de.dispatch.texts.previewInfo, de.dispatch.texts.previewHint],
    ] as const) {
      const trigger = screen.getByRole('button', { name: label });
      expect(trigger).toHaveAccessibleDescription(hint);
      const tip = document.getElementById(trigger.getAttribute('aria-describedby') ?? '');
      expect(tip?.closest('[role="tooltip"]')).not.toBeNull();
      // Hidden at rest: the hint is reachable, not shown.
      expect(tip).not.toHaveClass('is-open');
    }
  });

  it('SAVE: drives dispatch_text_upsert with the typed slot and NO idempotencyKey; a chip inserts its variable', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned: Canned = {
      ...baseCanned(),
      list_dispatches: ok({ dispatches: [], texts: [] }),
      dispatch_text_upsert: ok({ dispatchText: TEXT() }),
    };
    const user = userEvent.setup();
    render(tree(canned, asked));
    const subject = await screen.findByLabelText(de.dispatch.texts.subject);
    await waitFor(() => expect(subject).toHaveValue(STANDARD_INVOICE.subject));
    await user.clear(subject);
    await user.type(subject, 'Neuer Betreff');
    await user.clear(screen.getByLabelText(de.dispatch.texts.body));
    await user.type(screen.getByLabelText(de.dispatch.texts.body), 'Guten Tag');
    // The palette chip is a BUTTON (keyboard-insertable, never drag-only, §10.6 accessibility).
    await user.click(screen.getByRole('button', { name: '{{contact_name}}' }));
    await user.click(screen.getByRole('button', { name: de.dispatch.texts.save }));
    await waitFor(() => {
      const call = asked.find((x) => x.action === 'dispatch_text_upsert');
      expect(call).toBeDefined();
      expect(call?.input.documentKind).toBe('invoice');
      expect(call?.input.locale).toBe('de-CH');
      expect(call?.input.subject).toBe('Neuer Betreff');
      expect(String(call?.input.body)).toContain('{{contact_name}}');
      expect('idempotencyKey' in (call?.input ?? {})).toBe(false);
    });
    expect(await screen.findByText(de.dispatch.texts.saved)).toBeInTheDocument();
  });

  it('WRITE ERROR: unknown_variable renders its named message with the valid set, not the fallback', async () => {
    const canned: Canned = {
      ...baseCanned(),
      list_dispatches: ok({ dispatches: [], texts: [] }),
      dispatch_text_upsert: reject('unknown_variable', { variable: 'tippfehler', valid: ['contact_name'] }),
    };
    const user = userEvent.setup();
    render(tree(canned));
    const subject = await screen.findByLabelText(de.dispatch.texts.subject);
    await waitFor(() => expect(subject).toHaveValue(STANDARD_INVOICE.subject));
    await user.type(subject, ' x');
    await user.click(screen.getByRole('button', { name: de.dispatch.texts.save }));
    // Scoped to the ALERT: the variable palette's chips carry the same names.
    const alert = within(await screen.findByRole('alert'));
    expect(alert.getByText(/tippfehler/)).toBeInTheDocument();
    expect(alert.getByText(/contact_name/)).toBeInTheDocument();
  });

  it('PROTOKOLL: rows render outcome as glyph + label with a document link; empty state names the first action', async () => {
    const user = userEvent.setup();
    render(
      tree({
        ...baseCanned(),
        list_dispatches: ok({
          dispatches: [
            ROW(),
            ROW({ dispatchId: 'dsp_2', outcome: 'degraded', degradeReason: 'needs_email_config', recipientEmail: null }),
          ],
          texts: [],
        }),
      }),
    );
    await user.click(await screen.findByRole('tab', { name: de.dispatch.tab.log }));
    // Scoped to the TABLE: the filter select's options carry the same outcome labels.
    const table = within(await screen.findByRole('table'));
    expect(table.getByText('Per E-Mail gesendet')).toBeInTheDocument();
    expect(table.getByText('E-Mail nicht übermittelt')).toBeInTheDocument();
    // The degrade reason renders its HUMANISED label, never the raw engine code (f3).
    expect(table.getByText(new RegExp(de.dispatch.log.degradeReason.needs_email_config))).toBeInTheDocument();
    expect(table.queryByText(/needs_email_config/)).not.toBeInTheDocument();
    expect(table.getAllByRole('link', { name: de.dispatch.log.open })).toHaveLength(2);
    expect(table.getByText('kunde@example.ch')).toBeInTheDocument();

    // The filters stand in the column heads, the search is the magnifier in the page head: no second row of controls.
    expect(screen.queryByRole('button', { name: 'Filter hinzufügen' })).toBeNull();
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(document.querySelector('.filter-bar')).toBeNull();
    expect(document.querySelector('.surface-header')?.contains(screen.getByRole('button', { name: de.dispatch.log.search }))).toBe(true);
  });

  it('PROTOKOLL: a row names the customer and the document, in words, and the search finds both', async () => {
    const user = userEvent.setup();
    render(
      tree({
        ...baseCanned(),
        list_dispatches: ok({
          dispatches: [
            ROW({ contactName: 'Muster AG', documentNumber: 'R-2026-0001' }),
            ROW({ dispatchId: 'dsp_2', documentKind: 'quote', documentId: 'doc_2', recipientEmail: null, contactName: 'Beispiel GmbH', documentNumber: 'O-2026-0007', channel: 'artifact_only', outcome: 'artifact_created' }),
            ROW({ dispatchId: 'dsp_3', documentKind: 'dunning_run', documentId: null, dunningRunId: 'dun_1', dunningRunDate: '2026-07-20', contactName: 'Probe Sàrl' }),
          ],
          texts: [],
        }),
      }),
    );
    await user.click(await screen.findByRole('tab', { name: de.dispatch.tab.log }));
    const cells = () => screen.getAllByRole('row').slice(1).map((r) => r.textContent ?? '');
    expect(await screen.findByRole('link', { name: 'O-2026-0007' })).toHaveAttribute('href', '/documents/doc_2');
    expect(screen.getByRole('link', { name: 'Mahnlauf 20.07.2026' })).toHaveAttribute('href', '/dunning');
    // An offer marked as sent went out by hand: no mail and no PDF is claimed, and no developer word shows.
    // One column says it once: no «Von Hand» beside «Als versendet markiert».
    for (const word of ['Datum', 'Art', 'Empfänger', 'Ergebnis']) expect(screen.getByRole('button', { name: `Filter ${word}` })).toBeInTheDocument();
    expect(screen.queryByText('Kanal')).toBeNull();
    expect(cells()[1]).toMatch(/Beispiel GmbH.*Als versendet markiert.*O-2026-0007/);
    expect(document.body.textContent).not.toMatch(/Von Hand/);
    expect(cells()[0]).toMatch(/Muster AG kunde@example\.ch.*Per E-Mail gesendet/);
    expect(document.body.textContent).not.toMatch(/Artefakt/);
    await user.click(screen.getByRole('button', { name: de.dispatch.log.search }));
    const search = screen.getByRole('searchbox', { name: de.dispatch.log.search });
    await user.type(search, 'beispiel');
    expect(cells()).toHaveLength(1);
    await user.clear(search);
    await user.type(search, 'r-2026-0001');
    expect(cells()).toHaveLength(1);
    // Beside the title: how many of how many.
    expect(screen.getByText(/1 von 3/)).toBeInTheDocument();
    // Without a hit the words speak of the search, and there is one way back.
    await user.clear(search);
    await user.type(search, 'zzz');
    expect(screen.getByText(de.dispatch.log.noMatchSearchHint)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.dispatch.log.filterClear })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: de.dispatch.log.searchClear }));
    expect(cells()).toHaveLength(3);
  });

  it('PROTOKOLL: the newest send stands first, the date head turns the order, and the document column filters', async () => {
    const user = userEvent.setup();
    render(
      tree({
        ...baseCanned(),
        list_dispatches: ok({
          dispatches: [
            // The engine answers newest first.
            ROW({ dispatchId: 'dsp_new', documentNumber: 'R-2026-0002', sentAt: '2026-07-20T00:00:00.000Z' }),
            ROW({ dispatchId: 'dsp_old', documentNumber: 'R-2026-0001', sentAt: '2026-07-01T00:00:00.000Z' }),
          ],
          texts: [],
        }),
      }),
    );
    await user.click(await screen.findByRole('tab', { name: de.dispatch.tab.log }));
    const numbers = () => screen.getAllByRole('link').map((a) => a.textContent).filter((x) => x?.startsWith('R-'));
    await screen.findByRole('table');
    expect(numbers()).toEqual(['R-2026-0002', 'R-2026-0001']);
    await user.click(screen.getByRole('button', { name: de.dispatch.log.date }));
    expect(numbers()).toEqual(['R-2026-0001', 'R-2026-0002']);
    await user.click(screen.getByRole('button', { name: `Filter ${de.dispatch.log.document}` }));
    await user.click(screen.getByRole('checkbox', { name: /R-2026-0002/ }));
    expect(numbers()).toHaveLength(1);
  });

  /** The kind cell of each log row, in order. */
  async function kindsShown(kinds: readonly string[]): Promise<string[]> {
    const user = userEvent.setup();
    render(
      tree({
        ...baseCanned(),
        list_dispatches: ok({ dispatches: kinds.map((documentKind, i) => ROW({ dispatchId: `dsp_${i}`, documentKind, documentId: null })), texts: [] }),
      }),
    );
    await user.click(await screen.findByRole('tab', { name: de.dispatch.tab.log }));
    const table = await screen.findByRole('table');
    return within(table).getAllByRole('row').slice(1).map((row) => row.querySelectorAll('th, td')[1]?.textContent ?? '');
  }

  it('PROTOKOLL: an order, a slip and an order confirmation read as what they are, never as «Rechnung»', async () => {
    expect(await kindsShown(['invoice', 'quote', 'dunning_run', 'purchase_order', 'delivery_note', 'order_confirmation'])).toEqual([
      'Rechnung',
      'Offerte',
      'Mahnung',
      'Bestellung',
      'Lieferschein',
      'Auftragsbestätigung',
    ]);
  });

  it('PROTOKOLL: a kind without a word reads «Dokument», never another document', async () => {
    expect(await kindsShown(['some_future_kind', 'constructor', ''])).toEqual(['Dokument', 'Dokument', 'Dokument']);
  });

  it('PROTOKOLL: every kind the engine writes into the log has its own word', async () => {
    // `recordDispatch` accepts no other kind than these (the type), so this list is complete.
    const kinds = Object.keys(DISPATCH_READ_VERB);
    const words = await kindsShown(kinds);
    expect(words).not.toContain('Dokument');
    expect(new Set(words).size).toBe(kinds.length);
  });

  it('PROTOKOLL: an order confirmation, a slip and a purchase order show their number, and a withheld one never', async () => {
    const user = userEvent.setup();
    const bare = { documentId: null, documentNumber: null };
    render(
      tree({
        ...baseCanned(),
        list_dispatches: ok({
          dispatches: [
            ROW({ ...bare, dispatchId: 'dsp_1', documentKind: 'order_confirmation', subjectResolved: 'Auftragsbestätigung AU-2026-0007' }),
            ROW({ ...bare, dispatchId: 'dsp_2', documentKind: 'delivery_note', subjectResolved: 'Lieferschein LS-2026-0004' }),
            ROW({ ...bare, dispatchId: 'dsp_3', documentKind: 'purchase_order', subjectResolved: 'Bestellung B-2026-0002', outcome: 'degraded', degradeReason: 'needs_supplier_email' }),
            // Even an answer that carried both would say nothing of the document.
            ROW({ ...bare, dispatchId: 'dsp_4', documentKind: 'delivery_note', subjectResolved: 'Lieferschein LS-2026-0009', withheld: 'read_sales' }),
          ],
          texts: [],
        }),
      }),
    );
    await user.click(await screen.findByRole('tab', { name: de.dispatch.tab.log }));
    for (const words of ['Auftragsbestätigung AU-2026-0007', 'Lieferschein LS-2026-0004', 'Bestellung B-2026-0002']) expect(await screen.findByText(words)).toBeInTheDocument();
    expect(screen.getByText(/Lieferant ohne E-Mail-Adresse/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/LS-2026-0009/);
    await user.click(screen.getByRole('button', { name: de.dispatch.log.search }));
    const search = screen.getByRole('searchbox', { name: de.dispatch.log.search });
    await user.type(search, 'LS-2026-0004');
    expect(screen.getAllByRole('row')).toHaveLength(2);
    await user.clear(search);
    await user.type(search, 'LS-2026-0009');
    // The heads stay over a list the search has emptied; no row and no word of the held back slip is under them.
    expect(screen.getByText(de.dispatch.log.noMatchSearchHint)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Lieferschein LS/);
  });

  it('PROTOKOLL: a document this seat may not read shows the padlock with the right it needs, no link, and no search finds it', async () => {
    const user = userEvent.setup();
    render(
      tree({
        ...baseCanned(),
        list_dispatches: ok({
          dispatches: [
            ROW({ contactName: 'Muster AG', documentNumber: null, subjectResolved: null, bodyResolved: null, withheld: 'read_sales' }),
            ROW({ dispatchId: 'dsp_2', documentKind: 'dunning_run', documentId: null, dunningRunId: 'dun_1', dunningRunDate: null, contactName: 'Probe Sàrl', subjectResolved: null, bodyResolved: null, withheld: 'read_sales' }),
          ],
          texts: [],
        }),
      }),
    );
    await user.click(await screen.findByRole('tab', { name: de.dispatch.tab.log }));
    const table = within(await screen.findByRole('table'));
    const locks = table.getAllByText('Nicht sichtbar');
    expect(locks).toHaveLength(2);
    expect(locks[0]).toHaveAccessibleDescription('Dafür brauchst du das Recht «Belege und Zahlungen lesen».');
    expect(table.queryByRole('link')).toBeNull();
    expect(table.getByText(/Muster AG/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: de.dispatch.log.search }));
    await user.type(screen.getByRole('searchbox', { name: de.dispatch.log.search }), 'R-2026-0001');
    expect(screen.getByText(de.dispatch.log.noMatchSearchHint)).toBeInTheDocument();
    expect(screen.queryByText('Nicht sichtbar')).toBeNull();
  });

  it('PROTOKOLL: the empty log promises only what the engine writes into it', async () => {
    const user = userEvent.setup();
    render(tree({ ...baseCanned(), list_dispatches: ok({ dispatches: [], texts: [] }) }));
    await user.click(await screen.findByRole('tab', { name: de.dispatch.tab.log }));
    // `recordDispatch` runs in the e-mail sends and in `quotes_send`; a letter marked as posted and a cash receipt write no row here.
    expect(await screen.findByText('E-Mails aus TILL (ohne Kassenquittungen) und Offerten, die du als versendet markierst, stehen hier.')).toBeInTheDocument();
    expect(en.dispatch.log.emptyHint).toBe('E-mails sent from TILL (except cash receipts) and quotes you mark as sent show here.');
  });

  it('PROTOKOLL: a kind this version does not know is locked without naming a right', async () => {
    const user = userEvent.setup();
    render(tree({ ...baseCanned(), list_dispatches: ok({ dispatches: [ROW({ documentKind: 'some_future_kind', subjectResolved: null, bodyResolved: null, withheld: 'unknown_kind' })], texts: [] }) }));
    await user.click(await screen.findByRole('tab', { name: de.dispatch.tab.log }));
    const table = within(await screen.findByRole('table'));
    expect(table.getByText('Nicht sichtbar')).toBeInTheDocument();
    expect(table.queryByRole('link')).toBeNull();
    expect(document.body.textContent).not.toMatch(/Dafür brauchst du das Recht|unknown_kind/);
  });

  it('DEGRADE REASON (f3): a known code renders its humanised label, an unknown code degrades gracefully to a humanised form, never the raw token', async () => {
    const user = userEvent.setup();
    render(
      tree({
        ...baseCanned(),
        list_dispatches: ok({
          dispatches: [
            ROW({ dispatchId: 'dsp_known', outcome: 'degraded', degradeReason: 'needs_customer_email', recipientEmail: null }),
            // A future/unknown code the catalogue does not carry: it must still humanise, not leak.
            ROW({ dispatchId: 'dsp_unknown', outcome: 'failed', degradeReason: 'quota_exhausted', recipientEmail: null }),
            // A prefixed code (`render_failed:<detail>`): resolves on its head, the detail never bleeds.
            ROW({ dispatchId: 'dsp_prefixed', outcome: 'failed', degradeReason: 'render_failed:boom', recipientEmail: null }),
          ],
          texts: [],
        }),
      }),
    );
    await user.click(await screen.findByRole('tab', { name: de.dispatch.tab.log }));
    const table = within(await screen.findByRole('table'));
    // Known code: the catalogue label, not the code.
    expect(table.getByText(new RegExp(de.dispatch.log.degradeReason.needs_customer_email))).toBeInTheDocument();
    expect(table.queryByText(/needs_customer_email/)).not.toBeInTheDocument();
    // Unknown code: humanised ("Quota exhausted"), never the raw `quota_exhausted`.
    expect(table.getByText(/Quota exhausted/)).toBeInTheDocument();
    expect(table.queryByText(/quota_exhausted/)).not.toBeInTheDocument();
    // Prefixed code: the head resolves through the catalogue, the `:boom` detail never renders.
    expect(table.getByText(new RegExp(de.dispatch.log.degradeReason.render_failed))).toBeInTheDocument();
    expect(table.queryByText(/boom/)).not.toBeInTheDocument();
  });
});
