/**
 * Round 4 of the approval race (18.12.2026, defect repair): "Übernehmen und buchen" posts the draft the commit just
 * made from what the person reviewed, or nothing. The post carries the stamp the `capture_commit` answer gave as
 * `post_vendor_bill`'s `expectedFingerprint`; a bill another writer changed in between is refused, the mismatch
 * sentence shows, and nothing is booked. The payloads are shaped like `core/purchase/capture.ts` answers them; the
 * supplier is invented.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesContext, CAP, type Capabilities } from '../../lib/capabilities';
import { recordedOk } from '../../lib/test-support';
import Capture from './index';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;
const ok = (data: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const QUEUE = ok({
  captures: [
    { id: 'cap1', status: 'needs_review', qrPresent: true, swicoPresent: false, createdAt: '2026-03-01T09:00:00.000Z', targetKind: null, targetId: null, fields: [] },
  ],
});
const DETAIL = ok({
  documentId: 'file_1',
  capture: { id: 'cap1', status: 'needs_review', qrPresent: true, swicoPresent: false, createdAt: '2026-03-01T09:00:00.000Z', targetKind: null, targetId: null },
  fields: [
    { key: 'vendor_name', value: 'Talmühle Getreide AG', provenance: 'qr', confidence: 'high', superseded: false },
    { key: 'amount', value: { minor: 21620, currency: 'CHF' }, provenance: 'qr', confidence: 'high', superseded: false },
    { key: 'invoice_date', value: '2026-02-27', provenance: 'qr', confidence: 'high', superseded: false },
  ],
});
const READS: Canned = {
  list_captures: QUEUE,
  get_capture: DETAIL,
  list_accounts: { status: 200, body: recordedOk(listAccountsFixture) },
  list_contacts: ok({ contacts: [{ id: 'c_tal', name: 'Talmühle Getreide AG', partyRole: 'vendor' }] }),
  vat_codes: ok({ taxCodes: [{ code: 'VST-M', kind: 'input', rateBp: 0, formLine: '400', label: 'Vorsteuer Material', active: true }] }),
  list_vendor_bills: ok({ bills: [] }),
};

const CAPS: Capabilities = {
  whoami: { actor: 'u1', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'bookkeeper', capabilities: [CAP.manageFiles, CAP.post] },
  can: (c) => c === CAP.manageFiles || c === CAP.post,
  refresh: () => undefined,
};

function renderCapture(canned: Canned) {
  const transport: Transport = async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input as Record<string, unknown>) : entry;
  };
  render(
    <MemoryRouter initialEntries={['/capture-inbox?capture=cap1']}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <TillClientProvider client={new TillClient(transport)}>
            <CapabilitiesContext.Provider value={CAPS}>
              <Capture />
            </CapabilitiesContext.Provider>
          </TillClientProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
}

async function commitAndPost() {
  const commit = await screen.findByRole('button', { name: 'Übernehmen und buchen' });
  await userEvent.type(screen.getByRole('combobox', { name: 'Lieferant zuordnen' }), 'Talm');
  await userEvent.keyboard('{Enter}');
  await userEvent.type(screen.getByRole('combobox', { name: 'Aufwandskonto' }), '4200');
  await userEvent.keyboard('{Enter}');
  await userEvent.click(screen.getByLabelText('Vorsteuer'));
  await userEvent.click(await screen.findByRole('option', { name: /^VST-M/ }));
  await waitFor(() => expect(commit).toBeEnabled());
  await userEvent.click(commit);
}

/** The engine's post: a stamp that is not the draft's current fingerprint refuses and books nothing. */
function casPost(current: { fp: string }, posts: Record<string, unknown>[], booked: string[]) {
  return (input: Record<string, unknown>): RestResponse => {
    posts.push(input);
    if (input.expectedFingerprint !== current.fp) {
      return { status: 409, body: { ok: false, error: 'approval_version_mismatch', vendorBillId: 'vb_1', expectedFingerprint: input.expectedFingerprint ?? null, actualFingerprint: current.fp } };
    }
    booked.push('vb_1');
    return ok({ vendorBillId: 'vb_1', status: 'posted', entryId: 'je_1' });
  };
}

describe('Übernehmen und buchen posts the draft the commit made, or nothing', () => {
  it('the post carries the stamp the commit answered', async () => {
    const posts: Record<string, unknown>[] = [];
    const booked: string[] = [];
    renderCapture({
      ...READS,
      capture_commit: () => ok({ captureId: 'cap1', targetKind: 'vendor_bill', targetId: 'vb_1', approvalFingerprint: 'vbf2:committed' }),
      post_vendor_bill: casPost({ fp: 'vbf2:committed' }, posts, booked),
    });
    await commitAndPost();
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ vendorBillId: 'vb_1', expectedFingerprint: 'vbf2:committed' });
    expect(booked).toEqual(['vb_1']);
  });

  it('a draft another writer changed after the commit: the post refuses, the mismatch sentence shows, nothing is booked', async () => {
    const posts: Record<string, unknown>[] = [];
    const booked: string[] = [];
    renderCapture({
      ...READS,
      capture_commit: () => ok({ captureId: 'cap1', targetKind: 'vendor_bill', targetId: 'vb_1', approvalFingerprint: 'vbf2:committed' }),
      post_vendor_bill: casPost({ fp: 'vbf2:other-writer' }, posts, booked),
    });
    await commitAndPost();
    expect(await screen.findByText(/Die Rechnung hat sich geändert, seit du sie geöffnet hast/)).toBeInTheDocument();
    expect(posts[0]).toMatchObject({ expectedFingerprint: 'vbf2:committed' });
    expect(booked).toEqual([]);
  });
});

/**
 * Round 5 (R4-F1): the commit carries the stamp of the fields `get_capture` showed as `expectedCaptureFingerprint`.
 * Fields another writer re-extracted since are refused `figures_changed`: the sentence shows, nothing is drafted or
 * posted. Mutant S4 (the commit sends no expectedCaptureFingerprint): both tests below red.
 */
describe('Übernehmen und buchen commits the fields the person saw, or nothing', () => {
  const STAMPED = ok({ ...(DETAIL.body as Record<string, unknown>), captureFingerprint: 'cfp1:seen' });

  it('the commit carries the captureFingerprint get_capture answered', async () => {
    const commits: Record<string, unknown>[] = [];
    renderCapture({
      ...READS,
      get_capture: STAMPED,
      capture_commit: (input) => {
        commits.push(input);
        return ok({ captureId: 'cap1', targetKind: 'vendor_bill', targetId: 'vb_1', approvalFingerprint: 'vbf2:committed' });
      },
      post_vendor_bill: ok({ vendorBillId: 'vb_1', status: 'posted', entryId: 'je_1' }),
    });
    await commitAndPost();
    await waitFor(() => expect(commits).toHaveLength(1));
    expect(commits[0]).toMatchObject({ captureId: 'cap1', expectedCaptureFingerprint: 'cfp1:seen' });
  });

  it('fields re-extracted since: the commit refuses figures_changed, the sentence shows, nothing is posted', async () => {
    const commits: Record<string, unknown>[] = [];
    const posts: Record<string, unknown>[] = [];
    renderCapture({
      ...READS,
      get_capture: STAMPED,
      capture_commit: (input) => {
        commits.push(input);
        if (input.expectedCaptureFingerprint !== 'cfp1:agent') {
          return { status: 409, body: { ok: false, error: 'figures_changed', captureId: 'cap1', expectedCaptureFingerprint: input.expectedCaptureFingerprint ?? null, actualCaptureFingerprint: 'cfp1:agent' } };
        }
        return ok({ captureId: 'cap1', targetKind: 'vendor_bill', targetId: 'vb_1', approvalFingerprint: 'vbf2:committed' });
      },
      post_vendor_bill: (input) => {
        posts.push(input);
        return ok({ vendorBillId: 'vb_1', status: 'posted', entryId: 'je_1' });
      },
    });
    await commitAndPost();
    expect(await screen.findByText(/Die Beleg-Daten haben sich geändert, seit du sie geöffnet hast/)).toBeInTheDocument();
    expect(commits[0]).toMatchObject({ expectedCaptureFingerprint: 'cfp1:seen' });
    expect(posts).toEqual([]);
  });
});
