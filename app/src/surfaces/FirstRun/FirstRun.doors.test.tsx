/**
 * Erste Schritte, pick C «Drei Türen» (owner, 17.12.2026; frame `docs/ux/einrichtung-frame.md` S1, S8): the first
 * start stays today's screen with two more icons, «Eigener Server» and «TILL Cloud», each opening its act in place.
 * Once a second company is entered, a quiet link offers the profile «Mehrere Firmen» as a Vorschau. Both are
 * settings (`setup.first_run_shape`, `setup.profile_suggest`) read from the open book.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { watchReads } from '../../test-transport';
import { serverAddress, CLOUD_STATUS } from '../../lib/cloud';
import { FirstRun } from './FirstRun';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const setting = (key: string, value: unknown) => ok({ setting: { key, value } });
const DELIVERY = ok({ mode: 'up', scheduler: { enabled: false, lastTickAt: null, nextTickAt: null } });
const GRUPPE = { meta: { id: 'gruppe', label: { en: 'Several companies', 'de-CH': 'Mehrere Firmen' } }, layers: {} };

function Where() {
  const loc = useLocation();
  return <span data-testid="where">{loc.pathname + loc.search}</span>;
}

function setup(opts: { workspaces?: number; shape?: string; suggest?: string; standards?: unknown[] } = {}) {
  const calls: string[] = [];
  const settings: Record<string, string> = { 'setup.first_run_shape': opts.shape ?? 'doors', 'setup.profile_suggest': opts.suggest ?? 'on' };
  const inner: Transport = async (action, input) => {
    calls.push(action);
    const i = (input ?? {}) as Record<string, unknown>;
    if (action === 'delivery_status') return DELIVERY;
    if (action === 'list_workspaces') return ok({ workspaces: Array.from({ length: opts.workspaces ?? 0 }, (_, n) => ({ id: `ws-${n}`, name: `Firma ${n}` })) });
    if (action === 'list_restorable_backups') return ok({ backups: [], currentSchemaVersion: 6 });
    if (action === 'settings_get') return setting(String(i.key), settings[String(i.key)]);
    if (action === 'config_standards') return ok({ standards: opts.standards ?? [GRUPPE] });
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  const client = new TillClient(watchReads(inner));
  render(
    <MemoryRouter initialEntries={['/first-run']}>
      <I18nProvider initialLocale="de-CH">
        <TillClientProvider client={client}>
          <WorkspaceProvider initialId={(opts.workspaces ?? 0) > 0 ? 'ws-0' : null}>
            <Routes>
              <Route path="/first-run" element={<FirstRun />} />
              <Route path="*" element={<Where />} />
            </Routes>
          </WorkspaceProvider>
        </TillClientProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
  return { calls };
}

afterEach(() => vi.restoreAllMocks());

describe('FirstRun, pick C', () => {
  it('one person sees today\'s screen with server and Cloud as two more icons, nothing open at rest', async () => {
    setup();
    await screen.findByText(/Läuft als:/);
    for (const name of ['Backup wiederherstellen', 'Hauptbuch öffnen', 'Eigener Server', 'TILL Cloud']) {
      expect(screen.getByRole('button', { name })).toHaveAttribute('aria-expanded', 'false');
    }
    expect(screen.getByRole('button', { name: 'Anlegen' })).toHaveClass('btn--primary');
    expect(screen.queryByRole('region', { name: /^(Eigener Server|TILL Cloud)$/ })).toBeNull();
    // No question about size, and no offer while no book exists.
    expect(screen.queryByText(/Allein|Gruppe/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Profil Mehrere Firmen/ })).toBeNull();
  });

  it('the server icon opens an address field in place; Öffnen waits for an address it can open', async () => {
    const user = userEvent.setup();
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    setup();
    await screen.findByText(/Läuft als:/);
    await user.click(screen.getByRole('button', { name: 'Eigener Server' }));
    const panel = screen.getByRole('region', { name: 'Eigener Server' });
    const go = screen.getByRole('button', { name: 'Öffnen' });
    expect(go).toBeDisabled();
    expect(go).toHaveClass('btn--primary');
    expect(screen.getByRole('button', { name: 'Anlegen' })).toHaveClass('btn--secondary');
    await user.type(screen.getByLabelText('Adresse deines Servers'), 'till.muster-holding.example');
    expect(go).toBeEnabled();
    await user.click(go);
    expect(open).toHaveBeenCalledWith('https://till.muster-holding.example/', '_blank', 'noopener,noreferrer');
    expect(panel).toContainElement(screen.getByRole('link', { name: 'Server aufsetzen' }));
  });

  it('before launch the Cloud icon leads to the waitlist, with no price', async () => {
    const user = userEvent.setup();
    setup();
    await screen.findByText(/Läuft als:/);
    expect(CLOUD_STATUS).toBe('waitlist');
    await user.click(screen.getByRole('button', { name: 'TILL Cloud' }));
    const link = screen.getByRole('link', { name: 'Auf die Warteliste' });
    expect(link).toHaveAttribute('href', 'https://tillbooks.ch/de/gehostet/');
    expect(screen.getByRole('region', { name: 'TILL Cloud' }).textContent).not.toMatch(/CHF/);
  });

  it('setup.first_run_shape = today drops the two icons', async () => {
    setup({ workspaces: 1, shape: 'today' });
    await screen.findByText(/Läuft als:/);
    await screen.findByRole('link', { name: 'Zur Übersicht' });
    await vi.waitFor(() => expect(screen.queryByRole('button', { name: 'Eigener Server' })).toBeNull());
    expect(screen.queryByRole('button', { name: 'TILL Cloud' })).toBeNull();
  });

  it('once a second company is entered, a link offers the profile Mehrere Firmen and opens its Vorschau', async () => {
    const user = userEvent.setup();
    setup({ workspaces: 1 });
    await screen.findByRole('link', { name: 'Zur Übersicht' });
    expect(screen.queryByRole('button', { name: 'Profil Mehrere Firmen ansehen' })).toBeNull();
    await user.type(screen.getByLabelText('Firmenname'), 'Muster Handel GmbH');
    const offer = await screen.findByRole('button', { name: 'Profil Mehrere Firmen ansehen' });
    await user.click(offer);
    expect(screen.getByTestId('where').textContent).toBe('/configuration?vorlage=gruppe');
  });

  it('no offer with setup.profile_suggest = off, and none when the build has no such profile', async () => {
    const user = userEvent.setup();
    setup({ workspaces: 1, suggest: 'off' });
    await screen.findByRole('link', { name: 'Zur Übersicht' });
    await user.type(screen.getByLabelText('Firmenname'), 'Muster Handel GmbH');
    expect(screen.queryByRole('button', { name: 'Profil Mehrere Firmen ansehen' })).toBeNull();
  });

  it('the first company of a fresh device never sees the offer', async () => {
    const user = userEvent.setup();
    setup({ workspaces: 0 });
    await screen.findByText(/Läuft als:/);
    await user.type(screen.getByLabelText('Firmenname'), 'Atelier Feldmann GmbH');
    expect(screen.queryByRole('button', { name: 'Profil Mehrere Firmen ansehen' })).toBeNull();
  });
});

describe('serverAddress', () => {
  it('takes a host or an https URL, refuses what a browser should not open', () => {
    expect(serverAddress('till.muster-holding.example')).toBe('https://till.muster-holding.example/');
    expect(serverAddress('https://till.muster-holding.example/studio')).toBe('https://till.muster-holding.example/studio');
    expect(serverAddress('http://localhost:8788')).toBe('http://localhost:8788/');
    expect(serverAddress('http://till.muster-holding.example')).toBeNull();
    expect(serverAddress('javascript:alert(1)')).toBeNull();
    expect(serverAddress('intranet')).toBeNull();
    expect(serverAddress('  ')).toBeNull();
  });
});
