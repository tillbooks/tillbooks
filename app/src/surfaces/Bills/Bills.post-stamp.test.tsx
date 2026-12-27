/**
 * Round 4 of the approval race (18.12.2026, defect repair): every Buchen below the threshold sends the stamp of the
 * bill the person saw, as `post_vendor_bill`'s `expectedFingerprint`, and a refused post shows the mismatch sentence
 * and books nothing. The drawer takes the stamp from the open or from the last CHECKED save echo (the round-3 rule),
 * the panel from the bill it shows. The fake engine below is the compare-and-set: it holds the bill's current
 * fingerprint and checks the sent stamp. Synthetic bills only (the recording beside this file).
 */
import { describe, it, expect } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { BASE, billWith, ok, openBill, openBillRow, reject, renderBills, writesOf } from './testKit';

const DRAFT = 'vbill_1';
const MISMATCH = /Die Rechnung hat sich geändert, seit du sie geöffnet hast/;

/** The engine's post: a stamp that is not the current fingerprint refuses and books nothing. */
function casPost(current: { fp: string }, posted: string[]) {
  return (input: Record<string, unknown>) =>
    input.expectedFingerprint !== current.fp
      ? reject({ error: 'approval_version_mismatch', vendorBillId: DRAFT, expectedFingerprint: input.expectedFingerprint ?? null, actualFingerprint: current.fp })
      : (posted.push(String(input.vendorBillId)), ok({ vendorBillId: DRAFT, entryId: 'je_1' }));
}

describe('the drawer: Buchen sends the stamp it shows', () => {
  it('an unedited draft posts with the stamp of the open', async () => {
    const posted: string[] = [];
    const { calls, dialog } = await openBill(
      { ...BASE, list_vendor_bills: ok(billWith(DRAFT, { approvalFingerprint: 'vbf2:shown' })), post_vendor_bill: casPost({ fp: 'vbf2:shown' }, posted) },
      DRAFT,
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writesOf(calls, 'post_vendor_bill')).toHaveLength(1));
    expect(writesOf(calls, 'post_vendor_bill')[0]).toMatchObject({ vendorBillId: DRAFT, expectedFingerprint: 'vbf2:shown' });
    expect(posted).toEqual([DRAFT]);
  });

  it('an edited draft saves first and posts with the stamp of the checked save echo', async () => {
    const posted: string[] = [];
    const { calls, dialog } = await openBill(
      {
        ...BASE,
        list_vendor_bills: ok(billWith(DRAFT, { approvalFingerprint: 'vbf2:before' })),
        update_vendor_bill_draft: ok({ vendorBillId: DRAFT, vendorBill: { id: DRAFT, approvalFingerprint: 'vbf2:saved' } }),
        post_vendor_bill: casPost({ fp: 'vbf2:saved' }, posted),
      },
      DRAFT,
    );
    const reference = dialog.querySelector('#bill-reference') as HTMLInputElement;
    await userEvent.clear(reference);
    await userEvent.type(reference, 'LG-2026-0107C');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writesOf(calls, 'post_vendor_bill')).toHaveLength(1));
    expect(writesOf(calls, 'update_vendor_bill_draft')[0]).toMatchObject({ expectedFingerprint: 'vbf2:before' });
    expect(writesOf(calls, 'post_vendor_bill')[0]).toMatchObject({ expectedFingerprint: 'vbf2:saved' });
    expect(posted).toEqual([DRAFT]);
  });

  it('a re-read after another writer\'s edit never lends its stamp to the drawer\'s Buchen', async () => {
    let reads = 0;
    const posted: string[] = [];
    const { calls, dialog } = await openBill(
      {
        ...BASE,
        list_vendor_bills: () => {
          reads += 1;
          return reads === 1
            ? ok(billWith(DRAFT, { approvalFingerprint: 'vbf2:before' }))
            : ok(billWith(DRAFT, { approvalFingerprint: 'vbf2:other-writer', grossMinor: 4000000, payableMinor: 4000000 }));
        },
        update_vendor_bill_draft: ok({ vendorBillId: DRAFT, vendorBill: { id: DRAFT, approvalFingerprint: 'vbf2:saved' } }),
        post_vendor_bill: casPost({ fp: 'vbf2:saved' }, posted),
      },
      DRAFT,
    );
    const reference = dialog.querySelector('#bill-reference') as HTMLInputElement;
    await userEvent.clear(reference);
    await userEvent.type(reference, 'LG-2026-0107D');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(writesOf(calls, 'update_vendor_bill_draft')).toHaveLength(1));
    await waitFor(() => expect(reads).toBeGreaterThan(1));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writesOf(calls, 'post_vendor_bill')).toHaveLength(1));
    expect(writesOf(calls, 'post_vendor_bill')[0]).toMatchObject({ expectedFingerprint: 'vbf2:saved' });
  });

  it('a bill changed meanwhile: the post refuses, the mismatch sentence shows, nothing is booked', async () => {
    const posted: string[] = [];
    const { calls, dialog } = await openBill(
      { ...BASE, list_vendor_bills: ok(billWith(DRAFT, { approvalFingerprint: 'vbf2:shown' })), post_vendor_bill: casPost({ fp: 'vbf2:other-writer' }, posted) },
      DRAFT,
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Buchen' }));
    expect(await within(dialog).findByText(MISMATCH)).toBeInTheDocument();
    expect(writesOf(calls, 'post_vendor_bill')[0]).toMatchObject({ expectedFingerprint: 'vbf2:shown' });
    expect(posted).toEqual([]);
  });
});

describe('the panel: Buchen sends the stamp of the bill it shows', () => {
  it('posts with the shown bill\'s stamp', async () => {
    const posted: string[] = [];
    const calls = renderBills({ ...BASE, list_vendor_bills: ok(billWith(DRAFT, { approvalFingerprint: 'vbf2:panel' })), post_vendor_bill: casPost({ fp: 'vbf2:panel' }, posted) });
    const panel = await openBillRow('LG-2026-0107');
    await userEvent.click(within(panel).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writesOf(calls, 'post_vendor_bill')).toHaveLength(1));
    expect(writesOf(calls, 'post_vendor_bill')[0]).toMatchObject({ vendorBillId: DRAFT, expectedFingerprint: 'vbf2:panel' });
    expect(posted).toEqual([DRAFT]);
  });

  it('a bill changed meanwhile: the panel shows the mismatch sentence and books nothing', async () => {
    const posted: string[] = [];
    const calls = renderBills({ ...BASE, list_vendor_bills: ok(billWith(DRAFT, { approvalFingerprint: 'vbf2:panel' })), post_vendor_bill: casPost({ fp: 'vbf2:other-writer' }, posted) });
    const panel = await openBillRow('LG-2026-0107');
    await userEvent.click(within(panel).getByRole('button', { name: 'Buchen' }));
    expect(await within(panel).findByText(MISMATCH)).toBeInTheDocument();
    expect(writesOf(calls, 'post_vendor_bill')[0]).toMatchObject({ expectedFingerprint: 'vbf2:panel' });
    expect(posted).toEqual([]);
  });
});
