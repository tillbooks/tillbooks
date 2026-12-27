/**
 * S20 (critic r1 F0): the engine withholds the name of a settlement Beleg from a seat that may not see payers
 * (`filename: null`, `nameHidden: true`). Every reader keeps the file and shows it as one without a name.
 */
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { parseFiles } from './model';
import { parseBelege } from '../Agent/model';
import { VorschlagBelege } from '../Agent/VorschlagBelege';
import { peekFilesOf } from '../Bank/LineReceiptPeek';
import type { BankInboxLine } from '../Bank/model';

const FILE = {
  id: 'file_1', folderId: null, title: null, filename: null, nameHidden: true, mime: 'application/pdf', bytes: 10, sha256: 'a', tags: [],
  entityKind: 'journal_entry', entityId: 'je_1', retentionUntil: null, retentionSource: null, retentionLocked: true, version: 1,
  supersedesId: null, pendingDelete: false, createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
};
const BELEG = { fileId: 'file_1', filename: null, nameHidden: true, mime: 'application/pdf', bytes: 10, sha256: 'a', source: 'filed', pending: false };

describe('a withheld file name', () => {
  it('leaves the file list readable; a name that is missing without the mark still reads as a broken answer', () => {
    expect(parseFiles({ files: [FILE] })?.map((f) => [f.id, f.title, f.filename])).toEqual([['file_1', '', '']]);
    expect(parseFiles({ files: [{ ...FILE, nameHidden: undefined }] })).toBeNull();
  });

  it('keeps the Beleg on the Vorschlag, shown as a receipt without a name', () => {
    const belege = parseBelege([BELEG]);
    expect(belege).toHaveLength(1);
    expect(parseBelege([{ ...BELEG, nameHidden: undefined }])).toEqual([]);
    render(
      <I18nProvider>
        <TillClientProvider client={new TillClient(async () => ({ status: 404, body: { ok: false, error: 'unknown_action' } }))}>
          <WorkspaceProvider initialId="ws_test">
            <VorschlagBelege actionId="act_1" belege={belege} canPreview={false} />
          </WorkspaceProvider>
        </TillClientProvider>
      </I18nProvider>,
    );
    expect(screen.getByText(/Beleg ohne Namen|Receipt without a name/)).toBeInTheDocument();
  });

  it('gives the bank preview an empty name, which it shows as a receipt without one', () => {
    const line = { belegCandidates: [{ files: [{ fileId: 'file_1', filename: null }] }] } as unknown as BankInboxLine;
    expect(peekFilesOf(line, [], [])).toEqual([{ fileId: 'file_1', filename: '' }]);
    expect(peekFilesOf(line, [], ['file_1'])).toEqual([{ fileId: 'file_1', filename: '' }]);
  });
});
