/**
 * A LIFT TAKES THE HOLD ON SCREEN AND NO OTHER. `set_vendor_bill_hold { hold: false }` lifts whatever holds the bill when it
 * arrives, so before one goes out the bill is read again: a hold that took the place of the one shown (the papers owed, once
 * a colleague lifted the person's own) is never lifted unseen. Null: it is still the same.
 */
import { isErr, type Err, type TillClient } from '../../lib/client';
import { holdStamp } from './billRow';
import { parseBill, type VendorBill } from './model';

export async function holdMoved(client: TillClient, workspaceId: string, bill: VendorBill): Promise<Err | null> {
  const read = await client.call('get_vendor_bill', { workspaceId, vendorBillId: bill.id });
  if (isErr(read.body)) return read.body;
  const now = parseBill((read.body as { vendorBill?: unknown }).vendorBill);
  return now !== null && holdStamp(now) === holdStamp(bill) ? null : { ok: false, error: 'approval_version_mismatch' };
}
