/**
 * The credit note a bill's docked form is making, held until its outcome is known: closing the panel over a lost answer
 * and opening it again asks for the same one, never a second one.
 *
 * Two steps, two keys: the draft (`create_vendor_credit`) and its booking (`post_vendor_credit`). Once the draft is known
 * its id is the anchor: the engine books one draft once. Keys and ids stay in this browser's storage, so a reload finds
 * them; what was typed stays in the memory of the page only. A reload over a lost FIRST answer therefore starts anew: what
 * may stand then is a draft under Gutschriften, never a booking.
 */

/** Exactly what the first press asked, so asking again is the same question. */
export interface CreditInput {
  correctsBillId: string;
  amountMinor: number;
  creditDate: string;
  text?: string;
  expenseAccountId?: string;
}

export interface CreditIntent {
  billId: string;
  createKey: string;
  postKey: string;
  /** The draft, once an answer named it. */
  draftId: string | null;
  /** It went out and no answer came: a refusal of the next press (no right any more) says nothing about this one. */
  unanswered?: true;
  input?: CreditInput;
}

const memory = new Map<string, CreditIntent>();
const storageKey = (workspaceId: string) => `till-credit-intent:${workspaceId}`;
const memoryKey = (workspaceId: string, billId: string) => JSON.stringify([workspaceId, billId]);

const isStored = (value: unknown): value is CreditIntent => {
  const v = value as CreditIntent | null;
  return typeof v === 'object' && v !== null && [v.billId, v.createKey, v.postKey, v.draftId].every((x) => typeof x === 'string' && x !== '');
};

function stored(workspaceId: string): CreditIntent[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(storageKey(workspaceId)) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter(isStored) : [];
  } catch {
    // No storage, or a value this code did not write: the memory of the page is what there is.
    return [];
  }
}

function store(workspaceId: string, all: CreditIntent[]): void {
  try {
    if (all.length === 0) window.localStorage.removeItem(storageKey(workspaceId));
    else window.localStorage.setItem(storageKey(workspaceId), JSON.stringify(all));
  } catch {
    // The memory carries it for this page.
  }
}

/** The credit note still on its way for this bill, or null. */
export function heldCredit(workspaceId: string, billId: string): CreditIntent | null {
  return stored(workspaceId).find((h) => h.billId === billId) ?? memory.get(memoryKey(workspaceId, billId)) ?? null;
}

/** Called BEFORE a request goes out, so a crash over its answer leaves the trace. */
export function holdCredit(workspaceId: string, intent: CreditIntent): void {
  memory.set(memoryKey(workspaceId, intent.billId), intent);
  if (intent.draftId === null) return;
  const { input: _typed, unanswered: _unanswered, ...ids } = intent;
  // Another tab's note on the same bill keeps its place: each one is settled by itself.
  store(workspaceId, [...stored(workspaceId).filter((h) => h.createKey !== intent.createKey), ids]);
}

/** Its outcome is known: its own keys go. One of another tab on the same bill stays held. */
export function forgetCredit(workspaceId: string, intent: CreditIntent): void {
  const key = memoryKey(workspaceId, intent.billId);
  if (memory.get(key)?.createKey === intent.createKey) memory.delete(key);
  store(workspaceId, stored(workspaceId).filter((h) => h.createKey !== intent.createKey));
}
