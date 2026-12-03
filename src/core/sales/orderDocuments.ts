/**
 * D235 W2 (US-D03.30, rows ord-pdf and ord-send): the Auftragsbestätigung of a D03 order.
 *
 * `sales_order_render` renders the order through the G05 kind `order_confirmation` (its footer text and language;
 * without a template of its own, the shipped layout). The paper is titled "Auftragsbestätigung", never "Rechnung",
 * and its totals are `orderTotalsOf`, the one line computation (`outputLineVat`) the invoice's issue posts, so the
 * confirmation and the invoice of all of the order can never disagree by a Rappen. No second VAT computation lives
 * here.
 *
 * FILED ONCE, NEVER RE-RENDERED (MWSTG Art. 70, OR 958f). A confirmed order's paper is filed in E00 on the order
 * (`entity_kind:'sales_order'`) with OR 958f retention off the order date. The order carries the hash of what was
 * filed: a render of the same content returns the filed paper unchanged, whatever template is the default by then;
 * a render after an edit (US-D03.20) files a NEW version and the old one stays linked. A draft order renders a
 * preview and files nothing. Nothing here posts.
 *
 * `sales_order_send` rides Verkauf's send: the same P8 confirmation dial (`posting.autoIssue`), the same recipient
 * rule (the explicit address, else the contact's), the same relay port and the same refusals
 * (`needs_confirmation`, `needs_customer_email`, `needs_email_config`, `needs_email_transport`,
 * `email_send_failed`), each logged as a G05 dispatch row like the invoice's.
 */

import { readSendAttempt, sendWithAttempt } from './sendAttempt.js';
import { createHash } from 'node:crypto';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { readOrder, readLines, orderTotalsOf, SalesOrderAbort } from './salesOrders.js';
import { orderParties } from './deliveryNotes.js';
import { buildMinimalPdf, pdfEscape, autoSendEnabled, configuredRelayMode } from './invoice.js';
import { customerLocale, defaultTemplateFor, swissDate } from './orderTexts.js';
import type { OrderLocale } from './orderTexts.js';
import { uploadFile, linkFile, setFileRetention, listLinkedFiles, getFileContent } from '../files/index.js';
import { statutoryRetentionUntil } from '../files/retention.js';
import { recordDispatch } from '../customization/dispatch.js';
import { getSetting } from '../settings/index.js';

interface ConfirmationWords {
  title: string;
  sender: string;
  recipient: string;
  orderDate: string;
  expectedOn: string;
  customerReference: string;
  deliveryAddress: string;
  quantity: string;
  item: string;
  unitPrice: string;
  amount: string;
  net: string;
  vat: string;
  total: string;
  draft: string;
  /** D235 W4 (US-D03.30, ord-proforma): the Proforma's title, never just "Rechnung". */
  proforma: string;
}

const WORDS: Readonly<Record<OrderLocale, ConfirmationWords>> = {
  'de-CH': {
    title: 'Auftragsbestätigung',
    proforma: 'Proformarechnung, keine Rechnung',
    sender: 'Absender',
    recipient: 'Empfänger',
    orderDate: 'Auftragsdatum',
    expectedOn: 'Liefertermin',
    customerReference: 'Ihre Bestellnummer',
    deliveryAddress: 'Lieferadresse',
    quantity: 'Menge',
    item: 'Artikel',
    unitPrice: 'Preis',
    amount: 'Betrag',
    net: 'Total netto',
    vat: 'MWST',
    total: 'Total',
    draft: 'Entwurf',
  },
  'fr-CH': {
    title: 'Confirmation de commande',
    proforma: 'Facture pro forma, pas une facture',
    sender: 'Expéditeur',
    recipient: 'Destinataire',
    orderDate: 'Date de commande',
    expectedOn: 'Date de livraison prévue',
    customerReference: 'Votre numéro de commande',
    deliveryAddress: 'Adresse de livraison',
    quantity: 'Quantité',
    item: 'Article',
    unitPrice: 'Prix',
    amount: 'Montant',
    net: 'Total net',
    vat: 'TVA',
    total: 'Total',
    draft: 'Projet',
  },
  'it-CH': {
    title: "Conferma d'ordine",
    proforma: 'Fattura proforma, non una fattura',
    sender: 'Mittente',
    recipient: 'Destinatario',
    orderDate: "Data dell'ordine",
    expectedOn: 'Data di consegna prevista',
    customerReference: "Il vostro numero d'ordine",
    deliveryAddress: 'Indirizzo di consegna',
    quantity: 'Quantità',
    item: 'Articolo',
    unitPrice: 'Prezzo',
    amount: 'Importo',
    net: 'Totale netto',
    vat: 'IVA',
    total: 'Totale',
    draft: 'Bozza',
  },
  en: {
    title: 'Order confirmation',
    proforma: 'Pro forma invoice, not an invoice',
    sender: 'Sender',
    recipient: 'Recipient',
    orderDate: 'Order date',
    expectedOn: 'Expected delivery',
    customerReference: 'Your order number',
    deliveryAddress: 'Delivery address',
    quantity: 'Quantity',
    item: 'Item',
    unitPrice: 'Price',
    amount: 'Amount',
    net: 'Net total',
    vat: 'VAT',
    total: 'Total',
    draft: 'Draft',
  },
};

/** Rappen as `1'234.50` (the Swiss thousands mark), with the sign kept. */
function money(minor: number): string {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, "'");
  return `${sign}${whole}.${String(abs % 100).padStart(2, '0')}`;
}

interface Rendered {
  orderId: string;
  number: string;
  status: string;
  locale: OrderLocale;
  /** The paper's content without the template's footer: what the filed hash covers. */
  body: string[];
  footer: readonly string[];
  totals: { netMinor: number; taxMinor: number; grossMinor: number };
  orderDate: string;
  contactId: string | null;
}

function renderBody(ctx: WorkspaceContext, orderId: unknown, kind: 'order_confirmation' | 'proforma' = 'order_confirmation'): Result | Rendered {
  const order = readOrder(ctx, orderId);
  if (order === undefined) return err('not_found', { salesOrderId: orderId });
  if (order.status === 'cancelled') return err('invalid_transition', { salesOrderId: order.id, status: order.status, reason: 'a cancelled order has no Auftragsbestätigung' });
  const lines = readLines(ctx, order.id);
  const totals = orderTotalsOf(ctx, order, lines);
  if (totals === null) return err('totals_unavailable', { salesOrderId: order.id, reason: 'the debtor or a revenue account is missing from the chart, so the VAT cannot be computed as the invoice would' });
  const locale = customerLocale(ctx, order.contact_id, kind);
  const proforma = kind === 'proforma';
  const w = WORDS[locale];
  const parties = orderParties(ctx, order.contact_id);
  const item = ctx.store.db.prepare('SELECT name, unit FROM item WHERE workspace_id = ? AND id = ?');
  const address = typeof order.delivery_address === 'string' ? order.delivery_address.split(/\r?\n/).map((p) => p.trim()).filter((p) => p.length > 0).join(', ') : '';
  const cur = order.currency;
  const body = [
    `${proforma ? w.proforma : w.title} ${order.number}${order.status === 'draft' ? ` (${w.draft})` : ''}`,
    `${w.sender}: ${parties.sender}`,
    `${w.recipient}: ${[parties.recipientName, parties.recipientAddress].filter((p) => p.length > 0).join(', ')}`,
    ...(address !== '' ? [`${w.deliveryAddress}: ${address}`] : []),
    `${w.orderDate}: ${swissDate(order.order_date)}`,
    ...(typeof order.customer_reference === 'string' && order.customer_reference !== '' ? [`${w.customerReference}: ${order.customer_reference}`] : []),
    ...(typeof order.expected_on === 'string' && order.expected_on !== '' ? [`${w.expectedOn}: ${swissDate(order.expected_on)}`] : []),
    ...(typeof order.intro === 'string' && order.intro !== '' ? ['', order.intro] : []),
    '',
    [w.quantity, w.item, w.unitPrice, w.amount].join(' | '),
    ...lines.map((l) => {
      const row = typeof l.item_id === 'string' ? (item.get(ctx.workspaceId, l.item_id) as { name: string; unit: string | null } | undefined) : undefined;
      const qty = [(l.qty / 1000).toString(), row?.unit ?? ''].filter((p) => p.length > 0).join(' ');
      return [qty, l.description ?? row?.name ?? '', `${cur} ${money(l.unit_price_rappen)}`, `${cur} ${money(Math.round((l.qty * l.unit_price_rappen) / 1000))}`].join(' | ');
    }),
    '',
    `${w.net}: ${cur} ${money(totals.netMinor)}`,
    // D235 W4 (US-D03.30, ord-proforma): a Proforma shows NO VAT amount and no total with VAT. VAT shown on a paper
    // is owed (MWSTG Art. 27 Abs. 2), and a Proforma is not an invoice: the net total is its last figure.
    ...(proforma
      ? []
      : [
          ...totals.byCode.filter((c) => c.taxMinor !== 0).map((c) => `${w.vat} ${c.taxCode ?? ''} (${cur} ${money(c.netMinor)}): ${cur} ${money(c.taxMinor)}`),
          `${w.total}: ${cur} ${money(totals.grossMinor)}`,
        ]),
    ...(typeof order.outro === 'string' && order.outro !== '' ? ['', order.outro] : []),
  ];
  const tpl = defaultTemplateFor(ctx, kind, order.contact_id);
  return {
    orderId: order.id,
    number: order.number,
    status: order.status,
    locale,
    body,
    footer: tpl.footerLines,
    totals: { netMinor: totals.netMinor, taxMinor: totals.taxMinor, grossMinor: totals.grossMinor },
    orderDate: order.order_date,
    contactId: order.contact_id,
  };
}

function pdfOf(r: Rendered): string {
  const all = [...r.body, ...(r.footer.length > 0 ? ['', ...r.footer] : [])];
  const content = all.map((line, i) => `BT /F1 11 Tf 50 ${790 - i * 16} Td (${pdfEscape(line)}) Tj ET`).join('\n');
  return Buffer.from(buildMinimalPdf(content, null), 'latin1').toString('base64');
}

function hashOf(r: Rendered): string {
  return createHash('sha256').update(JSON.stringify(r.body)).digest('hex');
}

function isRendered(v: Result | Rendered): v is Rendered {
  return (v as Rendered).body !== undefined;
}

interface Filed {
  artifactDocumentId: string;
  newVersion: boolean;
  base64: string | null;
}

/** File the paper once per content: the same content returns the filed version, a changed one files a new one. */
function fileOnce(ctx: WorkspaceContext, r: Rendered): Filed {
  const hash = hashOf(r);
  const stored = ctx.store.db
    .prepare('SELECT confirmation_file_id AS fileId, confirmation_hash AS hash FROM sales_order WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, r.orderId) as { fileId: string | null; hash: string | null } | undefined;
  if (stored?.fileId != null && stored.hash === hash) return { artifactDocumentId: stored.fileId, newVersion: false, base64: null };
  const base64 = pdfOf(r);
  const uploaded = uploadFile(ctx, {
    title: `${WORDS[r.locale].title} ${r.number}`,
    filename: `${r.number}-AB.pdf`,
    mime: 'application/pdf',
    contentBase64: base64,
  });
  if (!uploaded.ok) throw new SalesOrderAbort(uploaded);
  const fileId = (uploaded as unknown as { file: { id: string } }).file.id;
  // `entityId` before `entityKind`: an E00 link, not an audit emission (the deliveryNotes.ts note).
  const linked = linkFile(ctx, { fileId, entityId: r.orderId, entityKind: 'sales_order' });
  if (!linked.ok) throw new SalesOrderAbort(linked);
  const retention = setFileRetention(ctx, { fileId, retentionUntil: statutoryRetentionUntil(ctx, r.orderDate) });
  if (!retention.ok) throw new SalesOrderAbort(retention);
  ctx.store.db
    .prepare('UPDATE sales_order SET confirmation_file_id = ?, confirmation_hash = ? WHERE workspace_id = ? AND id = ?')
    .run(fileId, hash, ctx.workspaceId, r.orderId);
  return { artifactDocumentId: fileId, newVersion: true, base64 };
}

function versionsOf(ctx: WorkspaceContext, orderId: string): number {
  const linked = listLinkedFiles(ctx, { entityId: orderId, entityKind: 'sales_order' });
  if (!linked.ok) return 0;
  return (linked as unknown as { files: { mime: string }[] }).files.filter((f) => f.mime === 'application/pdf').length;
}

/**
 * `sales_order_render` (US-D03.30): the Auftragsbestätigung. A draft order answers a preview (`filed: false`, the
 * PDF inline) and writes nothing; a confirmed or later order is filed once per content (`newVersion` says whether
 * this call filed one). Read the filed PDF through E00 (`files_get_content`).
 */
export function renderSalesOrder(ctx: WorkspaceContext, input: { salesOrderId?: string; idempotencyKey?: string; kind?: unknown }): Result {
  if (typeof input.salesOrderId !== 'string' || input.salesOrderId.length === 0) return err('invalid_input', { field: 'salesOrderId' });
  if (input.kind !== undefined && input.kind !== 'order_confirmation' && input.kind !== 'proforma') {
    return err('invalid_input', { field: 'kind', reason: 'order_confirmation or proforma' });
  }
  if (input.kind === 'proforma') return renderProforma(ctx, input.salesOrderId);
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'sales_order_render');
    if (replay !== undefined) return replay;
  }
  const r = renderBody(ctx, input.salesOrderId);
  if (!isRendered(r)) return r;
  if (r.status === 'draft') {
    return ok({ salesOrder: { id: r.orderId, number: r.number }, filed: false, preview: { base64: pdfOf(r), mime: 'application/pdf' }, totals: r.totals, locale: r.locale });
  }
  const run = (): Result => {
    const filed = fileOnce(ctx, r);
    return ok({
      salesOrder: { id: r.orderId, number: r.number },
      filed: true,
      artifactDocumentId: filed.artifactDocumentId,
      newVersion: filed.newVersion,
      versions: versionsOf(ctx, r.orderId),
      totals: r.totals,
      locale: r.locale,
    });
  };
  try {
    if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
      return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'sales_order_render', run);
    }
    return ctx.store.tx(run);
  } catch (e) {
    if (e instanceof SalesOrderAbort) return e.result;
    throw e;
  }
}

/** D235 W4 (US-D03.30, ord-proforma): the workspace key that offers the Proforma (`off` default, `on`). */
export const PROFORMA_SETTING = 'sales_orders.proforma';

/**
 * D235 W4 (US-D03.30, ord-proforma): the Proformarechnung of an order, under `sales_orders.proforma = on` (else
 * refused `invalid_state`, reason `proforma_off`). Titled "Proformarechnung, keine Rechnung", the lines at their
 * net prices and the net total, NO VAT amount (MWSTG Art. 27 Abs. 2). It answers the PDF and FILES NOTHING: a
 * Proforma is not an invoice, posts nothing and claims no tax, and the Auftragsbestätigung stays the filed paper of
 * the order. A cancelled order is refused `invalid_transition`, as the confirmation.
 */
function renderProforma(ctx: WorkspaceContext, orderId: string): Result {
  if (getSetting<string>(ctx, PROFORMA_SETTING) !== 'on') return err('invalid_state', { reason: 'proforma_off', setting: PROFORMA_SETTING });
  const r = renderBody(ctx, orderId, 'proforma');
  if (!isRendered(r)) return r;
  return ok({
    salesOrder: { id: r.orderId, number: r.number },
    kind: 'proforma',
    filed: false,
    preview: { base64: pdfOf(r), mime: 'application/pdf' },
    totals: { netMinor: r.totals.netMinor },
    locale: r.locale,
  });
}

/**
 * `sales_order_send` (US-D03.30): mail the Auftragsbestätigung through Verkauf's send. A draft order is refused
 * `invalid_transition` (confirm it first: a draft is a preview only). Every guard runs before the transport, the
 * transport runs outside any transaction, and only a transport that said ok writes `sent`: the address it left
 * for and when, a `sent` dispatch row, and `sentOrderId` (the event `sales_order.sent`). A retry under the same
 * key replays the first result and transmits nothing.
 */
export function sendSalesOrder(
  ctx: WorkspaceContext,
  input: { salesOrderId?: string; email?: string; confirmed?: boolean; idempotencyKey?: string },
): Result {
  if (typeof input.salesOrderId !== 'string' || input.salesOrderId.length === 0) return err('invalid_input', { field: 'salesOrderId', transmitted: false });
  const scopedKey = typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? JSON.stringify([input.salesOrderId, input.idempotencyKey]) : undefined;
  if (scopedKey !== undefined) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'sales_order_send');
    if (replay !== undefined) return replay;
  }
  // D235 critic m1: a prior attempt under this key reached the transport and its outcome is unknown; never retried.
  const priorAttempt = scopedKey === undefined ? undefined : readSendAttempt(ctx, 'sales_order_send', scopedKey);
  if (priorAttempt?.phase === 'dispatching') {
    return err('send_outcome_unknown', {
      salesOrderId: input.salesOrderId,
      transmitted: null,
      email: priorAttempt.to,
      reason: 'a prior attempt reached the transport and its outcome is unknown; resolve it by hand',
    });
  }
  // The order's identity, read without the render: a mail that already left records against it whatever the order's
  // state is now (D235 re-critic MINOR 2, cancelled or not).
  const order = readOrder(ctx, input.salesOrderId);
  if (order === undefined) return err('not_found', { salesOrderId: input.salesOrderId, transmitted: false });
  const r0 = { orderId: order.id, number: order.number, contactId: order.contact_id, locale: customerLocale(ctx, order.contact_id, 'order_confirmation') };
  const subject = `${WORDS[r0.locale].title} ${r0.number}`;
  const log = (outcome: string, recipient: string | null, degradeReason?: string): void =>
    recordDispatch(ctx, {
      // The log's `document_id` is a foreign key to A10's `document`, which an order is not: the row names the order
      // by its number in the subject, and `contactId` ties it to the customer.
      documentKind: 'order_confirmation',
      contactId: r0.contactId,
      recipientEmail: recipient,
      channel: 'smtp',
      locale: r0.locale,
      subjectResolved: subject,
      bodyResolved: '',
      defaulted: true,
      outcome,
      ...(degradeReason !== undefined ? { degradeReason } : {}),
    });
  // The send's own records, in one unit with its memoised result: what was sent, to whom, and the log row.
  const land = (to: string, artifactDocumentId: string): Result => {
    const record = (): Result => {
      ctx.store.db
        .prepare('UPDATE sales_order SET confirmation_sent_at = ?, confirmation_sent_to = ? WHERE workspace_id = ? AND id = ?')
        .run(ctx.clock.now(), to, ctx.workspaceId, r0.orderId);
      log('sent', to);
      return ok({ salesOrder: { id: r0.orderId, number: r0.number }, transmitted: true, sentTo: to, artifactDocumentId, sentOrderId: r0.orderId });
    };
    if (scopedKey !== undefined) return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'sales_order_send', record);
    return ctx.store.tx(record);
  };
  // D235 re-critic MINOR 2: the mail left under this key but its records did not land. Land them, mail nothing,
  // BEFORE every guard about sending or the order's state (the send_invoice reconciliation): the guards judge a send,
  // this one is done.
  if (priorAttempt?.phase === 'transmitted' && priorAttempt.artifactDocumentId !== undefined) return land(priorAttempt.to, priorAttempt.artifactDocumentId);
  const r = renderBody(ctx, input.salesOrderId);
  if (!isRendered(r)) return { ...r, transmitted: false };
  if (r.status === 'draft') return err('invalid_transition', { salesOrderId: r.orderId, status: r.status, reason: 'confirm the order before sending its Auftragsbestätigung', transmitted: false });
  if (!autoSendEnabled(ctx) && input.confirmed !== true) {
    return err('needs_confirmation', { salesOrderId: r.orderId, transmitted: false, reason: 'outbound_send_requires_confirmation' });
  }
  let email = typeof input.email === 'string' && input.email.trim() !== '' ? input.email.trim() : null;
  if (email === null && r.contactId !== null) {
    const contact = ctx.store.db.prepare('SELECT email FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, r.contactId) as
      | { email: string | null }
      | undefined;
    email = typeof contact?.email === 'string' && contact.email.length > 0 ? contact.email : null;
  }
  if (email === null) {
    log('degraded', null, 'needs_customer_email');
    return err('needs_customer_email', { salesOrderId: r.orderId, transmitted: false });
  }
  const relay = ctx.emailRelay;
  if (relay === undefined) {
    const configured = configuredRelayMode(ctx);
    log('degraded', email, configured === null ? 'needs_email_config' : 'needs_email_transport');
    return configured === null
      ? err('needs_email_config', { salesOrderId: r.orderId, email, transmitted: false })
      : err('needs_email_transport', { salesOrderId: r.orderId, email, transmitted: false, configured });
  }

  // File (or find) the version that leaves, BEFORE the transport, so what the customer gets is what is filed.
  // D235 m1: the filing is the send's own preparation, not the send, so it never marks an approval's act as run
  // (`withoutCommitMark`), as send_invoice's render marks nothing: a death after the dispatching intent and before
  // the transport leaves the Vorschlag PENDING with send_outcome_unknown for a person to check (A10 M18).
  let filed: Filed;
  try {
    filed = ctx.store.withoutCommitMark(() => ctx.store.tx(() => fileOnce(ctx, r)));
  } catch (e) {
    if (e instanceof SalesOrderAbort) return { ...e.result, transmitted: false };
    throw e;
  }
  // What leaves is EXACTLY what is filed: a freshly filed version carries the bytes it was filed with, a reused one
  // is read back from E00, never re-rendered (a later template must not reach the customer unfiled).
  let pdfBase64 = filed.base64;
  if (pdfBase64 === null) {
    const stored = getFileContent(ctx, { fileId: filed.artifactDocumentId });
    const b64 = stored.ok ? (stored as unknown as { contentBase64?: unknown }).contentBase64 : undefined;
    if (typeof b64 !== 'string') return err('not_found', { salesOrderId: r.orderId, artifactDocumentId: filed.artifactDocumentId, reason: 'the filed Auftragsbestätigung could not be read', transmitted: false });
    pdfBase64 = b64;
  }
  const to = email;
  // D235 critic m1: the intent is committed before the transport (the send_invoice pattern).
  const sent = sendWithAttempt(ctx, 'sales_order_send', scopedKey, to, () => relay.send({ to, subject, pdfBase64 }), filed.artifactDocumentId);
  if (!sent.ok) {
    log('failed', to, sent.reason);
    return err('email_send_failed', { salesOrderId: r.orderId, transmitted: false, reason: sent.reason });
  }
  return land(to, filed.artifactDocumentId);
}
