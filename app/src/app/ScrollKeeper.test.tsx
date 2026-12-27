import { describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';

import { TillClientProvider } from '../lib/client-context';
import { TillClient, type Transport } from '../lib/client';
import { WorkspaceProvider } from './workspace';
import { I18nProvider } from '../i18n';
import { backState, SurfaceHeader } from '../components/SurfaceHeader';
import { ScrollKeeper } from './ScrollKeeper';

const none: Transport = () => Promise.resolve({ status: 200, body: { ok: true } } as never);

function Steps() {
  const navigate = useNavigate();
  return (
    <>
      <button type="button" onClick={() => navigate(-1)}>Browser zurück</button>
      <button type="button" onClick={() => navigate('/a?range=quarter', { replace: true })}>Quartal</button>
      <Link to="/b" state={backState('/a?range=quarter', 'Seite A')}>Zahl</Link>
    </>
  );
}

/** jsdom has no layout: a main whose scrollTop stops at what `room` leaves, as a real one does. */
function open() {
  let room = 2000;
  render(
    <TillClientProvider client={new TillClient(none)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter initialEntries={['/a']}>
            <main id="main-content"><Steps /><Routes><Route path="/a" element={<p>A</p>} /><Route path="/b" element={<SurfaceHeader title="B" />} /></Routes></main>
            <ScrollKeeper />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  const main = document.getElementById('main-content') as HTMLElement;
  let top = 0;
  Object.defineProperty(main, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => { top = Math.max(0, Math.min(v, room)); } });
  return { main, scroll: (v: number) => { main.scrollTop = v; fireEvent.scroll(main); }, setRoom: (v: number) => { room = v; main.scrollTop = top; } };
}
const press = (name: string) => fireEvent.click(screen.getByText(name));
const frames = () => act(() => new Promise((r) => setTimeout(r, 80)));

describe('ScrollKeeper', () => {
  it('a new page starts at its top, and Back comes to where the page was left, once it is long enough again', async () => {
    const page = open();
    page.scroll(900);
    press('Quartal');
    expect(page.main.scrollTop).toBe(900);
    press('Zahl');
    expect(page.main.scrollTop).toBe(0);
    page.setRoom(100);
    press('Browser zurück');
    await frames();
    expect(page.main.scrollTop).toBe(100);
    page.setRoom(2000);
    await frames();
    expect(page.main.scrollTop).toBe(900);
  });

  it('what loads late above the place does not push it on', async () => {
    const page = open();
    page.scroll(900);
    press('Zahl');
    press('Browser zurück');
    await frames();
    expect(page.main.scrollTop).toBe(900);
    page.main.scrollTop = 944;
    await frames();
    expect(page.main.scrollTop).toBe(900);
  });

  it('the way back in the page header does the same', async () => {
    const page = open();
    press('Quartal');
    page.scroll(700);
    press('Zahl');
    fireEvent.click(screen.getByRole('link', { name: /Seite A/ }));
    await frames();
    expect(page.main.scrollTop).toBe(700);
  });

  it('after a return by the header, the next Back finds the place too', async () => {
    const page = open();
    press('Quartal');
    page.scroll(400);
    press('Zahl');
    fireEvent.click(screen.getByRole('link', { name: /Seite A/ }));
    await frames();
    expect(page.main.scrollTop).toBe(400);
    press('Zahl');
    expect(page.main.scrollTop).toBe(0);
    press('Browser zurück');
    await frames();
    expect(page.main.scrollTop).toBe(400);
  });

  it('a person who scrolls while the page still grows keeps their place', async () => {
    const page = open();
    page.scroll(900);
    press('Zahl');
    page.setRoom(100);
    press('Browser zurück');
    fireEvent.wheel(window);
    page.scroll(40);
    page.setRoom(2000);
    await frames();
    expect(page.main.scrollTop).toBe(40);
  });
});
