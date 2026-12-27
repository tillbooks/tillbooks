/** US-A11.10 and US-A11.23: the logo of the template on the paper the Studio draws, and the paper of a cancelled invoice. Against the real engine. Invented data only. */
import { deflateSync } from 'node:zlib';

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../../app/workspace';
import { I18nProvider } from '../../../i18n';
import { TillClient, type RestResponse, type Transport } from '../../../lib/client';
import { TillClientProvider } from '../../../lib/client-context';
import { PrefsProvider } from '../../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../../lib/settings-index';
import DocumentsSurface from '../index';
import { engineBook, type EngineBook, type Row } from './draftHarness';
import { SheetSvg } from './SheetView';
import type { SheetOp, SheetPage } from './useSheet';

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});

function wrap(book: EngineBook, path: string, children: React.ReactNode, transport: Transport = book.transport) {
  return render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={book.workspaceId}>
          <PrefsProvider>
            <MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}
const show = (book: EngineBook, id: string, transport?: Transport) => wrap(book, `/documents/${id}`, <Routes><Route path="/documents/*" element={<DocumentsSurface />} /></Routes>, transport);

/** A grey PNG of 4 x 1, `shade` its one colour: two files differ in their bytes. The engine reads no checksum. */
function png(shade: number): string {
  const chunk = (name: string, body: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    return Buffer.concat([head, Buffer.from(name, 'latin1'), body, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.from([0, 0, 0, 4, 0, 0, 0, 1, 8, 0, 0, 0, 0]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.from([0, shade, shade, shade, shade]))), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}
const upload = (book: EngineBook, contentBase64: string, mime = 'image/png') => (book.must('files_upload', { filename: 'logo', title: 'Logo', mime, contentBase64 }).file as Row).id as string;
function template(book: EngineBook, logoDocumentId: string): string {
  const templateId = (book.must('create_document_template', { documentKind: 'invoice', name: 'Vorlage', logoDocumentId }).template as Row).templateId as string;
  book.must('set_default_document_template', { documentKind: 'invoice', templateId });
  return templateId;
}
const montage = { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' };
const drawn = () => [...document.querySelectorAll('.beleg-paper image')].map((i) => i.getAttribute('href'));

it('the draft shows the logo of the template; an issued invoice keeps the one it was issued with', async () => {
  const book = engineBook();
  book.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
  const templateId = template(book, upload(book, png(10)));
  const id = book.draft([montage]);
  show(book, id);
  await waitFor(() => expect(drawn()).toEqual([`data:image/png;base64,${png(10)}`]));
  cleanup();

  book.must('issue_invoice', { invoiceId: id });
  book.must('update_document_template', { templateId, patch: { logoDocumentId: upload(book, png(200)) } });
  show(book, id);
  await waitFor(() => expect(drawn()).toEqual([`data:image/png;base64,${png(10)}`]));
});

it('a seat that may not read files sees the paper without the logo, and no error', async () => {
  const book = engineBook();
  template(book, upload(book, png(10)));
  const id = book.draft([montage]);
  let refused = 0;
  show(book, id, async (verb, input) => {
    if (verb !== 'files_get_content') return book.transport(verb, input);
    refused += 1;
    return { status: 403, body: { ok: false, error: 'permission_denied' } } as RestResponse;
  });
  await waitFor(() => expect(refused).toBe(1));
  const paper = await waitFor(() => document.querySelector('.beleg-paper') as Element);
  expect(paper.textContent).toContain('Montage');
  expect(drawn()).toEqual([]);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('a logo that cannot be printed is said before the issue', async () => {
  const book = engineBook();
  book.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
  template(book, upload(book, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64'), 'image/svg+xml'));
  show(book, book.draft([montage]));
  await waitFor(() => expect(document.querySelector('.beleg-paper')).not.toBeNull());
  await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
  await within(await screen.findByRole('dialog', { name: /ausstellen/i })).findByText('TILL kann das Logo der Vorlage nicht drucken: nimm ein PNG oder JPEG');
});

it('a cancelled invoice names no reason for its missing payment part, and never the code of the engine (US-A11.23)', async () => {
  const book = engineBook();
  book.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
  const id = book.draft([montage]);
  book.must('issue_invoice', { invoiceId: id });
  book.must('transition_document', { documentId: id, to: 'cancelled' });
  expect((book.must('document_sheet', { documentId: id }).qrUnavailable as Row).code).toBe('document_cancelled');
  show(book, id);
  await waitFor(() => expect(document.querySelector('.beleg-paper')?.textContent).toContain('Storniert'));
  expect(document.body.textContent).not.toMatch(/document_cancelled|nothing is to be paid|IBAN hinterlegen|QR-Zahlteil|QR-Bereitschaft/);
});

it('an op the page does not know draws nothing, and the rest of the paper stands', () => {
  const book = engineBook();
  const text: SheetOp = { op: 'text', x: 10, y: 20, size: 9, bold: false, gray: 0, text: 'Montage', width: 0 };
  const page: SheetPage = { number: 1, width: 595, height: 842, ops: [{ op: 'hologram', x: 1 } as unknown as SheetOp, text] };
  wrap(book, '/', <SheetSvg page={page} mark={null} label="Seite 1" />);
  const paper = screen.getByRole('img', { name: 'Seite 1' });
  expect(paper.children).toHaveLength(1);
  expect(paper.textContent).toBe('Montage');
});
