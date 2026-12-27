import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';

import { BOOK_ZONE_HEADER, TillClient, fetchTransport, isErr, type RestResponse, type Transport } from './client';
import { BookZoneUnknownError, bookTimeZone, setActiveBook } from './bookDay';
import { withoutTestStamp } from '../test-transport';

describe('TillClient', () => {
  it('passes the action and input to the transport and returns its RestResponse', async () => {
    const seen: Array<{ action: string; input: Record<string, unknown> }> = [];
    const fake: Transport = async (action, input) => {
      seen.push({ action, input });
      return { status: 200, body: { ok: true, accounts: [] } } satisfies RestResponse;
    };
    const client = new TillClient(fake);

    const resp = await client.call('list_accounts', { workspaceId: 'ws_1' });

    expect(seen).toEqual([{ action: 'list_accounts', input: { workspaceId: 'ws_1' } }]);
    expect(resp.status).toBe(200);
    expect(resp.body).toEqual({ ok: true, accounts: [] });
  });

  it('defaults input to an empty object', async () => {
    let capturedInput: Record<string, unknown> | undefined;
    const fake: Transport = async (_action, input) => {
      capturedInput = input;
      return { status: 200, body: { ok: true } };
    };

    await new TillClient(fake).call('list_workspaces');

    expect(capturedInput).toEqual({});
  });

  it('surfaces a domain rejection as a 422 with an Err body the caller can narrow', async () => {
    const fake: Transport = async () => ({
      status: 422,
      body: { ok: false, error: 'workspace_not_found', workspaceId: 'ws_x' },
    });

    const { status, body } = await new TillClient(fake).call('list_accounts', { workspaceId: 'ws_x' });

    expect(status).toBe(422);
    expect(isErr(body)).toBe(true);
    if (isErr(body)) expect(body.error).toBe('workspace_not_found');
  });
});

/**
 * The book's zone seam (engine-book-day re-cut): the REST twin states the book's zone in the `x-till-book-zone` header,
 * the transport lifts it to `RestResponse.bookZone`, and `TillClient.call` stores it for the book the call named, on an
 * ok answer and a refusal alike. Without a stamp there is no zone at all: the cutter throws, it never guesses.
 */
describe('a 403 is a missing right only when the engine says so (ui87, A5)', () => {
  const answered = async (error: string) => new TillClient(async () => ({ status: 403, body: { ok: false, error } })).call('list_accounts');

  it('keeps the status of the engine\'s own refusal', async () => {
    expect((await answered('permission_denied')).status).toBe(403);
    expect((await answered('forbidden')).status).toBe(403);
  });

  it('takes it off every other one, which the pages would read as a padlock, and keeps its error', async () => {
    expect(await answered('origin_not_allowed')).toEqual({ status: 0, body: { ok: false, error: 'origin_not_allowed' } });
    expect((await answered('transport_error')).status).toBe(0);
  });
});

describe('the book zone stamp', () => {
  beforeEach(() => {
    withoutTestStamp();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('the REST transport lifts the header, and call stores it for the workspace the call named', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { [BOOK_ZONE_HEADER]: 'UTC' } })),
    );
    const transport = fetchTransport();
    const resp = await transport('list_accounts', { workspaceId: 'ws_1' });
    expect(resp.bookZone).toBe('UTC');
    expect(resp.body).toEqual({ ok: true });
    setActiveBook('ws_1');
    expect(() => bookTimeZone()).toThrow(BookZoneUnknownError);
    await new TillClient(transport).call('list_accounts', { workspaceId: 'ws_1' });
    expect(bookTimeZone()).toBe('UTC');
  });

  it('a refusal that carries the stamp stores it too (a member refused a read is still told the zone)', async () => {
    const fake: Transport = async () => ({ status: 403, body: { ok: false, error: 'permission_denied' }, bookZone: 'UTC' });
    setActiveBook('ws_1');
    await new TillClient(fake).call('settings_get', { workspaceId: 'ws_1', key: 'time.zone' });
    expect(bookTimeZone()).toBe('UTC');
  });

  it('no header, or a zone the engine does not offer, is no stamp', async () => {
    const answers = [
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { [BOOK_ZONE_HEADER]: 'Mars/Olympus' } }),
    ];
    vi.stubGlobal('fetch', vi.fn(async () => answers.shift()));
    const transport = fetchTransport();
    expect('bookZone' in (await transport('list_accounts', { workspaceId: 'ws_1' }))).toBe(false);
    expect('bookZone' in (await transport('list_accounts', { workspaceId: 'ws_1' }))).toBe(false);
  });

  it('a call that names no workspace stores nothing, even with a stamp', async () => {
    const fake: Transport = async () => ({ status: 200, body: { ok: true }, bookZone: 'UTC' });
    setActiveBook('ws_1');
    await new TillClient(fake).call('list_workspaces', {});
    expect(() => bookTimeZone()).toThrow(BookZoneUnknownError);
  });
});
