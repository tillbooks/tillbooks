/**
 * G4 + G5 (EBICS release plan): the channel panel speaks of the channel's own bank, never of ZKB by
 * default, says at once when nothing could be sent to the bank, and prefills the host data a directory
 * entry carries. Every identifier here is invented.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { installMemoryStorage } from '../../lib/test-support';
import { CapabilitiesContext, CAP, type Capabilities } from '../../lib/capabilities';
import { EbicsChannelPanel } from './EbicsChannelPanel';
import type { BankAccount } from './model';

const ACCOUNTS: BankAccount[] = [{ id: 'ba_1', name: 'Kontokorrent', iban: 'CH93 0076 2011 6238 5295 7' } as BankAccount];

const BASE = {
  connectionId: 'ebconn_9',
  channelKind: 'ebics',
  host: { hostId: 'EXAMPLEHOST', partnerId: 'PARTNER01', userId: 'USER01' },
  protocolVersion: 'H005',
  activatedAt: null,
  ceremony: { ini: 'confirmed', hia: 'confirmed', refusal: null as string | null },
  accounts: [{ bankAccountId: 'ba_1', iban: 'CH9300762011623852957', newestStatement: null }],
  lastSyncAt: null,
  pendingIniLetter: null,
  pendingStatements: [],
  recentOrders: [],
  keystore: { kind: 'file', state: 'ready', persistent: true },
};

const lines = (ch: string) => Array.from({ length: 4 }, () => Array.from({ length: 8 }, () => ch.toUpperCase().repeat(2)).join(' '));
const HASHES = { electronicSignature: '', authentication: 'a'.repeat(64), encryption: 'b'.repeat(64) };
const KEY_LINES = {
  authentication: { certificate: lines('c'), key: null, spki: lines('a') },
  encryption: { certificate: lines('d'), key: null, spki: lines('b') },
};

function ok(body: Record<string, unknown>): RestResponse {
  return { status: 200, body: { ok: true, ...body } };
}

function caps(held: readonly string[]): Capabilities {
  return {
    whoami: { actor: 'studio', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'viewer', capabilities: [...held] },
    can: (capability) => held.includes(capability),
    refresh: () => undefined,
  };
}

function renderPanel(transport: Transport, locale: 'en' | 'de-CH' = 'en') {
  return render(
    <MemoryRouter>
      <I18nProvider initialLocale={locale}>
        <WorkspaceProvider initialId="ws_test">
          <TillClientProvider client={new TillClient(transport)}>
            <CapabilitiesContext.Provider value={caps([CAP.pay])}>
              <EbicsChannelPanel accounts={ACCOUNTS} />
            </CapabilitiesContext.Provider>
          </TillClientProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
}

const NOT_FOUND: RestResponse = { status: 404, body: { ok: false, error: 'x' } };

beforeEach(() => {
  installMemoryStorage();
});

describe('G5: a bank that is not ZKB is never called ZKB', () => {
  it('the refusal, the waiting line and the blocked line name the channel bank', async () => {
    const channel = { ...BASE, bankName: 'Raiffeisen', state: 'ini_sent', ceremony: { ini: '091002', hia: '091002', refusal: 'init_refused' } };
    renderPanel(async (action) => (action === 'bank_channel_status' ? ok({ channels: [channel] }) : NOT_FOUND));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/Raiffeisen refused INI and HIA with 091002/));
    expect(document.body.textContent).not.toMatch(/ZKB/);
  });

  it('with no bank name the sentence says "your bank" (en) and "deine Bank" (de-CH)', async () => {
    const channel = { ...BASE, state: 'ini_sent', ceremony: { ini: '091002', hia: '091002', refusal: 'init_refused' } };
    const { unmount } = renderPanel(async (action) => (action === 'bank_channel_status' ? ok({ channels: [channel] }) : NOT_FOUND));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/^your bank refused|Your bank refused INI and HIA/));
    unmount();
    renderPanel(async (action) => (action === 'bank_channel_status' ? ok({ channels: [channel] }) : NOT_FOUND), 'de-CH');
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/Deine Bank hat INI und HIA mit 091002 abgelehnt/));
    expect(document.body.textContent).not.toMatch(/ZKB/);
  });

  it('de-CH takes the case from the bank name: dative for "bei", nominative for the subject', async () => {
    const channel = { ...BASE, bankName: 'UBS', state: 'blocked' };
    renderPanel(async (action) => (action === 'bank_channel_status' ? ok({ channels: [channel] }) : NOT_FOUND), 'de-CH');
    await waitFor(() => expect(screen.getByText(/Sperren bei der UBS: per Telefon\./)).toBeInTheDocument());
    expect(screen.getByText(/mit den Hashwerten, die die UBS veröffentlicht/)).toBeInTheDocument();
  });

  it('the key review points at the hashes the bank publishes, shows the directory note when there is one, never a ZKB sheet', async () => {
    const note = { en: 'Example Bank prints its hashes in its contract letter.', 'de-CH': 'Die Example Bank druckt ihre Hashwerte im Vertragsbrief.' };
    const channel = { ...BASE, bankName: 'Example Bank', keyHashSource: note, state: 'pending_bank_activation' };
    renderPanel(async (action, input) => {
      if (action === 'bank_channel_status') return ok({ channels: [channel] });
      if (action === 'bank_channel_connect' && (input as Record<string, unknown>).confirmBankKeys !== true) {
        return ok({ connectionId: 'ebconn_9', state: 'pending_bank_activation', bankKeyHashes: HASHES, bankKeyLines: KEY_LINES });
      }
      return NOT_FOUND;
    });
    await waitFor(() => expect(screen.getByText('Waiting on the bank')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /fetch and compare the bank keys/i }));
    const review = await screen.findByRole('region', { name: /compare and confirm the bank keys/i });
    expect(within(review).getByText(/hash values Example Bank publishes itself for EBICS 3\.0 \(H005\) with certificates/)).toBeInTheDocument();
    expect(within(review).getByText(note.en)).toBeInTheDocument();
    expect(within(review).getByText('These values match the ones Example Bank publishes')).toBeInTheDocument();
    expect(review.textContent).not.toMatch(/ZKB|Verbindungsparameter|H005 mit Zertifikat/);
  });

  it('a mismatch names the channel bank', async () => {
    const channel = { ...BASE, bankName: 'Example Bank', state: 'bank_keys_changed' };
    renderPanel(async (action, input) => {
      if (action === 'bank_channel_status') return ok({ channels: [channel] });
      if (action === 'bank_channel_connect' && (input as Record<string, unknown>).confirmBankKeys !== true) {
        return ok({ connectionId: 'ebconn_9', state: 'bank_keys_changed', bankKeyHashes: HASHES, bankKeyLines: KEY_LINES });
      }
      if (action === 'bank_channel_connect') return { status: 422, body: { ok: false, error: 'bank_keys_mismatch' } };
      return NOT_FOUND;
    });
    await waitFor(() => expect(screen.getByText(/Example Bank's keys have changed/)).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /fetch and compare the bank keys/i }));
    const review = await screen.findByRole('region', { name: /compare and confirm the bank keys/i });
    await userEvent.click(within(review).getByRole('checkbox'));
    await userEvent.click(within(review).getByRole('button', { name: 'Confirm the bank keys' }));
    await waitFor(() => expect(screen.getByText(/Example Bank now sends other keys than the ones you checked/)).toBeInTheDocument());
    expect(document.body.textContent).not.toMatch(/ZKB/);
  });

  it('the eBanking pickup warning is ZKB-only: another bank gets the neutral line', async () => {
    const other = { ...BASE, bankName: 'Example Bank', state: 'active' };
    const { unmount } = renderPanel(async (action) => (action === 'bank_channel_status' ? ok({ channels: [other] }) : NOT_FOUND));
    await waitFor(() => expect(screen.getByText('Active')).toBeInTheDocument());
    await userEvent.click(screen.getByText('Details and management'));
    expect(screen.queryByText(/All data not yet retrieved/)).not.toBeInTheDocument();
    expect(screen.getByText(/does not mark them as retrieved/)).toBeInTheDocument();
    unmount();
    renderPanel(async (action) => (action === 'bank_channel_status' ? ok({ channels: [{ ...other, bankName: 'ZKB' }] }) : NOT_FOUND));
    await waitFor(() => expect(screen.getByText('Active')).toBeInTheDocument());
    await userEvent.click(screen.getByText('Details and management'));
    expect(screen.getByText(/All data not yet retrieved/)).toBeInTheDocument();
  });
});

describe('G5: the bank picker prefills what the entry carries', () => {
  const entry = (over: Record<string, unknown>) => ({
    bic: 'EXMPCHZZXXX',
    names: ['Example Bank'],
    hostUrl: null,
    hostId: null,
    ebicsNote: 'Example Bank offers EBICS.',
    segments: ['business'],
    iniLetterAddress: 'Post it.',
    quirks: { dateRangeSupported: null, btfNotes: null, protocolVersions: ['3.0'] },
    feeNote: { text: 'Ask.', verified: false, asOf: '2026-08-18' },
    ...over,
  });

  async function pick(banks: Record<string, unknown>[]) {
    renderPanel(async (action) => {
      if (action === 'bank_channel_status') return ok({ channels: [] });
      if (action === 'bank_channel_directory') return ok({ banks });
      return NOT_FOUND;
    });
    await waitFor(() => expect(screen.getByText(/importing statements by hand/i)).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /connect a channel/i }));
    await userEvent.type(await screen.findByLabelText('Bank'), 'Example');
    await userEvent.click(await screen.findByRole('option', { name: /Example Bank/ }));
  }

  it('an entry with host data fills Host URL and Host ID, and the fields stay editable', async () => {
    await pick([entry({ hostUrl: 'https://ebics.example.test/ebics', hostId: 'EXAMPLEID' })]);
    const url = screen.getByLabelText('Host URL') as HTMLInputElement;
    const id = screen.getByLabelText('Host ID') as HTMLInputElement;
    expect(url.value).toBe('https://ebics.example.test/ebics');
    expect(id.value).toBe('EXAMPLEID');
    await userEvent.type(id, 'X');
    expect(id.value).toBe('EXAMPLEIDX');
  });

  it('an entry without host data prefills nothing and keeps what the person typed', async () => {
    renderPanel(async (action) => {
      if (action === 'bank_channel_status') return ok({ channels: [] });
      if (action === 'bank_channel_directory') return ok({ banks: [entry({})] });
      return NOT_FOUND;
    });
    await waitFor(() => expect(screen.getByText(/importing statements by hand/i)).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /connect a channel/i }));
    await userEvent.type(await screen.findByLabelText('Host ID'), 'TYPED');
    await userEvent.type(screen.getByLabelText('Bank'), 'Example');
    await userEvent.click(await screen.findByRole('option', { name: /Example Bank/ }));
    expect((screen.getByLabelText('Host ID') as HTMLInputElement).value).toBe('TYPED');
    expect((screen.getByLabelText('Host URL') as HTMLInputElement).value).toBe('');
  });
});

describe('G4: a connect that sent nothing says so at once', () => {
  it('needs_bank_transport at connect shows the notice and the card does not read as sent', async () => {
    let connected = false;
    const sentChannel = { ...BASE, bankName: 'Example Bank', state: 'keys_generated', ceremony: { ini: 'unsent', hia: 'unsent', refusal: null as string | null } };
    renderPanel(async (action) => {
      if (action === 'bank_channel_status') return ok({ channels: connected ? [sentChannel] : [] });
      if (action === 'bank_channel_directory') return ok({ banks: [] });
      if (action === 'bank_channel_connect') {
        connected = true;
        return ok({ connectionId: 'ebconn_9', state: 'keys_generated', transmitted: false, reason: 'needs_bank_transport' });
      }
      return NOT_FOUND;
    });
    await waitFor(() => expect(screen.getByText(/importing statements by hand/i)).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /connect a channel/i }));
    await userEvent.type(await screen.findByLabelText('Host URL'), 'https://ebics.example.test/ebics');
    await userEvent.type(screen.getByLabelText('Host ID'), 'EXAMPLEHOST');
    await userEvent.type(screen.getByLabelText('Partner ID'), 'PARTNER01');
    await userEvent.type(screen.getByLabelText('User ID'), 'USER01');
    await userEvent.click(screen.getAllByRole('button', { name: /connect a channel/i }).at(-1)!);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('The bank connection is switched off on this TILL. Nothing was sent to your bank.'));
    expect(screen.getByText('Nothing was sent to Example Bank yet. The bank connection is switched off on this TILL.')).toBeInTheDocument();
    expect(screen.queryByText(/are on their way/)).not.toBeInTheDocument();
  });

  it('a channel whose legs went out still reads as on their way', async () => {
    const channel = { ...BASE, bankName: 'Example Bank', state: 'ini_sent', ceremony: { ini: 'confirmed', hia: 'failed', refusal: null as string | null } };
    renderPanel(async (action) => (action === 'bank_channel_status' ? ok({ channels: [channel] }) : NOT_FOUND));
    await waitFor(() => expect(screen.getByText(/INI and HIA are on their way, but Example Bank has not confirmed both yet/)).toBeInTheDocument());
  });

  it('the key fetch without a wire says the same plain sentence', async () => {
    const channel = { ...BASE, bankName: 'Example Bank', state: 'keys_generated', ceremony: { ini: 'unsent', hia: 'unsent', refusal: null as string | null } };
    renderPanel(async (action) => {
      if (action === 'bank_channel_status') return ok({ channels: [channel] });
      if (action === 'bank_channel_connect') return ok({ connectionId: 'ebconn_9', state: 'keys_generated', transmitted: false, reason: 'needs_bank_transport' });
      return NOT_FOUND;
    });
    await waitFor(() => expect(screen.getByText(/Nothing was sent to Example Bank yet/)).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /send again/i }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('The bank connection is switched off on this TILL. Nothing was sent to Example Bank.'));
  });
});
