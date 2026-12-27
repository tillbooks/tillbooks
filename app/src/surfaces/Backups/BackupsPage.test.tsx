/**
 * The page «Sicherungen» (C «Zeitlinie»): the days with the backups under them, what changed since, and the way back. Every
 * case of the panel it replaces (`Operations/DataBackup`) is here: the restore is asked first and sent `confirmed: true`,
 * each refusal reads its own sentence, a file from elsewhere is checked by its path, and the padlock names the right.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';

import { WorkspaceProvider, useWorkspace, useWorkspaceId } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { BackupsPage } from './BackupsPage';
import { barsOf, marksOf, nearestIntact, unsavedDays, type Backup } from './model';

type Input = Record<string, unknown>;
type Route = RestResponse | ((input: Input) => RestResponse);
const OK = (body: Input = {}): RestResponse => ({ status: 200, body: { ok: true, ...body } });
const NO = (body: Input): RestResponse => ({ status: 422, body: { ok: false, ...body } as never });

const B = (id: string, createdAt: string, more: Partial<Backup> = {}): Backup => ({
  backupId: id, kind: 'backup', artifactRef: `/support/backups/${id}.tillbackup`, byteSize: 2048, status: 'complete', createdBy: 'studio', createdAt, schemaVersion: 6, lastCheck: null, ...more,
});
const GOOD = { at: '2026-12-02T17:00:00.000Z', by: 'studio', result: 'intact' };
const NEW = B('new', '2026-12-02T16:40:00.000Z', { lastCheck: GOOD, tillVersion: '1.0.0-beta.11' });
const DAMAGED = B('bad', '2026-12-01T01:00:00.000Z', { lastCheck: { ...GOOD, result: 'backup_corrupt' } });
const EXPORT = B('exp', '2026-11-18T10:00:00.000Z', { kind: 'export', artifactRef: '/support/backups/exp.tillexport' });
const DAYS = [{ day: '2026-11-18', entries: 12 }, { day: '2026-12-02', entries: 5 }, { day: '2026-12-21', entries: 9 }];
const SINCE = {
  counts: { entry: 38, document: 6, contact: 1, stock: 3 },
  total: 48,
  matching: 3,
  notCompared: [] as string[],
  postedDiffer: { total: 0, entries: [] as unknown[] },
  changes: [
    { kind: 'entry', record: 'journal_entry', id: 'e1', count: 1, change: 'new', number: '1284', text: 'Fracht', amountMinor: 389440, currency: 'CHF', at: '2026-12-21T16:24:00.000Z', actor: 'agent' },
    { kind: 'contact', record: 'contact', id: 'c1', count: 1, change: 'changed', number: null, text: null, amountMinor: null, currency: null, at: null, actor: null, withheld: 'read_master_data' },
    { kind: 'stock', record: null, id: null, count: 3, change: 'changed', number: null, text: null, amountMinor: null, currency: null, at: '2026-12-20T10:00:00.000Z', actor: null },
  ],
};
const LIST = (...backups: Backup[]) => {
  const last = backups.find((b) => b.kind === 'backup' && b.status === 'complete');
  return OK({ backups, bookDays: DAYS, today: '2026-12-23', unsaved: { entries: last === undefined ? 26 : 9, since: last?.createdAt ?? null } });
};
const READ = OK({ schemaVersion: 6, entryCount: 1246, balanceOk: true, format: 'sqlite_snapshot' });

function At() {
  const { setWorkspaceId } = useWorkspace();
  return (
    <>
      <p>Offen: {useWorkspaceId()}</p>
      <button type="button" onClick={() => setWorkspaceId('ws_2')}>
        Anderes Unternehmen
      </button>
    </>
  );
}
function show(routes: Record<string, Route>) {
  const calls: [string, Input][] = [];
  const all: Record<string, Route> = {
    list_backups: LIST(NEW, DAMAGED, EXPORT),
    backup_changes: OK(SINCE),
    verify_backup: READ,
    list_workspaces: OK({ workspaces: [{ workspaceId: 'ws_1', name: 'Muster Handel AG' }] }),
    ...routes,
  };
  const inner: Transport = async (action, input) => {
    calls.push([action, input as Input]);
    const route = all[action];
    if (route === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof route === 'function' ? route(input as Input) : route;
  };
  render(
    <TillClientProvider client={new TillClient(inner)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_1">
          <MemoryRouter>
            <BackupsPage />
            <At />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { calls, sent: (verb: string) => calls.filter(([v]) => v === verb).map(([, i]) => i) };
}
const button = (name: string | RegExp) => screen.findByRole('button', { name });
/** Opens the question over the picked backup and answers it. */
const goBack = async () => {
  await userEvent.click(await button('Zurückspielen'));
  const ask = await screen.findByRole('region', { name: /^Zurück auf den Stand vom/ });
  await waitFor(() => expect(within(ask).getByRole('button', { name: 'Zurückspielen' })).toBeEnabled());
  await userEvent.click(within(ask).getByRole('button', { name: 'Zurückspielen' }));
};
/** The same over a file that is not in the list. */
const goBackToFile = async (path = '/some/backup.tillbackup') => {
  await userEvent.click(await button('Weitere Aktionen'));
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Sicherung hinzufügen' }));
  await userEvent.type(await screen.findByLabelText('Pfad zur Sicherung'), path);
};

describe('the time line', () => {
  it('counts the entries per day and puts the backups of a long span in fewer bars, none lost', () => {
    const days = barsOf(DAYS, '2026-12-23', 56);
    expect([days.length, days[0]!.from, days.at(-1)!.to]).toEqual([56, '2026-10-29', '2026-12-23']);
    expect(days.filter((b) => b.entries > 0).map((b) => [b.from, b.entries])).toEqual([['2026-11-18', 12], ['2026-12-02', 5], ['2026-12-21', 9]]);
    const year = barsOf(DAYS, '2026-12-23', 365);
    expect(year.length).toBeLessThanOrEqual(62);
    expect([year.at(-1)!.to, year.reduce((n, b) => n + b.entries, 0)]).toEqual(['2026-12-23', 26]);
  });

  it('gives the picked backup the place where several stand, and says how many there are', () => {
    const bars = barsOf([], '2026-12-23', 56);
    const [a, b, c] = [B('a', '2026-12-02T18:00:00.000Z'), B('b', '2026-12-02T08:00:00.000Z'), B('c', '2026-11-01T08:00:00.000Z')];
    expect(marksOf([a, b, c], bars, null, 1).map((m) => [m.backup.backupId, m.here])).toEqual([['c', 1], ['a', 2]]);
    expect(marksOf([a, b, c], bars, 'b', 1).map((m) => [m.backup.backupId, m.here])).toEqual([['c', 1], ['b', 2]]);
    expect(marksOf([B('late', '2026-12-02T23:30:00.000Z')], bars, null, 1)[0]!.bar).toBe(bars.findIndex((x) => x.from === '2026-12-03'));
  });

  it('a damaged backup never hides behind a healthy one, and its place says how many stand there', () => {
    const bars = barsOf([], '2026-12-23', 56);
    const healthy = B('ok', '2026-12-03T16:40:00.000Z', { lastCheck: GOOD });
    expect(marksOf([healthy, DAMAGED], bars, null, 3).map((m) => [m.backup.backupId, m.here])).toEqual([['bad', 2]]);
    expect(marksOf([healthy, DAMAGED], bars, 'ok', 3).map((m) => [m.backup.backupId, m.here, m.behind?.backupId])).toEqual([['ok', 2, 'bad']]);
  });

  it('counts as «since» only what came after the backup, on its own day too', () => {
    const later = (after: number, per = 62) => barsOf(DAYS, '2026-12-23', 56, per, { day: '2026-12-02', after }).filter((b) => b.entries > 0).map((b) => [b.entries, b.later]);
    expect(later(2)).toEqual([[12, 0], [5, 2], [9, 9]]);
    expect(later(0)).toEqual([[12, 0], [5, 0], [9, 9]]);
    // More than the day has is the day.
    expect(later(50)).toEqual([[12, 0], [5, 5], [9, 9]]);
    expect(later(1, 2)).toEqual([[12, 0], [14, 10]]);
  });

  it('counts the days without a backup only while something was entered since', () => {
    expect(unsavedDays({ entries: 9, since: NEW.createdAt }, '2026-12-23')).toBe(21);
    expect(unsavedDays({ entries: 0, since: NEW.createdAt }, '2026-12-23')).toBeNull();
    expect(unsavedDays({ entries: 26, since: null }, '2026-12-23')).toBeNull();
    // Entered after the backup on the very day: nothing is a day old yet.
    expect(unsavedDays({ entries: 1, since: '2026-12-23T07:00:00.000Z' }, '2026-12-23')).toBeNull();
    expect(nearestIntact([NEW, DAMAGED, EXPORT], DAMAGED)?.backupId).toBe('new');
  });
});

describe('the page', () => {
  it('opens on the newest backup with everything done since', async () => {
    const { sent } = show({});
    expect(await screen.findByText('21 Tage ungesichert')).toBeInTheDocument();
    expect(await screen.findByText('38 Buchungen')).toBeInTheDocument();
    expect(screen.getByText('6 Rechnungen und Offerten')).toBeInTheDocument();
    expect(screen.getByText('1 Kontakt')).toBeInTheDocument();
    expect(await screen.findByText('1284, Fracht')).toBeInTheDocument();
    expect(screen.getByText('geprüft 02.12.2026')).toBeInTheDocument();
    expect(sent('backup_changes').every((i) => i.backupId === 'new')).toBe(true);
    expect(sent('list_backups')[0]).toMatchObject({ workspaceId: 'ws_1', days: 56 });
  });

  it('says of a backup what it is: size, by whom, the TILL version and the file', async () => {
    show({});
    await userEvent.click(await button('Angaben zur Sicherung'));
    for (const fact of ['2.0 KB', 'Abgeschlossen', '1.0.0-beta.11', '/support/backups/new.tillbackup']) expect(await screen.findByText(fact)).toBeInTheDocument();
  });

  it('without a backup says so and keeps the one act that helps', async () => {
    show({ list_backups: LIST() });
    expect(await screen.findByText('Noch keine Sicherung')).toBeInTheDocument();
    expect(await button('Jetzt sichern')).toBeEnabled();
    expect(screen.queryByText(/ungesichert/)).toBeNull();
  });

  it('backs up and exports, reads the list again and opens the new one', async () => {
    let backups = [NEW];
    const { sent } = show({
      list_backups: () => LIST(...backups),
      create_backup: () => ((backups = [B('fresh', '2026-12-23T09:00:00.000Z'), NEW]), OK({ backupId: 'fresh' })),
      export_workspace: () => ((backups = [EXPORT, NEW]), OK({ backupId: 'exp' })),
    });
    await userEvent.click(await button('Jetzt sichern'));
    expect(await screen.findByText('Gesichert')).toBeInTheDocument();
    await waitFor(() => expect(sent('backup_changes').at(-1)).toMatchObject({ backupId: 'fresh' }));
    await userEvent.click(await button('Weitere Aktionen'));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Offen exportieren' }));
    expect(await screen.findByText('Exportiert')).toBeInTheDocument();
    expect(sent('export_workspace')).toHaveLength(1);
  });

  it('checks the picked backup without a path typed and keeps the answer', async () => {
    let checked: Backup = { ...NEW, lastCheck: null };
    const { sent } = show({
      list_backups: () => LIST(checked),
      check_backup: () => ((checked = { ...NEW, lastCheck: { ...GOOD, at: '2026-12-23T09:00:00.000Z' } }), OK({ intact: true, finding: 'intact', entryCount: 1246 })),
    });
    expect(await screen.findByText('nicht geprüft')).toBeInTheDocument();
    await userEvent.click(await button('Prüfen'));
    expect(await screen.findByText('Unverändert, 1246 Buchungen, Soll und Haben stimmen')).toBeInTheDocument();
    expect(await screen.findByText('geprüft 23.12.2026')).toBeInTheDocument();
    expect(sent('check_backup')[0]).toMatchObject({ backupId: 'new' });
  });

  it('a damaged backup says so, is no way back, and names the nearest one that is', async () => {
    const { sent } = show({});
    await userEvent.click(await button(/^Sicherung 01.12.2026.*Datei verändert/));
    expect((await screen.findAllByText('Datei verändert oder nicht lesbar')).length).toBeGreaterThan(0);
    expect(await button('Zurückspielen')).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(await button('Zurückspielen'));
    expect(sent('verify_backup')).toHaveLength(0);
    await userEvent.click(await button('Nächste geprüfte: 02.12.2026'));
    expect(await screen.findByText('38 Buchungen')).toBeInTheDocument();
  });

  it('an export is no way back and is not compared', async () => {
    const { sent } = show({ list_backups: LIST(EXPORT), check_backup: OK({ intact: true, finding: 'intact', entryCount: 12 }) });
    const back = await button('Zurückspielen');
    expect(back).toHaveAttribute('aria-disabled', 'true');
    await userEvent.hover(back);
    expect(await screen.findByText('Ein Export lässt sich nicht zurückspielen')).toBeInTheDocument();
    expect(sent('backup_changes')).toHaveLength(0);
  });

  it('deletes after asking, never at once', async () => {
    let backups = [NEW, DAMAGED];
    const { sent } = show({ list_backups: () => LIST(...backups), delete_backup: () => ((backups = [DAMAGED]), OK({ deleted: true })) });
    await userEvent.click(await button('Weitere Aktionen'));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Diese Sicherung löschen' }));
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    expect(sent('delete_backup')).toHaveLength(0);
    await userEvent.click(await button('Weitere Aktionen'));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Diese Sicherung löschen' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Löschen' }));
    expect(await screen.findByText('Gelöscht')).toBeInTheDocument();
    expect(sent('delete_backup')).toMatchObject([{ workspaceId: 'ws_1', backupId: 'new' }]);
  });

  /** Opens the question in front of deleting the picked one. */
  const askToDelete = async (name = 'Diese Sicherung löschen') => {
    await userEvent.click(await button('Weitere Aktionen'));
    await userEvent.click(await screen.findByRole('menuitem', { name }));
    return screen.findByRole('alertdialog');
  };
  const LAST = /letzte Sicherung, die sich hier noch zurückspielen lässt/;

  it('O1: the question names the backup by kind, day and time, and says when it is the last way back', async () => {
    show({ list_backups: LIST({ ...NEW, lastWayBack: true }, DAMAGED) });
    const dialog = await askToDelete();
    expect(dialog).toHaveAccessibleName('Sicherung löschen?');
    expect(within(dialog).getByText('Sicherung vom 02.12.2026, 17:40')).toBeInTheDocument();
    expect(within(dialog).getByText(LAST)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    await userEvent.click(await button(/^Sicherung 01.12.2026/));
    expect(within(await askToDelete()).queryByText(/letzte Sicherung/)).toBeNull();
  });

  it('O1: an export is asked about as one, and the last backup of an older TILL is not said to work here', async () => {
    show({ list_backups: LIST(EXPORT, B('old', '2026-10-30T09:00:00.000Z', { restorable: false, tillVersion: '1.0.0', lastWayBack: true })) });
    await userEvent.click(within(await askToDelete()).getByRole('button', { name: 'Abbrechen' }));
    await userEvent.click(await screen.findByRole('combobox', { name: 'Sicherungen und Exporte' }));
    await userEvent.click(await screen.findByRole('option', { name: /Export/ }));
    expect(await askToDelete('Diesen Export löschen')).toHaveAccessibleName('Export löschen?');
    await userEvent.click(await button('Abbrechen'));
    await userEvent.click(await screen.findByRole('combobox', { name: 'Sicherungen und Exporte' }));
    await userEvent.click(await screen.findByRole('option', { name: /30.10.2026/ }));
    expect(within(await askToDelete()).getByText('Es ist die letzte Sicherung, die sich noch zurückspielen lässt.')).toBeInTheDocument();
  });

  it('O1: the list is read again for the question, so one that became the last meanwhile is said to be it', async () => {
    let first = true;
    show({ list_backups: () => (first ? ((first = false), LIST(NEW, B('two', '2026-12-01T09:00:00.000Z'))) : LIST({ ...NEW, lastWayBack: true })) });
    expect(within(await askToDelete()).getByText(LAST)).toBeInTheDocument();
  });

  it('O2: a backup whose file is gone says so, is no way back and no comparison, and can still be taken off the list', async () => {
    let backups = [B('lost', '2026-12-20T09:00:00.000Z', { status: 'missing', restorable: false, lastCheck: GOOD }), NEW];
    const { sent } = show({ list_backups: () => LIST(...backups), delete_backup: () => ((backups = [NEW]), OK({ deleted: true, file: 'not_found' })) });
    expect(await screen.findByText('geprüft 02.12.2026')).toBeInTheDocument();
    await waitFor(() => expect(sent('backup_changes').at(-1)).toMatchObject({ backupId: 'new' }));
    await userEvent.click(await button(/^Sicherung 20.12.2026.*TILL findet die Datei nicht/));
    expect(screen.getAllByText('TILL findet die Datei nicht').length).toBeGreaterThan(0);
    expect(screen.queryByText('geprüft 02.12.2026')).toBeNull();
    expect(await button('Zurückspielen')).toHaveAttribute('aria-disabled', 'true');
    expect(await button('Nächste geprüfte: 02.12.2026')).toBeInTheDocument();
    expect(sent('backup_changes').some((i) => i.backupId === 'lost')).toBe(false);
    await userEvent.click(await button('Angaben zur Sicherung'));
    expect(await screen.findByText('Datei nicht gefunden')).toBeInTheDocument();
    expect(screen.queryByText('Abgeschlossen')).toBeNull();
    const dialog = await askToDelete();
    expect(within(dialog).getByText(/TILL findet die Datei nicht an ihrem Platz. Es verschwindet nur der Eintrag/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Löschen' }));
    expect(await screen.findByText('Gelöscht')).toBeInTheDocument();
  });

  it('O2: a file that vanished since the list was read opens no question, and the page then says so', async () => {
    let there = true;
    const { sent } = show({
      list_backups: () => LIST(there ? NEW : { ...NEW, status: 'missing', restorable: false }),
      verify_backup: () => ((there = false), NO({ error: 'backup_corrupt', reason: 'source_missing' })),
    });
    await userEvent.click(await button('Zurückspielen'));
    expect(await screen.findByText(/TILL findet die Datei nicht an ihrem Platz/)).toBeInTheDocument();
    expect((await screen.findAllByText('TILL findet die Datei nicht')).length).toBeGreaterThan(0);
    expect(await button('Zurückspielen')).toHaveAttribute('aria-disabled', 'true');
    expect(sent('restore_backup')).toHaveLength(0);
  });

  it('O2: one that vanishes while the question stands closes it, with the reason', async () => {
    let there = true;
    show({
      list_backups: () => LIST(there ? NEW : { ...NEW, status: 'missing', restorable: false }),
      create_backup: OK({ backupId: 'b9' }),
      restore_backup: () => ((there = false), NO({ error: 'backup_corrupt', reason: 'source_missing' })),
    });
    await goBack();
    expect(await screen.findByText(/TILL findet die Datei nicht an ihrem Platz/)).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /^Zurück auf den Stand vom/ })).toBeNull();
    expect((await screen.findAllByText('TILL findet die Datei nicht')).length).toBeGreaterThan(0);
  });

  it('O1: the yes says that it is the last one; one that became the last meanwhile is asked about again', async () => {
    let last = false;
    let backups = [NEW, B('two', '2026-12-01T09:00:00.000Z')];
    const { sent } = show({
      list_backups: () => LIST(...backups.map((b) => ({ ...b, lastWayBack: last && b.backupId === 'new' }))),
      delete_backup: (input: Record<string, unknown>) => (input.lastWayBackSeen === true ? ((backups = []), OK({ deleted: true, file: 'removed' })) : ((last = true), NO({ error: 'last_way_back' }))),
    });
    const first = await askToDelete();
    expect(within(first).queryByText(LAST)).toBeNull();
    await userEvent.click(within(first).getByRole('button', { name: 'Löschen' }));
    const again = await screen.findByText(LAST);
    expect(screen.queryByText('Gelöscht')).toBeNull();
    await userEvent.click(within(again.closest('[role=alertdialog]') as HTMLElement).getByRole('button', { name: 'Löschen' }));
    expect(await screen.findByText('Gelöscht')).toBeInTheDocument();
    expect(sent('delete_backup').map((i) => i.lastWayBackSeen)).toEqual([undefined, true]);
  });

  it('O4: a file that is not found is never called gone, and only the entry leaves the list', async () => {
    let backups = [B('off', '2026-12-20T09:00:00.000Z', { status: 'missing', restorable: false }), NEW];
    const { sent } = show({ list_backups: () => LIST(...backups), delete_backup: () => ((backups = [NEW]), OK({ deleted: true, file: 'not_found' })) });
    await userEvent.click(await button(/^Sicherung 20.12.2026.*TILL findet die Datei nicht/));
    const dialog = await askToDelete();
    expect(within(dialog).getByText(/auf einem Laufwerk, das nicht angeschlossen ist, bleibt sie dort/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Löschen' }));
    expect(await screen.findByText('Gelöscht')).toBeInTheDocument();
    expect(sent('delete_backup')).toMatchObject([{ backupId: 'off', fileStays: true }]);
  });

  it('O1: the engine knows better than the list which one is the last: the question comes back once, says so, and the yes counts', async () => {
    let backups = [NEW, B('two', '2026-12-01T09:00:00.000Z')];
    const { sent } = show({
      list_backups: () => LIST(...backups),
      delete_backup: (input: Record<string, unknown>) => (input.lastWayBackSeen === true ? ((backups = []), OK({ deleted: true, file: 'removed' })) : NO({ error: 'last_way_back' })),
    });
    await userEvent.click(within(await askToDelete()).getByRole('button', { name: 'Löschen' }));
    const again = await screen.findByText(LAST);
    await userEvent.click(within(again.closest('[role=alertdialog]') as HTMLElement).getByRole('button', { name: 'Löschen' }));
    expect(await screen.findByText('Gelöscht')).toBeInTheDocument();
    expect(sent('delete_backup').map((i) => i.lastWayBackSeen)).toEqual([undefined, true]);
  });

  it('O2: half a backup says that the rest goes too', async () => {
    show({ list_backups: LIST(B('half', '2026-12-20T09:00:00.000Z', { status: 'incomplete', restorable: false }), NEW) });
    await userEvent.click(await button(/^Sicherung 20.12.2026.*Ein Teil der Datei fehlt/));
    expect(within(await askToDelete()).getByText(/Was davon noch da ist, wird von diesem Computer gelöscht/)).toBeInTheDocument();
  });

  it('O4: a removal that did not work never reads as deleted; the backup stays and the second try works', async () => {
    let tries = 0;
    let backups = [NEW, DAMAGED];
    show({ list_backups: () => LIST(...backups), delete_backup: () => ((tries += 1) === 1 ? NO({ error: 'backup_file_not_removed', reason: 'in_use' }) : ((backups = [DAMAGED]), OK({ deleted: true, file: 'removed' }))) });
    await userEvent.click(within(await askToDelete()).getByRole('button', { name: 'Löschen' }));
    expect(await screen.findByText(/liess sich nicht löschen/)).toBeInTheDocument();
    expect(screen.queryByText('Gelöscht')).toBeNull();
    expect(screen.getByText('geprüft 02.12.2026')).toBeInTheDocument();
    await userEvent.click(within(await askToDelete()).getByRole('button', { name: 'Löschen' }));
    expect(await screen.findByText('Gelöscht')).toBeInTheDocument();
    expect(screen.queryByText(/liess sich nicht löschen/)).toBeNull();
  });

  it('the padlock names the right in words, never its id', async () => {
    show({ list_backups: NO({ error: 'permission_denied' }) });
    expect(await screen.findByText(/Den ganzen Arbeitsbereich exportieren und sichern/)).toBeInTheDocument();
    expect(screen.queryByText(/manage_data_export/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Jetzt sichern' })).toBeNull();
  });
});

describe('a posted entry that differs from the backup', () => {
  const DIFFER = {
    total: 3,
    entries: [
      {
        entryId: 'e9', number: '1201', date: '2026-11-30', text: 'Miete', currency: 'CHF', more: 2,
        differences: [
          { part: 'line', id: 'l1', what: 'changed', column: 'debit_minor', backup: 4590, now: 5490, account: '6000' },
          { part: 'line', id: 'l1', what: 'changed', column: 'base_debit_minor', backup: 4590, now: 5490, account: '6000' },
          { part: 'line', id: 'l2', what: 'missing', account: '1020', debitMinor: 0, creditMinor: 4590, currency: 'CHF' },
          { part: 'entry', id: 'e9', what: 'changed', column: 'date', backup: '2026-11-30', now: '2026-12-01' },
          { part: 'entry', id: 'e9', what: 'changed', column: 'description', backup: null, now: null, textHidden: true },
          { part: 'entry', id: 'e9', what: 'changed', column: 'something_new', backup: 'x', now: 'y' },
          { part: 'number', id: 'e9', what: 'missing', backup: '1201' },
        ],
      },
      { entryId: 'e8', number: null, date: '2026-10-31', text: null, currency: 'CHF', more: 0, differences: [{ part: 'entry', id: 'e8', what: 'missing' }] },
    ],
  };
  const texts = (el: HTMLElement) => within(el).getAllByRole('listitem').filter((li) => within(li).queryAllByRole('listitem').length === 0).map((li) => li.textContent);

  it('is said first and by name, above everything that changed, and in the question too', async () => {
    show({ backup_changes: OK({ ...SINCE, postedDiffer: DIFFER }) });
    const said = await screen.findByRole('alert');
    expect(said).toHaveTextContent('3 gebuchte Einträge unterscheiden sich von der Sicherung. Das dürfte nicht sein.');
    expect(said).toHaveTextContent('1201, 30.11.2026, Miete');
    expect(texts(said).map((x) => x?.replace(/\s/g, ' '))).toEqual([
      'Soll 6000: CHF 45.90 in der Sicherung, CHF 54.90 heute',
      'Haben 1020 CHF 45.90: fehlt heute',
      'Datum: 30.11.2026 in der Sicherung, 01.12.2026 heute',
      'Text: anders als in der Sicherung',
      'Weitere Angabe (something_new): anders als in der Sicherung',
      'Nummer: 1201 in der Sicherung, leer heute',
      'und 2 weitere Unterschiede',
      'fehlt in den heutigen Büchern',
      'und 1 weiterer Eintrag',
    ]);
    expect(said.compareDocumentPosition(screen.getByText('38 Buchungen')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // It opens in the Journal, unless it is not there any more.
    expect(within(said).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual([expect.stringMatching(/\/journal\?entry=e9$/)]);
    await userEvent.click(await button('Zurückspielen'));
    const ask = await screen.findByRole('region', { name: /^Zurück auf/ });
    const again = await screen.findByRole('alert');
    expect(again).toHaveTextContent('3 gebuchte Einträge');
    expect(again.compareDocumentPosition(ask) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await waitFor(() => expect(within(ask).getByRole('button', { name: 'Zurückspielen' })).toBeEnabled());
  });

  it('nothing changed besides: the page does not say that nothing happened', async () => {
    show({ backup_changes: OK({ ...SINCE, counts: {}, total: 0, matching: 0, changes: [], postedDiffer: { ...DIFFER, total: 1, entries: DIFFER.entries.slice(1) } }) });
    expect(await screen.findByRole('alert')).toHaveTextContent('1 gebuchter Eintrag unterscheidet sich');
    expect(screen.queryByText('Seither ist nichts dazugekommen.')).toBeNull();
  });

  it('without the right to read the books it says how many and which right is missing', async () => {
    show({ backup_changes: OK({ ...SINCE, postedDiffer: { total: 2, entries: [], withheld: 'read_books' } }) });
    const said = await screen.findByRole('alert');
    expect(said).toHaveTextContent('2 gebuchte Einträge');
    await userEvent.hover(said.querySelector('[tabindex]') as HTMLElement);
    expect((await screen.findAllByText(/^Dafür brauchst du das Recht/)).length).toBeGreaterThan(0);
  });
});

describe('one reading at a time', () => {
  /** Every call waits until the test answers it. */
  function slow() {
    const waiting: { backupId: string; done: (r: RestResponse) => void }[] = [];
    const older = B('older', '2026-11-18T10:00:00.000Z', { lastCheck: GOOD });
    const of = (n: number) => OK({ ...SINCE, counts: { entry: n }, total: n, matching: 0, changes: [] });
    const out = show({
      list_backups: LIST(NEW, older),
      backup_changes: ((i: Input) => new Promise<RestResponse>((done) => waiting.push({ backupId: String(i.backupId), done }))) as unknown as Route,
    });
    return { ...out, waiting, of };
  }
  const pickOlder = () => userEvent.click(screen.getByRole('button', { name: /18\.11\.2026/ }));

  for (const late of ['answers', 'fails'] as const)
    it(`a reading that ${late} late never speaks for the backup picked meanwhile`, async () => {
      const { waiting, of } = slow();
      await waitFor(() => expect(waiting.map((w) => w.backupId)).toEqual(['new']));
      await pickOlder();
      await waitFor(() => expect(waiting.map((w) => w.backupId)).toEqual(['new', 'older']));
      await act(async () => waiting[0]!.done(late === 'answers' ? of(11) : NO({ error: 'backup_corrupt' })));
      expect(screen.queryByText('11 Buchungen')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      await act(async () => waiting[1]!.done(of(22)));
      expect(await screen.findByText('22 Buchungen')).toBeInTheDocument();
      cleanupLate(waiting);
    });
  const cleanupLate = (waiting: { done: (r: RestResponse) => void }[]) => waiting.forEach((w) => w.done(NO({ error: 'x' })));

  it('back on the first backup the late answer of the first look is not taken for the new one', async () => {
    const { waiting, of } = slow();
    await waitFor(() => expect(waiting).toHaveLength(1));
    await pickOlder();
    await userEvent.click(screen.getByRole('button', { name: /^Sicherung 02\.12\.2026/ }));
    await waitFor(() => expect(waiting).toHaveLength(3));
    await act(async () => waiting[0]!.done(of(11)));
    expect(screen.queryByText('11 Buchungen')).toBeNull();
    await act(async () => waiting[2]!.done(of(33)));
    expect(await screen.findByText('33 Buchungen')).toBeInTheDocument();
    await act(async () => waiting[1]!.done(of(22)));
    expect(screen.getByText('33 Buchungen')).toBeInTheDocument();
  });

  it('a failed reading is asked for again, and one that throws reads as failed', async () => {
    let n = 0;
    show({
      backup_changes: (() => {
        n += 1;
        if (n === 1) throw new Error('the file is gone');
        return OK(SINCE);
      }) as Route,
    });
    await userEvent.click(await button(/^Nochmals|^Erneut/));
    expect(await screen.findByText('38 Buchungen')).toBeInTheDocument();
  });

  it('is one call that names the newest 2000, and says when there are more', async () => {
    const { sent } = show({ backup_changes: OK({ ...SINCE, matching: 5000 }) });
    expect(await screen.findByText(/von 5.000/)).toBeInTheDocument();
    expect(sent('backup_changes')).toEqual([{ workspaceId: 'ws_1', backupId: 'new', limit: 2000 }]);
  });
});

describe('a backup of an older TILL', () => {
  const OLDER = B('old', '2026-12-02T16:40:00.000Z', { restorable: false, tillVersion: '1.0.0-beta.9' });
  for (const lastCheck of [null, { ...GOOD, result: 'incompatible_schema_version' }])
    it(`is compared, called neither damaged nor a way back, and names the release that takes it (${lastCheck === null ? 'not checked' : 'checked'})`, async () => {
      const { sent } = show({ list_backups: LIST({ ...OLDER, lastCheck }) });
      expect(await screen.findByText('38 Buchungen')).toBeInTheDocument();
      expect(screen.getByText('Aus TILL 1.0.0-beta.9, hier nicht zurückspielbar')).toBeInTheDocument();
      const back = await button('Zurückspielen');
      expect(back).toHaveAttribute('aria-disabled', 'true');
      await userEvent.click(back);
      expect(sent('verify_backup')).toHaveLength(0);
      await userEvent.hover(back);
      expect(await screen.findByText('Aus TILL 1.0.0-beta.9: spiele sie mit dieser Version zurück und aktualisiere danach')).toBeInTheDocument();
    });
});

describe('the way back', () => {
  const questions = async () => {
    await userEvent.click(await button('Zurückspielen'));
    return screen.findByRole('region', { name: /^Zurück auf/ });
  };
  const go = (ask: HTMLElement) => within(ask).getByRole('button', { name: 'Zurückspielen' });

  /** What the older state lacks, as the page says it: the counts over the list. */
  const lacks = () => within(document.querySelector('.bkp-lacks') as HTMLElement);
  const EMPTY = { counts: {}, total: 0, matching: 0, notCompared: [], postedDiffer: { total: 0, entries: [] }, changes: [] };

  it('the books are read again for the question, and it waits for them; nothing reads as «nothing»', async () => {
    let answer: (r: RestResponse) => void = () => undefined;
    let reads = 0;
    show({ backup_changes: (() => ((reads += 1) === 1 ? OK(EMPTY) : new Promise<RestResponse>((done) => (answer = done)))) as unknown as Route });
    expect(await screen.findByText('Seither ist nichts dazugekommen.')).toBeInTheDocument();
    const ask = await questions();
    expect(await lacks().findByText('wird verglichen …')).toBeInTheDocument();
    expect(screen.queryByText('Seither ist nichts dazugekommen.')).toBeNull();
    expect(go(ask)).toBeDisabled();
    answer(OK(SINCE));
    expect(await screen.findByText('38')).toBeInTheDocument();
    expect(lacks().queryByText('wird verglichen …')).toBeNull();
    expect(go(ask)).toBeEnabled();
  });

  it('when the comparison did not work it says it is not known', async () => {
    show({ backup_changes: NO({ error: 'transport_error' }) });
    const ask = await questions();
    expect(await lacks().findByText('nicht bekannt: der Vergleich ist nicht gelungen')).toBeInTheDocument();
    expect(go(ask)).toBeEnabled();
  });

  it('the question closes once the state is back', async () => {
    show({ create_backup: OK({ backupId: 'x' }), restore_backup: OK({ workspaceId: 'ws_new' }) });
    await goBack();
    expect(await screen.findByText(/ist bereit$/)).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /^Zurück auf/ })).toBeNull();
  });

  it('an unbalanced file opens no question and says why', async () => {
    const { sent } = show({ verify_backup: OK({ schemaVersion: 6, entryCount: 1246, balanceOk: false, format: 'sqlite_snapshot' }) });
    await userEvent.click(await button('Zurückspielen'));
    expect(await screen.findByText('Soll und Haben stimmen nicht überein')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /^Zurück auf/ })).toBeNull();
    expect(sent('restore_backup')).toHaveLength(0);
  });

  it('a file with an entry that points outside it opens no question and says why', async () => {
    const { sent } = show({ verify_backup: OK({ schemaVersion: 6, entryCount: 1246, balanceOk: true, danglingReferences: { count: 1, columns: [] }, format: 'sqlite_snapshot' }) });
    await userEvent.click(await button('Zurückspielen'));
    expect(await screen.findByText('Ein Eintrag verweist auf etwas, das in der Datei fehlt')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /^Zurück auf/ })).toBeNull();
    expect(sent('restore_backup')).toHaveLength(0);
  });

  it('after a refused restore the books are compared once more', async () => {
    const { sent } = show({ create_backup: OK({ backupId: 'x' }), restore_backup: NO({ error: 'export_destination_unwritable' }) });
    const ask = await questions();
    await waitFor(() => expect(go(ask)).toBeEnabled());
    const before = sent('backup_changes').length;
    await userEvent.click(go(ask));
    await waitFor(() => expect(sent('backup_changes').length).toBe(before + 1));
  });

  it('says what the comparison cannot see', async () => {
    show({ backup_changes: OK({ ...SINCE, notCompared: ['inhouse_payroll'] }) });
    await questions();
    expect(await screen.findByText('Eigene Lohndatei: nicht verglichen')).toBeInTheDocument();
  });

  it('after a refused restore the question still speaks of its own backup, also when a newer one was just made', async () => {
    let list = LIST(NEW, DAMAGED, EXPORT);
    const { sent } = show({
      list_backups: () => list,
      backup_changes: (i) => (i.backupId === 'new' ? OK(SINCE) : OK(EMPTY)),
      create_backup: () => ((list = LIST(B('newest', '2026-12-23T10:00:00.000Z'), NEW, DAMAGED, EXPORT)), OK({ backupId: 'newest' })),
      restore_backup: NO({ error: 'export_destination_unwritable' }),
    });
    const ask = await questions();
    await screen.findByText('38');
    await userEvent.click(go(ask));
    await screen.findByRole('alert');
    await waitFor(() => expect(sent('list_backups').length).toBeGreaterThan(1));
    expect(await screen.findByText('38')).toBeInTheDocument();
    expect(screen.queryByText('Seither ist nichts dazugekommen.')).toBeNull();
    expect(new Set(sent('backup_changes').map((i) => i.backupId))).toEqual(new Set(['new']));
    expect(screen.getByRole('region', { name: 'Zurück auf den Stand vom 02.12.2026, 17:40?' })).toBeInTheDocument();
  });

  it('another backup picked while the first is read takes the question back', async () => {
    let answer: (r: RestResponse) => void = () => undefined;
    const older = B('older', '2026-11-18T10:00:00.000Z', { lastCheck: GOOD });
    show({ list_backups: LIST(NEW, older), verify_backup: (() => new Promise<RestResponse>((done) => (answer = done))) as unknown as Route });
    await userEvent.click(await button('Zurückspielen'));
    await userEvent.click(screen.getByRole('button', { name: /18\.11\.2026/ }));
    await act(async () => answer(READ));
    expect(screen.queryByRole('region', { name: /^Zurück auf/ })).toBeNull();
  });

  it('another name after a refusal is another restore, the same answer again is the same one', async () => {
    const { sent } = show({ create_backup: OK(), restore_backup: NO({ error: 'export_destination_unwritable' }) });
    const ask = await questions();
    await waitFor(() => expect(go(ask)).toBeEnabled());
    await userEvent.click(go(ask));
    await waitFor(() => expect(go(ask)).toBeEnabled());
    await userEvent.click(go(ask));
    await userEvent.type(within(ask).getByLabelText('Öffnet als eigene Firma'), ' neu');
    await userEvent.click(go(ask));
    await waitFor(() => expect(sent('restore_backup')).toHaveLength(3));
    const [a, b, c] = sent('restore_backup').map((i) => i.idempotencyKey);
    expect(a).toBe(b);
    expect(c).not.toBe(a);
    // The books may have moved between two tries, so each saves them as they are.
    expect(new Set(sent('create_backup').map((i) => i.idempotencyKey)).size).toBe(3);
  });

  it('a company in the archive is checked by reading and brought back without writing into it', async () => {
    const { calls } = show({ list_workspaces: OK({ workspaces: [{ workspaceId: 'ws_1', name: 'Muster Handel AG', archived: true }] }), restore_backup: OK({ workspaceId: 'ws_new' }) });
    await screen.findByText('38 Buchungen');
    await userEvent.click(await button('Prüfen'));
    expect(await screen.findByText('Unverändert, 1246 Buchungen, Soll und Haben stimmen')).toBeInTheDocument();
    const ask = await questions();
    expect(within(ask).queryByRole('switch', { name: 'Vorher sichern' })).toBeNull();
    expect(within(ask).queryByRole('radio', { name: 'ins Archiv, nur lesen' })).toBeNull();
    await userEvent.click(go(ask));
    expect(await screen.findByText(/ist bereit$/)).toBeInTheDocument();
    expect(calls.map(([v]) => v).filter((v) => ['create_backup', 'check_backup', 'archive_workspace'].includes(v))).toEqual([]);
  });

  it('says what returns, what stays out and what it lacks, and sends nothing before the answer', async () => {
    const { sent } = show({ restore_backup: OK({ workspaceId: 'ws_new' }) });
    await screen.findByText('38 Buchungen');
    await userEvent.click(await button('Zurückspielen'));
    const ask = await screen.findByRole('region', { name: 'Zurück auf den Stand vom 02.12.2026, 17:40?' });
    const facts = within(ask).getAllByRole('term').map((dt) => `${dt.textContent}: ${dt.nextElementSibling?.textContent}`);
    expect(facts).toEqual(expect.arrayContaining(['Buchungen: 1246', 'Bankzugang: neu einrichten', 'Portal-Links: geschlossen', 'Mitglieder: neu einladen', 'Buchungen: 38', 'Kontakte: 1', 'Lager: 3']));
    expect(within(ask).getByRole('heading', { name: 'Fehlt im alten Stand' })).toBeInTheDocument();
    expect(lacks().getByRole('heading', { name: 'Was fehlt, einzeln' })).toBeInTheDocument();
    expect(screen.getByText('1284, Fracht')).toBeInTheDocument();
    expect(within(ask).getByLabelText('Öffnet als eigene Firma')).toHaveValue('Muster Handel AG, Stand 02.12.2026');
    await userEvent.click(within(ask).getByRole('button', { name: 'Abbrechen' }));
    expect(screen.queryByRole('region', { name: /^Zurück/ })).toBeNull();
    expect(sent('restore_backup')).toHaveLength(0);
  });

  it('a second restore of the same backup gets a name of its own', async () => {
    show({ list_workspaces: OK({ workspaces: [{ workspaceId: 'ws_1', name: 'Muster Handel AG' }, { workspaceId: 'ws_2', name: 'Muster Handel AG, Stand 02.12.2026' }, { workspaceId: 'ws_3', name: 'Muster Handel AG, Stand 02.12.2026 (2)' }] }) });
    await screen.findByText('38 Buchungen');
    await userEvent.click(await button('Zurückspielen'));
    expect(await screen.findByLabelText('Öffnet als eigene Firma')).toHaveValue('Muster Handel AG, Stand 02.12.2026 (3)');
  });

  it('backs up first, restores under the name, and opens it only when asked', async () => {
    const { calls, sent } = show({ create_backup: OK({ backupId: 'x' }), restore_backup: OK({ workspaceId: 'ws_new' }) });
    await goBack();
    expect(await screen.findByText('«Muster Handel AG, Stand 02.12.2026» ist bereit')).toBeInTheDocument();
    expect(calls.map(([v]) => v).filter((v) => ['create_backup', 'restore_backup', 'archive_workspace'].includes(v))).toEqual(['create_backup', 'restore_backup']);
    expect(sent('restore_backup')[0]).toMatchObject({ source: '/support/backups/new.tillbackup', newWorkspaceName: 'Muster Handel AG, Stand 02.12.2026', confirmed: true });
    expect(sent('restore_backup')[0]).not.toHaveProperty('documentNumbers');
    expect(screen.getByText('Offen: ws_1')).toBeInTheDocument();
    await userEvent.click(await button('Öffnen'));
    expect(await screen.findByText('Offen: ws_new')).toBeInTheDocument();
  });

  it('nothing is restored when the backup before it fails', async () => {
    const { sent } = show({ create_backup: NO({ error: 'export_destination_unwritable' }), restore_backup: OK({ workspaceId: 'ws_new' }) });
    await goBack();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(sent('restore_backup')).toHaveLength(0);
    expect(screen.getByRole('region', { name: /^Zurück auf/ })).toBeInTheDocument();
  });

  it("puts today's books into the archive when asked, and takes them out again", async () => {
    const { sent } = show({ restore_backup: OK({ workspaceId: 'ws_new' }), archive_workspace: OK() });
    await userEvent.click(await button('Zurückspielen'));
    const ask = await screen.findByRole('region', { name: /^Zurück auf/ });
    await userEvent.click(within(ask).getByRole('radio', { name: 'ins Archiv, nur lesen' }));
    await userEvent.click(within(ask).getByRole('switch', { name: 'Vorher sichern' }));
    await userEvent.click(within(ask).getByRole('button', { name: 'Zurückspielen' }));
    await userEvent.click(await button('Heutige Bücher aus dem Archiv holen'));
    await waitFor(() => expect(sent('archive_workspace')).toMatchObject([{ workspaceId: 'ws_1', archived: true }, { workspaceId: 'ws_1', archived: false }]));
    expect(sent('create_backup')).toHaveLength(0);
  });

  it('lets a person say where the numbers go on, starting from the setting of the company', async () => {
    const { sent } = show({ create_backup: OK(), restore_backup: OK({ workspaceId: 'ws_new' }), settings_get: OK({ setting: { key: 'documents.restore_numbers', value: 'say' } }) });
    await screen.findByText('38 Buchungen');
    await userEvent.click(await button('Zurückspielen'));
    const ask = await screen.findByRole('region', { name: /^Zurück auf/ });
    expect(await within(ask).findByRole('radio', { name: 'weiter wie damals' })).toBeChecked();
    await userEvent.click(within(ask).getByRole('radio', { name: 'weiter nach den heutigen' }));
    await userEvent.click(within(ask).getByRole('button', { name: 'Zurückspielen' }));
    await waitFor(() => expect(sent('restore_backup')[0]).toMatchObject({ documentNumbers: 'after_source' }));
  });

  it('names every thing to do afterwards: portal links, left out settings, people, numbers', async () => {
    const twice = (series: string, place: string | null, next: string, to: string, from = next) => ({ series, place, next, sourceKnown: true, sourceNumbers: [{ from, to }], sourceLast: to });
    show({
      create_backup: OK(),
      restore_backup: OK({
        workspaceId: 'ws_new',
        portalLinksAwaitingHandover: 1,
        closingPeopleLeftOut: 2,
        settingsLeftOut: [
          { key: 'files.belegeingang_folder', label: { en: 'Belegeingang folder', 'de-CH': 'Ordner Belegeingang' } },
          { key: 'secrets.allow_env', label: { en: 'Environment', 'de-CH': 'Umgebungsvariablen' } },
        ],
        documentNumbers: {
          backupTakenAt: '2026-07-16T09:00:00.000Z',
          source: 'read',
          rule: 'say',
          series: [
            twice('invoice', '2026', 'R-2026-0002', 'R-2026-0004'),
            { series: 'credit_note', place: '2026', next: 'G-2026-0009', sourceKnown: true, sourceNumbers: [{ from: 'G-2026-0007', to: 'G-2026-0008' }], sourceLast: 'G-2026-0008', movedFrom: 'G-2026-0007' },
            { series: 'quote', place: '2026', next: 'O-2026-0005', sourceKnown: true },
            twice('order', '2026', 'A-2026-0007', 'A-2026-0007'),
            twice('cash_receipt', 'Hauptkasse', '0012', '0019'),
            twice('delivery_note', '2026', 'LS-2026-0003', 'LS-2026-0003'),
          ],
        },
      }),
    });
    await goBack();
    expect(await screen.findByText('Nicht übernommen, weil für einen anderen Computer eingestellt: Ordner Belegeingang, Umgebungsvariablen.')).toBeInTheDocument();
    expect(screen.getByText(/1 Portal-Link bleibt zu, bis du ihn wieder freigibst/)).toBeInTheDocument();
    expect(screen.getByText(/Bei 2 Schritten in den Checklisten fehlt die Person/)).toBeInTheDocument();
    expect(
      screen.getByText((_, el) => el?.tagName === 'P' && el.textContent === 'Diese Nummern sind im Original schon vergeben und kommen im neuen Arbeitsbereich nochmals: R-2026-0002 bis R-2026-0004, A-2026-0007, Kassenbon 0012 bis 0019 (Hauptkasse) und weitere.'),
    ).toBeInTheDocument();
    // No number breaks at its hyphens, and no range between its numbers.
    expect(['R-2026-0002 bis R-2026-0004', 'A-2026-0007'].map((n) => screen.getByText(n).className)).toEqual(Array(2).fill('whole-number'));
  });

  it.each([[3, /3 Portal-Links bleiben zu, bis du sie wieder freigibst/], [0, null]])('D161.2: %s waiting portal links', async (count, sentence) => {
    show({ create_backup: OK(), restore_backup: OK({ workspaceId: 'ws_new', portalLinksAwaitingHandover: count }) });
    await goBack();
    await screen.findByText(/ist bereit$/);
    if (sentence === null) expect(screen.queryByText(/Portal-Link.* zu/)).toBeNull();
    else expect(screen.getByText(sentence)).toBeInTheDocument();
  });

  it.each([[1, '1 Recht des Agenten ist aus'], [2, '2 Rechte des Agenten sind aus']])('G04 item 18: %s rights of the agent are off after it', async (count, sentence) => {
    show({ create_backup: OK(), restore_backup: OK({ workspaceId: 'ws_new', agentPowersOff: count }) });
    await goBack();
    expect(await screen.findByText(sentence)).toBeInTheDocument();
  });

  it('G04 item 18: a company that asks about the rights restores nothing, and it is said in words', async () => {
    show({ create_backup: OK(), restore_backup: NO({ error: 'agent_powers_to_decide', count: 2, powers: [] }) });
    await goBack();
    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent(/Es wurde nichts wiederhergestellt: Die Firma der Sicherung fragt/);
    expect(banner).not.toHaveTextContent(/agent_powers_to_decide/);
  });

  it('a file from elsewhere: checked by its path, asked about, and named as what it is', async () => {
    const { sent } = show({ list_backups: LIST(), create_backup: OK(), restore_backup: OK({ workspaceId: 'ws_new' }) });
    await goBackToFile();
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Prüfen' }));
    expect(await screen.findByText('Unverändert, 1246 Buchungen, Soll und Haben stimmen')).toBeInTheDocument();
    await userEvent.click(await button('Zurückspielen …'));
    const ask = await screen.findByRole('region', { name: 'Diese Datei zurückspielen?' });
    expect(screen.getByText('nicht bekannt: die Datei steht nicht in dieser Liste')).toBeInTheDocument();
    expect(sent('restore_backup')).toHaveLength(0);
    await userEvent.click(within(ask).getByRole('button', { name: 'Zurückspielen' }));
    await waitFor(() => expect(sent('restore_backup')[0]).toMatchObject({ source: '/some/backup.tillbackup', confirmed: true, newWorkspaceName: 'Wiederhergestellter Arbeitsbereich' }));
  });

  it('a path that stands in the list is that backup, compared like it, however it was written', async () => {
    show({ verify_backup: OK({ schemaVersion: 6, entryCount: 1246, balanceOk: true, format: 'sqlite_snapshot', source: NEW.artifactRef }) });
    await goBackToFile('/support/./backups/new.tillbackup/');
    await userEvent.click(await button('Zurückspielen …'));
    expect(await screen.findByRole('region', { name: 'Zurück auf den Stand vom 02.12.2026, 17:40?' })).toBeInTheDocument();
    expect(await screen.findByText('38')).toBeInTheDocument();
  });

  it('J7.5: an export is refused as one, by its check and by the way back', async () => {
    const { sent } = show({ list_backups: LIST(), verify_backup: OK({ schemaVersion: 6, entryCount: 193, balanceOk: true, format: 'jsonl_bundle' }) });
    await goBackToFile('/some/export.tillexport');
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Prüfen' }));
    expect(await screen.findByText('Ein Export lässt sich nicht zurückspielen')).toBeInTheDocument();
    await userEvent.click(await button('Zurückspielen …'));
    expect((await screen.findAllByText(/keine Wiederherstellungsquelle/)).length).toBeGreaterThan(0);
    expect(sent('restore_backup')).toHaveLength(0);
  });

  it('M3: a file a newer TILL wrote reads the update sentence, never the raw code', async () => {
    show({ list_backups: LIST(), verify_backup: NO({ error: 'schema_newer_than_runtime', bookGeneration: 8, buildGeneration: 7 }) });
    await goBackToFile();
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Prüfen' }));
    expect(await screen.findByText('Aus einem neueren TILL: Aktualisiere zuerst TILL')).toBeInTheDocument();
    expect(screen.queryByText(/schema_newer_than_runtime/)).toBeNull();
  });

  it('M3: a restore refused as newer than this TILL says the file was not changed', async () => {
    show({ create_backup: OK(), restore_backup: NO({ error: 'schema_newer_than_runtime', bookGeneration: 8, buildGeneration: 7 }) });
    await goBack();
    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent('Diese Datenbank wurde von einem neueren TILL geschrieben. Aktualisiere TILL und versuche es erneut. Die Datei wurde nicht verändert.');
    expect(banner).not.toHaveTextContent(/schema_newer_than_runtime/);
  });

  // G04 critic R1-M3: the engine names WHICH check refused the restore; a reason without words reads the neutral sentence.
  const NEUTRAL = 'Die Sicherung hat eine Konsistenzprüfung nicht bestanden und wurde nicht wiederhergestellt. Es wurde nichts verändert.';
  it.each([
    ['unbalanced_entry', 'Die Sicherung enthält eine Buchung, bei der Soll und Haben nicht übereinstimmen. Sie wurde nicht wiederhergestellt, es wurde nichts verändert.'],
    ['foreign_reference', 'Die Sicherung verweist auf Daten eines anderen Arbeitsbereichs in diesem Buch. Sie wurde nicht wiederhergestellt, es wurde nichts verändert. Prüfe, woher die Datei stammt.'],
    ['constraint_violation', 'Die Sicherung verletzt eine Regel dieses Buchs, zum Beispiel einen eindeutigen Schlüssel, der hier schon vergeben ist. Sie wurde nicht wiederhergestellt, es wurde nichts verändert.'],
    ['ambiguous_reference', 'Ein Wert in der Sicherung passt auf mehrere Einträge, darum kann TILL ihn nicht eindeutig zuordnen. Sie wurde nicht wiederhergestellt, es wurde nichts verändert.'],
    ['referential_integrity', 'Die Sicherung verweist auf Einträge, die sie selbst nicht enthält. Sie wurde nicht wiederhergestellt, es wurde nichts verändert.'],
    ['audit_row_unmapped', NEUTRAL],
    [undefined, NEUTRAL],
  ])('R1-M3: a restore refused with reason %s reads its own sentence', async (reason, sentence) => {
    show({ create_backup: OK(), restore_backup: NO({ error: 'restore_invariant_failed', ...(reason === undefined ? {} : { reason }) }) });
    await goBack();
    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent(sentence as string);
    expect(banner).not.toHaveTextContent(/restore_invariant|Bilanzprüfung/);
  });

  it.each([
    [true, ['Diese Aktion ist gespeichert.', 'Wiederhole die Aktion nicht, sonst entsteht sie doppelt.']],
    [false, ['Bis dahin hatte dieses TILL einen Teil der Aktion gespeichert, den Rest nicht.']],
  ])('R4-1: a restore saved (whole: %s) before the book moved on says so and never invites a second try', async (completed, sentences) => {
    const { sent } = show({ create_backup: OK(), restore_backup: NO({ error: 'schema_newer_than_runtime', action: 'restore_backup', bookGeneration: 8, buildGeneration: 7, partial: true, completed }) });
    await goBack();
    const banner = await screen.findByRole('alert');
    for (const sentence of sentences) expect(banner).toHaveTextContent(sentence);
    expect(banner).not.toHaveTextContent(/nicht verändert|versuche es erneut/);
    expect(within(banner).queryByRole('button')).toBeNull();
    expect(screen.queryByRole('region', { name: /^Zurück auf/ })).toBeNull();
    expect(sent('restore_backup')).toHaveLength(1);
  });

  it('a second try after a refusal carries the same key, so it never makes a second company', async () => {
    let first = true;
    const { sent } = show({ create_backup: OK(), restore_backup: () => (first ? ((first = false), NO({ error: 'backup_corrupt' })) : OK({ workspaceId: 'ws_new' })) });
    await goBack();
    await screen.findByRole('alert');
    await userEvent.click(within(screen.getByRole('region', { name: /^Zurück auf/ })).getByRole('button', { name: 'Zurückspielen' }));
    await screen.findByText(/ist bereit$/);
    const [a, b] = sent('restore_backup');
    expect(a!.idempotencyKey).toBe(b!.idempotencyKey);
  });
});

describe('after the critic of 24.12.2026', () => {
  const question = () => screen.findByRole('region', { name: /^Zurück auf den Stand vom/ });

  it('an amount whose currency the books do not say is left out, never called francs; a time they do not know stays empty', async () => {
    show({ backup_changes: OK({ ...SINCE, matching: 1, changes: [{ ...SINCE.changes[0], amountMinor: 50000, currency: null, at: null, actor: null }] }) });
    const row = (await screen.findByText(/Fracht/)).closest('tr')!;
    expect(row.textContent).not.toMatch(/500|CHF|1970|Invalid/);
  });

  it('a person who is no member reads why, and no second try saves one more backup', async () => {
    const { sent } = show({ create_backup: OK({ backupId: 'b9' }), restore_backup: NO({ error: 'not_a_member', workspaceId: 'ws_1' }) });
    await goBack();
    expect(await screen.findByText(/findet dich in diesem Unternehmen nicht als Mitglied/)).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /^Zurück auf den Stand vom/ })).toBeNull();
    expect([sent('create_backup').length, sent('restore_backup').length]).toEqual([1, 1]);
  });

  it('the keyboard goes on from the title of the question, Escape takes it back, and the focus returns to its button', async () => {
    const { sent } = show({});
    const ask = await button('Zurückspielen');
    ask.focus();
    await userEvent.keyboard('{Enter}');
    expect(within(await question()).getByRole('heading', { level: 2 })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('region', { name: /^Zurück auf den Stand vom/ })).toBeNull();
    expect(await button('Zurückspielen')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await userEvent.click(within(await question()).getByRole('button', { name: 'Abbrechen' }));
    expect(await button('Zurückspielen')).toHaveFocus();
    expect(sent('restore_backup')).toEqual([]);
  });

  it('Escape closes the open hint first, and only the next one the question', async () => {
    show({ settings_get: OK({ setting: { key: 'documents.restore_numbers', value: 'after_source' } }) });
    await userEvent.click(await button('Zurückspielen'));
    await userEvent.click(await within(await question()).findByRole('button', { name: 'Was mit den Nummern geschieht' }));
    expect(screen.getByRole('dialog', { name: 'Belegnummern' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Belegnummern' })).toBeNull();
    expect(await question()).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('region', { name: /^Zurück auf den Stand vom/ })).toBeNull();
  });

  it('the rule for the numbers is sent only when a person chose it here', async () => {
    const { sent } = show({ create_backup: OK({ backupId: 'b9' }), restore_backup: OK({ workspaceId: 'ws_new' }), settings_get: OK({ setting: { key: 'documents.restore_numbers', value: 'after_source' } }) });
    await userEvent.click(await button('Zurückspielen'));
    const ask = await question();
    expect(await within(ask).findByRole('radio', { name: 'weiter nach den heutigen' })).toBeChecked();
    await userEvent.click(within(ask).getByRole('button', { name: 'Zurückspielen' }));
    await waitFor(() => expect(sent('restore_backup')).toHaveLength(1));
    expect(sent('restore_backup')[0]).not.toHaveProperty('documentNumbers');
  });

  it('a list that comes in late for the company before is dropped', async () => {
    let late: (r: RestResponse) => void = () => undefined;
    show({ list_backups: ((input: Input) => (input.workspaceId === 'ws_1' ? new Promise<RestResponse>((done) => (late = done)) : LIST())) as never });
    await userEvent.click(await button('Anderes Unternehmen'));
    expect(await screen.findByText(/^Noch keine/)).toBeInTheDocument();
    await act(async () => late(LIST(NEW)));
    expect(screen.queryByRole('button', { name: 'Zurückspielen' })).toBeNull();
  });

  it('reminds on the day the setting names, not one later', async () => {
    const since = (day: string) => OK({ backups: [NEW], bookDays: DAYS, today: '2026-12-23', unsaved: { entries: 9, since: `${day}T10:00:00.000Z` } });
    show({ list_backups: since('2026-12-09') });
    expect(await screen.findByText(/14 Tage/)).toBeInTheDocument();
  });

  it('a company just put into the archive is not offered one more backup', async () => {
    show({ create_backup: OK({ backupId: 'b9' }), restore_backup: OK({ workspaceId: 'ws_new' }), archive_workspace: OK() });
    await userEvent.click(await button('Zurückspielen'));
    const ask = await question();
    await userEvent.click(within(ask).getByRole('radio', { name: 'ins Archiv, nur lesen' }));
    await waitFor(() => expect(within(ask).getByRole('button', { name: 'Zurückspielen' })).toBeEnabled());
    await userEvent.click(within(ask).getByRole('button', { name: 'Zurückspielen' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Jetzt sichern' })).toBeDisabled());
  });
});

describe('after the judge of 24.12.2026', () => {
  it('a count narrows the list to its kind and gives it back, and an entry opens in the Journal', async () => {
    show({});
    expect(await screen.findByRole('link', { name: '1284, Fracht' })).toHaveAttribute('href', '/journal?entry=e1');
    await userEvent.click(await button('Lager: 3'));
    expect(screen.queryByText('1284, Fracht')).toBeNull();
    expect(screen.getByText('3 Änderungen')).toBeInTheDocument();
    await userEvent.click(await button('Lager: 3'));
    expect(screen.getByText('1284, Fracht')).toBeInTheDocument();
  });

  it('the list «Seit» names a damaged one, and the page says when there is nothing to compare', async () => {
    show({ list_backups: LIST(NEW, DAMAGED, EXPORT) });
    await userEvent.click(await screen.findByRole('combobox', { name: 'Sicherungen und Exporte' }));
    await userEvent.click(await screen.findByRole('option', { name: /Datei verändert oder nicht lesbar/ }));
    expect(await screen.findByText('Kein Vergleich möglich')).toBeInTheDocument();
  });

  it('says what becomes of the numbers, before the restore and not only after it', async () => {
    show({ settings_get: OK({ setting: { key: 'documents.restore_numbers', value: 'say' } }) });
    await userEvent.click(await button('Zurückspielen'));
    await userEvent.click(await button('Was mit den Nummern geschieht'));
    expect(await screen.findByText(/kommen im alten Stand ein zweites Mal/)).toBeInTheDocument();
  });
});

it('who is no member stands with a word, never with an id', async () => {
  const one = (id: string, actor: string) => ({ ...SINCE.changes[0], id, number: id, actor });
  show({ backup_changes: OK({ ...SINCE, changes: [one('Q-1', 'portal:pgrant_1'), one('Q-2', 'system'), one('Q-3', 'agent')] }) });
  expect(await screen.findByText('Kundenportal')).toBeInTheDocument();
  expect(screen.getByText('TILL')).toBeInTheDocument();
  expect(screen.queryByText(/pgrant/)).toBeNull();
  expect(screen.getByRole('columnheader', { name: /Zuletzt/ })).toBeInTheDocument();
});
