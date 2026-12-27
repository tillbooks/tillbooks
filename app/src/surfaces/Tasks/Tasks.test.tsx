/**
 * The Aufgaben surface: E03's human face over the task queue.
 *
 * The suite follows the Serien/Automatisierungen discipline: every claim about a GATE mounts a real
 * `CapabilitiesProvider` over a transport that answers `whoami` (the hook fails open, so a test
 * without the provider measures the permissive default and calls it a permission test), a loading
 * assertion waits for the read to have STARTED, and copy is asserted through the catalogue, never
 * as a literal typed here.
 *
 * The one E03-specific gate claim worth singling out: the ✓ stays ENABLED for the ASSIGNEE even
 * without `tasks.write`, because the engine's completion rule is "tasks.write OR assignee" and the
 * Studio must not invent a stricter policy than the product has.
 */
import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { Link, MemoryRouter, parsePath, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { neverSettles, watchReads } from '../../test-transport';
import Tasks from './index';
import de from './messages.de-CH.json';
import membersDe from '../Members/messages.de-CH.json';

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

const TASK = (over: Record<string, unknown> = {}) => ({
  id: 'task_1',
  title: 'Offerte nachfassen',
  notes: null,
  assigneeUserId: 'studio',
  createdByUserId: 'studio',
  dueAt: '2026-07-15',
  reminderAt: null,
  snoozedUntil: null,
  status: 'open',
  entityKind: null,
  entityId: null,
  recurrenceRule: null,
  recurrenceParentId: null,
  completedAt: null,
  createdAt: '2026-07-01T00:00:00.000Z',
  updatedAt: '2026-07-01T00:00:00.000Z',
  bucket: 'overdue',
  ...over,
});

const whoamiWith = (actor: string, capabilities: string[]): RestResponse =>
  ok({ actor, role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities });

const baseCanned = (): Canned => ({
  whoami: whoamiWith('studio', ['tasks.read', 'tasks.write']),
  tasks_list: ok({ tasks: [TASK()], total: 1 }),
  list_saved_views: ok({ savedViews: [] }),
});

function tree(canned: Canned, workspaceId: string | null, withProvider: boolean) {
  const inner = (
    <MemoryRouter>
      <Tasks />
    </MemoryRouter>
  );
  return (
    <TillClientProvider client={new TillClient(fakeTransport(canned))}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          {withProvider ? <CapabilitiesProvider>{inner}</CapabilitiesProvider> : inner}
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
}

const renderTasks = (canned: Canned, workspaceId: string | null = 'ws_test') => render(tree(canned, workspaceId, false));
const withCapabilities = (canned: Canned, workspaceId: string | null = 'ws_test') => render(tree(canned, workspaceId, true));

describe('Tasks, the load states', () => {
  it('shows the loading skeleton once the queue read has actually started', async () => {
    const transport = watchReads(neverSettles);
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter>
              <Tasks />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await transport.started('tasks_list');
    const statuses = screen.getAllByRole('status');
    expect(statuses.length).toBeGreaterThan(0);
    for (const node of statuses) expect(node).toHaveAttribute('aria-busy', 'true');
  });

  it('renders the padlock when the queue read is refused (the tasks.read gate)', async () => {
    renderTasks({ ...baseCanned(), tasks_list: reject('permission_denied', { capability: 'tasks.read' }, 403) });
    expect(await screen.findByText(de.tasks.error.permissionDenied.read)).toBeInTheDocument();
  });

  it('states what the surface is for when there are no tasks, with the create CTA', async () => {
    renderTasks({ ...baseCanned(), tasks_list: ok({ tasks: [], total: 0 }) });
    expect(await screen.findByText(de.tasks.empty)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: de.tasks.action.create }).length).toBeGreaterThan(0);
  });
});

describe('Tasks, the queue', () => {
  it('groups rows into the four sections and renders status as glyph AND label', async () => {
    const canned = {
      ...baseCanned(),
      tasks_list: ok({
        tasks: [
          TASK(),
          TASK({ id: 'task_2', title: 'Beleg nachreichen', bucket: 'today', status: 'doing' }),
          TASK({ id: 'task_3', title: 'Serie prüfen', bucket: 'upcoming', recurrenceRule: 'FREQ=MONTHLY' }),
          TASK({ id: 'task_4', title: 'Abgeschlossen', bucket: 'done', status: 'done' }),
        ],
        total: 4,
      }),
    };
    renderTasks(canned);
    expect(await screen.findByText('Offerte nachfassen')).toBeInTheDocument();
    // All four section headings, from the catalogue. By ROLE, because "Erledigt" is also a status
    // label on the done row and a bare text query would match both.
    for (const key of ['overdue', 'today', 'upcoming', 'done'] as const) {
      expect(screen.getByRole('heading', { name: new RegExp(de.tasks.bucket[key]) })).toBeInTheDocument();
    }
    // Status is text, not colour: the doing row carries its label.
    expect(screen.getByText(de.tasks.status.doing)).toBeInTheDocument();
    // The recurring badge on the recurring row.
    expect(screen.getByText(de.tasks.recurring.badge)).toBeInTheDocument();
  });

  it('has no axe violations on the loaded queue', async () => {
    const { container } = renderTasks(baseCanned());
    await screen.findByText('Offerte nachfassen');
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('Tasks, the gates (real CapabilitiesProvider, real whoami)', () => {
  it('hides create/edit/snooze/cancel without tasks.write, and disables the check for a non-assignee', async () => {
    const canned = {
      ...baseCanned(),
      whoami: whoamiWith('viewer-actor', ['tasks.read']),
      tasks_list: ok({ tasks: [TASK({ assigneeUserId: 'somebody-else' })], total: 1 }),
    };
    withCapabilities(canned);
    await screen.findByText('Offerte nachfassen');
    expect(screen.queryByRole('button', { name: de.tasks.action.create })).not.toBeInTheDocument();
    // Without tasks.write the title is plain text and there is no row overflow (snooze, cancel).
    expect(screen.queryByRole('button', { name: `${de.tasks.action.edit}: Offerte nachfassen` })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: de.tasks.rowActions.replace('{title}', 'Offerte nachfassen') }),
    ).not.toBeInTheDocument();
    const check = screen.getByRole('button', { name: `${de.tasks.action.complete}: Offerte nachfassen` });
    expect(check).toBeDisabled();
  });

  it('keeps the check ENABLED for the assignee without tasks.write (the engine allows exactly that)', async () => {
    const canned = {
      ...baseCanned(),
      whoami: whoamiWith('worker-1', ['tasks.read']),
      tasks_list: ok({ tasks: [TASK({ assigneeUserId: 'worker-1' })], total: 1 }),
    };
    withCapabilities(canned);
    await screen.findByText('Offerte nachfassen');
    expect(screen.getByRole('button', { name: `${de.tasks.action.complete}: Offerte nachfassen` })).toBeEnabled();
  });
});

describe('Tasks, the writes', () => {
  it('completes over the wire, logging the activity for a contact-linked task, and announces a series end', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned: Canned = {
      ...baseCanned(),
      tasks_list: ok({
        tasks: [TASK({ entityKind: 'contact', entityId: 'contact_1', recurrenceRule: 'FREQ=MONTHLY;COUNT=2' })],
        total: 1,
      }),
      tasks_complete: ok({ taskId: 'task_1', spawnedTaskId: null, seriesEnded: true, activityId: 'act_1' }),
    };
    render(
      <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter>
              <Tasks />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await screen.findByText('Offerte nachfassen');
    await userEvent.click(screen.getByRole('button', { name: `${de.tasks.action.complete}: Offerte nachfassen` }));

    await waitFor(() => {
      const call = asked.find((a) => a.action === 'tasks_complete');
      expect(call).toBeDefined();
      // The wire input is asserted exactly: the OP5 log rides the contact link, and the write
      // carries a fresh idempotency key.
      expect(call?.input.taskId).toBe('task_1');
      expect(call?.input.logActivity).toBe(true);
      expect(typeof call?.input.idempotencyKey).toBe('string');
    });
    // "Serie beendet." shown once, as a status, dismissible.
    expect(await screen.findByText(new RegExp(de.tasks.recurring.series_ended))).toBeInTheDocument();
  });

  it('creates through the DetailDrawer, sending the title and a fresh idempotency key over the wire', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned: Canned = {
      ...baseCanned(),
      tasks_list: ok({ tasks: [], total: 0 }),
      tasks_create: ok({ taskId: 'task_new' }),
    };
    render(
      <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter>
              <Tasks />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    // Open the create drawer from the empty-state CTA; it is a real dialog, focus-trapped.
    await screen.findByText(de.tasks.empty);
    await userEvent.click(screen.getAllByRole('button', { name: de.tasks.action.create })[0] as HTMLElement);
    const drawer = await screen.findByRole('dialog', { name: de.tasks.editor.createTitle });
    expect(drawer).toBeInTheDocument();
    expect(screen.getByText(de.tasks.field.recurrence)).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText(de.tasks.field.title), 'Rechnung stellen');
    await userEvent.click(screen.getByRole('button', { name: de.tasks.editor.save }));

    await waitFor(() => {
      const call = asked.find((a) => a.action === 'tasks_create');
      expect(call).toBeDefined();
      expect(call?.input.title).toBe('Rechnung stellen');
      expect(typeof call?.input.idempotencyKey).toBe('string');
    });
  });

  it('opens the edit drawer seeded from the row, the repeat in words', async () => {
    renderTasks(baseCanned());
    await screen.findByText('Offerte nachfassen');
    // K-12: the title is the row's opener.
    await userEvent.click(screen.getByRole('button', { name: `${de.tasks.action.edit}: Offerte nachfassen` }));
    const drawer = await screen.findByRole('dialog', {
      name: de.tasks.editor.label.replace('{title}', 'Offerte nachfassen'),
    });
    expect(drawer).toBeInTheDocument();
    // Seeded from the row.
    expect(screen.getByLabelText(de.tasks.field.title)).toHaveValue('Offerte nachfassen');
    expect(screen.getByRole('combobox', { name: de.tasks.field.recurrence })).toHaveTextContent(de.tasks.recurrence.none);
  });

  it('renders the engine refusal for a bad snooze where it was attempted', async () => {
    const canned: Canned = {
      ...baseCanned(),
      tasks_list: ok({ tasks: [TASK({ reminderAt: '2026-07-20T08:00:00.000Z' })], total: 1 }),
      tasks_snooze: reject('snooze_in_past', { until: '2026-01-01' }),
    };
    renderTasks(canned);
    await screen.findByText('Offerte nachfassen');
    // K-21: Zurückstellen sits in the row's one overflow.
    await userEvent.click(screen.getByRole('button', { name: de.tasks.rowActions.replace('{title}', 'Offerte nachfassen') }));
    await userEvent.click(await screen.findByRole('menuitem', { name: de.tasks.action.snooze }));
    const untilInput = screen.getByLabelText(de.tasks.snooze.until);
    await userEvent.type(untilInput, '2026-01-01T08:00');
    await userEvent.click(screen.getByRole('button', { name: de.tasks.action.snooze }));
    expect(await screen.findByText(de.tasks.error.snooze_in_past)).toBeInTheDocument();
  });
});

/** Every person and task below is invented. */
const MEMBERS = ok({
  members: [
    { memberId: 'm1', userId: 'user_1', actorId: 'studio', displayName: 'Rahel Zumthor', email: null, kind: 'human', status: 'active' },
    { memberId: 'm2', userId: 'user_2', actorId: null, displayName: 'Luca Bernasconi', email: 'luca@muster.example', kind: 'human', status: 'pending' },
    { memberId: 'm3', userId: 'user_3', actorId: 'agent', displayName: null, email: null, kind: 'agent', status: 'active' },
    { memberId: 'm4', userId: 'user_4', actorId: 'member:user_4', displayName: 'Ruth Ammann', email: null, kind: 'human', status: 'suspended' },
  ],
});

function Where() {
  return <output data-testid="where">{`${useLocation().pathname}${useLocation().search}`}</output>;
}

/** The surface with its writes recorded, at `path`. */
function renderAsked(canned: Canned, path = '/tasks', state?: unknown) {
  const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
  render(
    <TillClientProvider client={new TillClient(fakeTransport({ list_members: MEMBERS, tasks_update: ok({ taskId: 'task_1' }), tasks_create: ok({ taskId: 'task_9' }), ...canned }, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter initialEntries={[{ ...parsePath(path), state }]}>
              <Tasks />
              <Where />
              <Link to="/tasks?focus=task_2">zur Inventur</Link>
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return (action: string) => asked.filter((a) => a.action === action).map((a) => a.input);
}

const listOf = (...tasks: unknown[]) => ok({ tasks, total: tasks.length });
const openEditor = async (title = 'Offerte nachfassen') => {
  await screen.findByText(title);
  await userEvent.click(screen.getByRole('button', { name: `${de.tasks.action.edit}: ${title}` }));
  return screen.findByRole('dialog');
};
const pick = async (field: string, option: string) => {
  await userEvent.click(screen.getByRole('combobox', { name: field }));
  await userEvent.click(await screen.findByRole('option', { name: option }));
};
const save = () => userEvent.click(screen.getByRole('button', { name: de.tasks.editor.save }));

describe('Tasks, who it is for (the UI audit, 22.12.2026)', () => {
  it('a new task is mine until I pick a person of this book, and stores the id the engine knows', async () => {
    const calls = renderAsked({ ...baseCanned(), tasks_list: listOf() });
    await screen.findByText(de.tasks.empty);
    await userEvent.click(screen.getAllByRole('button', { name: de.tasks.action.create })[0] as HTMLElement);
    const field = await screen.findByRole('combobox', { name: de.tasks.field.assignee });
    await waitFor(() => expect(field).toHaveTextContent('Rahel Zumthor'));
    await userEvent.click(field);
    // Me first, then the people, the machine last; a paused member is not offered.
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['Rahel Zumthor', 'Luca Bernasconi', 'MCP-Agent']);
    await userEvent.click(screen.getByRole('option', { name: 'Luca Bernasconi' }));
    await userEvent.type(screen.getByLabelText(de.tasks.field.title), 'Rechnung stellen');
    await save();
    await waitFor(() => expect(calls('tasks_create')[0]).toMatchObject({ title: 'Rechnung stellen', assigneeUserId: 'user_2' }));
  });

  it('shows the name for the user id and for the actor id, and never the key', async () => {
    renderAsked({ ...baseCanned(), tasks_list: listOf(TASK({ assigneeUserId: 'user_1' }), TASK({ id: 'task_2', title: 'Inventur', assigneeUserId: 'studio' })) });
    await waitFor(() => expect(screen.getAllByText(`${de.tasks.field.assignee}: Rahel Zumthor`)).toHaveLength(2));
    await openEditor();
    expect(screen.getByRole('combobox', { name: de.tasks.field.assignee })).toHaveTextContent('Rahel Zumthor');
    expect(document.body.textContent).not.toContain('user_1');
  });

  it('text that names nobody stays readable, and an edit of the title leaves it as it is', async () => {
    const calls = renderAsked({ ...baseCanned(), tasks_list: listOf(TASK({ assigneeUserId: 'Büro Winterthur' })) });
    expect(await screen.findByText(`${de.tasks.field.assignee}: Büro Winterthur`)).toBeInTheDocument();
    await openEditor();
    const field = screen.getByRole('combobox', { name: de.tasks.field.assignee });
    expect(field).toHaveTextContent('Büro Winterthur');
    await userEvent.click(field);
    expect(await screen.findByText(de.tasks.assignee.nobody)).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await userEvent.type(screen.getByLabelText(de.tasks.field.title), ' heute');
    await save();
    await waitFor(() => expect(calls('tasks_update')).toHaveLength(1));
    expect(calls('tasks_update')[0]?.patch).toEqual({ title: 'Offerte nachfassen heute' });
  });

  it('without the right to read who has access, the field offers me and the stored person and names the right', async () => {
    renderAsked({ ...baseCanned(), list_members: reject('permission_denied', { capability: 'read_members' }, 403), tasks_list: listOf(TASK({ assigneeUserId: 'user_7' })) });
    await openEditor();
    await userEvent.click(screen.getByRole('combobox', { name: de.tasks.field.assignee }));
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual([de.tasks.assignee.me, 'Person 7']);
    expect(screen.getByRole('button', { description: de.tasks.assignee.needsRight.replace('{right}', membersDe.capability.read_members) })).toBeInTheDocument();
  });
});

describe('Tasks, who is who without the roster', () => {
  const deniedRoster = { list_members: reject('permission_denied', { capability: 'read_members' }, 403) };
  // Both built-in roles write tasks and neither holds `read_members`.
  it.each(['bookkeeper', 'treuhaender'])('%s reads «Ich» for themselves and a number for somebody else', async (role) => {
    renderAsked({
      ...baseCanned(),
      ...deniedRoster,
      whoami: ok({ actor: 'member:user_7', role, isMember: true, provisioned: true, memberId: 'm7', userId: 'user_7', capabilities: ['tasks.read', 'tasks.write'] }),
      tasks_list: listOf(TASK({ assigneeUserId: 'member:user_7' }), TASK({ id: 'task_2', title: 'Inventur', assigneeUserId: 'member:user_5' }), TASK({ id: 'task_3', title: 'Mahnlauf', assigneeUserId: 'user_7' })),
    });
    await waitFor(() => expect(screen.getAllByText(`${de.tasks.field.assignee}: ${de.tasks.assignee.me}`)).toHaveLength(2));
    expect(screen.getByText(`${de.tasks.field.assignee}: Person 5`)).toBeInTheDocument();
    await openEditor('Inventur');
    await userEvent.click(screen.getByRole('combobox', { name: de.tasks.field.assignee }));
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual([de.tasks.assignee.me, 'Person 5']);
  });

  it('a task given to me while my invite was open can be ticked off by me, and stays as it is stored', async () => {
    renderAsked({ ...baseCanned(), ...deniedRoster, whoami: whoamiWith('member:user_7', ['tasks.read']), tasks_list: listOf(TASK({ assigneeUserId: 'user_7' }), TASK({ id: 'task_2', title: 'Inventur', assigneeUserId: 'user_8' })) });
    await waitFor(() => expect(screen.getByRole('button', { name: `${de.tasks.action.complete}: Inventur` })).toBeDisabled());
    expect(screen.getByRole('button', { name: `${de.tasks.action.complete}: Offerte nachfassen` })).toBeEnabled();
  });

  it('two people of one name are told apart by their address, and nobody else gets one', async () => {
    const person = (n: number, displayName: string, email: string | null) => ({ memberId: `m${n}`, userId: `user_${n}`, actorId: `member:user_${n}`, displayName, email, kind: 'human', status: 'active' });
    renderAsked({ ...baseCanned(), list_members: ok({ members: [person(1, 'Anna Meier', 'anna.meier@muster.example'), person(2, 'Anna Meier', 'a.meier@muster.example'), person(3, 'Beat Lüthi', 'beat@muster.example')] }) });
    await openEditor();
    await userEvent.click(screen.getByRole('combobox', { name: de.tasks.field.assignee }));
    expect(await screen.findByText('anna.meier@muster.example')).toBeInTheDocument();
    expect(screen.getByText('a.meier@muster.example')).toBeInTheDocument();
    expect(screen.queryByText('beat@muster.example')).not.toBeInTheDocument();
  });
});

describe('Tasks, what an edit writes', () => {
  it('a new due day keeps the time of day, and a day without one stays a day', async () => {
    const calls = renderAsked({ ...baseCanned(), tasks_list: listOf(TASK({ dueAt: '2026-07-15T12:30:00.000Z' }), TASK({ id: 'task_2', title: 'Inventur', dueAt: '2026-07-15T14:30' }), TASK({ id: 'task_3', title: 'Mahnlauf', dueAt: '2026-07-15' })) });
    const move = async (title: string, day: string) => {
      await openEditor(title);
      fireEvent.change(screen.getByLabelText(de.tasks.field.due), { target: { value: day } });
      await save();
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      return (calls('tasks_update').at(-1)?.patch as { dueAt: string }).dueAt;
    };
    // The clock on the wall, also over the change to winter time.
    const moved = new Date(await move('Offerte nachfassen', '2026-12-15'));
    const before = new Date('2026-07-15T12:30:00.000Z');
    expect([moved.getMonth(), moved.getDate(), moved.getHours(), moved.getMinutes()]).toEqual([11, 15, before.getHours(), before.getMinutes()]);
    expect(await move('Inventur', '2026-07-20')).toBe('2026-07-20T14:30');
    expect(await move('Mahnlauf', '2026-07-20')).toBe('2026-07-20');
  });

  it('half past midnight stays half past midnight on the picked day, also over the change to winter time', async () => {
    const start = new Date(2026, 9, 20, 0, 30);
    const offset = -start.getTimezoneOffset();
    const zone = `${offset < 0 ? '-' : '+'}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0')}:${String(Math.abs(offset) % 60).padStart(2, '0')}`;
    const calls = renderAsked({ ...baseCanned(), tasks_list: listOf(TASK({ dueAt: `2026-10-20T00:30:00${zone}` })) });
    await openEditor();
    fireEvent.change(screen.getByLabelText(de.tasks.field.due), { target: { value: '2026-11-02' } });
    await save();
    await waitFor(() => expect(calls('tasks_update')).toHaveLength(1));
    const moved = new Date((calls('tasks_update')[0]!.patch as { dueAt: string }).dueAt);
    expect([moved.getMonth(), moved.getDate(), moved.getHours(), moved.getMinutes()]).toEqual([10, 2, 0, 30]);
  });

  it('sends only what changed: the reminder, the time of day and an unusual rule survive a new title', async () => {
    const stored = TASK({ dueAt: '2026-07-15T14:30:00.000Z', reminderAt: '2026-07-14T08:00:00.000Z', snoozedUntil: '2026-07-15T06:00:00.000Z', recurrenceRule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO;COUNT=12' });
    const calls = renderAsked({ ...baseCanned(), tasks_list: listOf(stored) });
    await openEditor();
    expect(screen.getByRole('combobox', { name: de.tasks.field.recurrence })).toHaveTextContent('Alle 2 Wochen, am Montag, 12 Mal');
    expect(document.body.textContent).not.toContain('FREQ');
    expect(screen.getByLabelText(de.tasks.field.reminder)).not.toHaveValue('');
    await userEvent.type(screen.getByLabelText(de.tasks.field.title), '!');
    await save();
    await waitFor(() => expect(calls('tasks_update')[0]?.patch).toEqual({ title: 'Offerte nachfassen!' }));
  });

  it('picks the repeat in words and stores the rule of before; without a change it writes nothing', async () => {
    const calls = renderAsked(baseCanned());
    await openEditor();
    await save();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(calls('tasks_update')).toEqual([]);
    await openEditor();
    await pick(de.tasks.field.recurrence, 'Jeden Monat');
    await save();
    await waitFor(() => expect(calls('tasks_update')[0]?.patch).toEqual({ recurrenceRule: 'FREQ=MONTHLY' }));
  });

  it('takes a rule the words do not hold behind the last choice, and that choice alone changes nothing', async () => {
    const calls = renderAsked({ ...baseCanned(), tasks_list: listOf(TASK({ recurrenceRule: 'FREQ=WEEKLY' })) });
    await openEditor();
    expect(screen.queryByLabelText(de.tasks.recurrence.ownRule)).not.toBeInTheDocument();
    await pick(de.tasks.field.recurrence, de.tasks.recurrence.own);
    const rule = screen.getByLabelText(de.tasks.recurrence.ownRule);
    expect(rule).toHaveValue('FREQ=WEEKLY');
    await save();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(calls('tasks_update')).toEqual([]);
    await openEditor();
    await pick(de.tasks.field.recurrence, de.tasks.recurrence.own);
    await userEvent.type(screen.getByLabelText(de.tasks.recurrence.ownRule), ';BYDAY=MO,FR');
    await save();
    await waitFor(() => expect(calls('tasks_update')[0]?.patch).toEqual({ recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO,FR' }));
  });

  it('a repeat without a due date says which field is missing', async () => {
    renderAsked({ ...baseCanned(), tasks_update: reject('recurrence_invalid', { rule: 'FREQ=MONTHLY', reason: 'due_at_required' }) });
    await openEditor();
    await pick(de.tasks.field.recurrence, 'Jeden Monat');
    await save();
    expect(await screen.findByText(de.tasks.error.recurrence_needs_due)).toBeInTheDocument();
  });

  it('spends no brass: nothing on this page books', async () => {
    renderAsked({ ...baseCanned(), tasks_list: listOf(TASK({ reminderAt: '2026-07-14T08:00:00.000Z' })) });
    const dialog = await openEditor();
    expect(dialog.querySelector('.btn--primary, .btn--accent')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: de.tasks.editor.discard }));
    await userEvent.click(screen.getByRole('button', { name: de.tasks.rowActions.replace('{title}', 'Offerte nachfassen') }));
    await userEvent.click(await screen.findByRole('menuitem', { name: de.tasks.action.snooze }));
    expect(screen.getByRole('button', { name: de.tasks.action.snooze })).toHaveClass('btn--secondary');
  });
});

describe('Tasks, a link to one task (`?focus=`)', () => {
  const two = listOf(TASK(), TASK({ id: 'task_2', title: 'Inventur Lager' }));

  it('opens that task, marks its row and uses the link up', async () => {
    renderAsked({ ...baseCanned(), tasks_list: two }, '/tasks?focus=task_2');
    expect(await screen.findByRole('dialog', { name: de.tasks.editor.label.replace('{title}', 'Inventur Lager') })).toBeInTheDocument();
    expect(document.querySelector('.tasks-row--marked')).toHaveTextContent('Inventur Lager');
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/tasks$/));
  });

  it('keeps the way back to the page that named the task', async () => {
    renderAsked({ ...baseCanned(), tasks_list: two }, '/tasks?focus=task_2', { from: { path: '/overview', label: 'Übersicht' } });
    await screen.findByRole('dialog', { name: de.tasks.editor.label.replace('{title}', 'Inventur Lager') });
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/tasks$/));
    expect(document.querySelector('.surface-header-back')).toHaveAttribute('href', '/overview');
  });

  it('without the write right the row is marked and no editor opens', async () => {
    renderAsked({ ...baseCanned(), whoami: whoamiWith('viewer-actor', ['tasks.read']), tasks_list: two }, '/tasks?focus=task_2');
    await waitFor(() => expect(document.querySelector('.tasks-row--marked')).toHaveTextContent('Inventur Lager'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('a task that is gone says so and leaves the queue as it is', async () => {
    const calls = renderAsked({ ...baseCanned(), tasks_list: two }, '/tasks?focus=task_gone');
    expect(await screen.findByText(de.tasks.gone)).toBeInTheDocument();
    expect(screen.getByText('Inventur Lager')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/tasks$/));
    expect(calls('tasks_list')).toHaveLength(2);
    expect(document.querySelector('.tasks-row--marked')).toBeNull();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('a task the chosen view leaves out is read once without the view and opened', async () => {
    renderAsked({
      ...baseCanned(),
      list_saved_views: ok({ savedViews: [{ viewId: 'v1', name: 'Meine Woche' }] }),
      tasks_list: (input) => (input['savedViewId'] === 'v1' ? listOf(TASK()) : two),
    });
    await screen.findByText('Inventur Lager');
    await pick(de.tasks.view.label, 'Meine Woche');
    await waitFor(() => expect(screen.queryByText('Inventur Lager')).not.toBeInTheDocument());
    await userEvent.click(screen.getByRole('link', { name: 'zur Inventur' }));
    expect(await screen.findByRole('dialog', { name: de.tasks.editor.label.replace('{title}', 'Inventur Lager') })).toBeInTheDocument();
    await waitFor(() => expect(document.querySelector('.tasks-row--marked')).toHaveTextContent('Inventur Lager'));
  });

  it('a list that cannot be read again does not call the task gone', async () => {
    let reads = 0;
    renderAsked({ ...baseCanned(), tasks_list: () => ((reads += 1) === 1 ? two : reject('internal', {}, 500)) }, '/tasks?focus=task_new');
    await waitFor(() => expect(reads).toBe(2));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText(de.tasks.gone)).not.toBeInTheDocument();
    expect(screen.getByText('Inventur Lager')).toBeInTheDocument();
  });
});

describe('Tasks, a half-typed new task (D315)', () => {
  it('is there again after the page changed, and the form opens empty once saved', async () => {
    const canned: Canned = { ...baseCanned(), tasks_create: ok({ taskId: 'task_new' }) };
    const open = async () => {
      const page = renderTasks(canned);
      await screen.findByText('Offerte nachfassen');
      await userEvent.click(screen.getByRole('button', { name: de.tasks.action.create }));
      return { page, title: await screen.findByLabelText(de.tasks.field.title) };
    };
    let form = await open();
    await userEvent.type(form.title, 'Rechnung stellen');
    form.page.unmount();
    form = await open();
    expect(form.title).toHaveValue('Rechnung stellen');
    await userEvent.click(screen.getByRole('button', { name: de.tasks.editor.save }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    form.page.unmount();
    expect((await open()).title).toHaveValue('');
  });
});
