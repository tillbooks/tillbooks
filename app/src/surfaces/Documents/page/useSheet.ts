/**
 * The paper of the document at the version on screen (`document_sheet`): the pages the Studio draws, and the one place
 * the page reads its totals from. A draft's own record holds no VAT; the paper does, computed by the engine as the
 * issue will book it, so Netto, MWST per rate and Total on screen are the figures on the paper.
 */
import { useCallback, useEffect, useState } from 'react';

import { isErr, type Err } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import { pauseBefore } from './draftStore';
import type { EngineWarning } from './draftTypes';
import { readAmount } from './figures';

export interface SheetText {
  op: 'text';
  x: number;
  y: number;
  size: number;
  bold: boolean;
  gray: number;
  text: string;
  width: number;
  ref?: { kind: string; id?: string; field?: string };
}
export interface SheetRule {
  op: 'rule';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  thickness: number;
  gray: number;
}
/** The logo of the template: the paper names the file, `useLogo` reads it. */
export interface SheetImage {
  op: 'image';
  x: number;
  y: number;
  width: number;
  height: number;
  fileId: string;
}
export type SheetOp =
  | SheetText
  | SheetRule
  | SheetImage
  | { op: 'watermark'; text: string; x: number; y: number; size: number; width: number; angle: number; gray: number }
  | {
      op: 'payment_part';
      x: number;
      y: number;
      width: number;
      height: number;
      texts: SheetText[];
      rules: SheetRule[];
      circles: { x: number; y: number; r: number; thickness: number }[];
      code: { x: number; y: number; size: number; modules: readonly string[] | null; cross: { x: number; y: number; width: number; height: number; dark: boolean }[] };
    };
export interface SheetPage {
  number: number;
  width: number;
  height: number;
  ops: SheetOp[];
}

/** The totals as the paper states them. */
export interface SheetTotals {
  netMinor: number | null;
  vat: { key: string; label: string; minor: number }[];
  totalMinor: number | null;
  optionsMinor: number | null;
  /** The options would cost VAT, and stand without it. */
  optionsNet: boolean;
}

export interface Sheet {
  version: string;
  pages: SheetPage[];
  source: string;
  /** What the paper lacks; the issue answers the same list. */
  warnings: EngineWarning[];
  qrUnavailable: { code: string; detail?: string } | null;
  totals: SheetTotals;
  /** The figure a row of the table prints for itself (a subtotal), by its part. */
  partMinor: Readonly<Record<string, number>>;
  /** The VAT rate printed on each position, by its line: the rate of its own day, not of the code today. */
  rateOf: Readonly<Record<string, string>>;
}

export interface SheetState {
  sheet: Sheet | null;
  error: Err | null;
  /** This person may not read the figures: another case than an answer that did not come. */
  denied: boolean;
  /** The figures stay out although they were asked for again; the page goes on asking. */
  out: boolean;
  /** The paper on screen is not the one asked for (an older version, an earlier day); its figures are shown pale until the new one is here. */
  stale: boolean;
  reload: () => void;
}

export function totalsOf(pages: readonly SheetPage[]): SheetTotals {
  const labels = new Map<string, string[]>();
  const values = new Map<string, number>();
  for (const p of pages) {
    for (const o of p.ops) {
      if (o.op !== 'text' || o.ref?.kind !== 'totals' || o.ref.field === undefined) continue;
      const minor = readAmount(o.text);
      // The label is drawn first and may take two lines; the figure stands at the right edge and is a figure alone.
      if (minor !== null && labels.has(o.ref.field) && !values.has(o.ref.field)) values.set(o.ref.field, minor);
      else labels.set(o.ref.field, [...(labels.get(o.ref.field) ?? []), o.text]);
    }
  }
  return {
    netMinor: values.get('net') ?? null,
    vat: [...values].filter(([k]) => k.startsWith('vat:')).map(([key, minor]) => ({ key, label: (labels.get(key) ?? []).join(' '), minor })),
    totalMinor: values.get('total') ?? null,
    optionsMinor: values.get('options') ?? values.get('options:net') ?? null,
    optionsNet: values.has('options:net'),
  };
}

function partFigures(pages: readonly SheetPage[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of pages) for (const o of p.ops) if (o.op === 'text' && o.ref?.kind === 'part' && o.ref.id !== undefined) {
    const minor = readAmount(o.text);
    if (minor !== null) out[o.ref.id] = minor;
  }
  return out;
}

/** Per position where the paper has a column for it; where every position has one rate, the paper says it once, in the totals. */
function lineRates(pages: readonly SheetPage[], totals: SheetTotals): Record<string, string> {
  const out: Record<string, string> = {};
  const all = totals.vat.length === 1 ? /[\d.]+ ?%/.exec(totals.vat[0]?.label ?? '')?.[0] : undefined;
  let column = false;
  const ids = new Set<string>();
  for (const p of pages) for (const o of p.ops) {
    if (o.op !== 'text' || o.ref?.kind !== 'line' || o.ref.id === undefined) continue;
    ids.add(o.ref.id);
    if (o.ref.field !== 'vat') continue;
    column = true;
    out[o.ref.id] = o.text;
  }
  if (!column && all !== undefined) for (const id of ids) out[id] = all;
  return out;
}

/** The paper is asked again after a lost answer, a little later each time; from the second loss on the page says so. */
const SAID_AFTER = 1;

export function useSheet(workspaceId: string, documentId: string | null, version: string): SheetState {
  const client = useClient();
  const [state, setState] = useState<{ sheet: (Sheet & { of: string }) | null; error: Err | null; out: boolean }>({ sheet: null, error: null, out: false });
  const [again, setAgain] = useState(0);
  // The one name of what is asked for: the document, its version, and how often the page wanted it anew.
  const wanted = `${documentId}#${version}#${again}`;
  useEffect(() => {
    if (documentId === null) return undefined;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lost = 0;
    const ask = async () => {
      timer = null;
      const { body } = await client.call('document_sheet', { workspaceId, documentId });
      // An answer overtaken by a newer version is dropped: its figures are of a document that is no more.
      if (!live) return;
      if (!isErr(body)) {
        const pages = (body.pages as SheetPage[] | undefined) ?? [];
        const totals = totalsOf(pages);
        setState({
          error: null,
          out: false,
          sheet: { of: wanted, version, pages, source: String(body.source ?? ''), warnings: (body.warnings as EngineWarning[] | undefined) ?? [], qrUnavailable: (body.qrUnavailable as Sheet['qrUnavailable'] | undefined) ?? null, totals, partMinor: partFigures(pages), rateOf: lineRates(pages, totals) },
        });
        return;
      }
      const denied = body.error === 'permission_denied';
      setState((s) => ({ ...s, error: body, out: !denied && lost >= SAID_AFTER }));
      if (!denied) timer = setTimeout(() => void ask(), pauseBefore(lost++));
    };
    const now = () => {
      if (timer === null) return;
      clearTimeout(timer);
      void ask();
    };
    void ask();
    window.addEventListener('online', now);
    return () => {
      live = false;
      if (timer !== null) clearTimeout(timer);
      window.removeEventListener('online', now);
    };
  }, [client, workspaceId, documentId, version, wanted]);
  const reload = useCallback(() => setAgain((n) => n + 1), []);
  return { ...state, denied: state.error?.error === 'permission_denied', stale: state.sheet !== null && state.sheet.of !== wanted, reload };
}

/** The picture of a logo as the stored file holds it; null while it is on its way, and for a seat that may not read files. */
export function useLogo(workspaceId: string, fileId: string): string | null {
  const client = useClient();
  const [read, setRead] = useState<{ fileId: string; url: string } | null>(null);
  useEffect(() => {
    let live = true;
    void client.call('files_get_content', { workspaceId, fileId }).then(
      ({ body }) => {
        const base64 = isErr(body) ? undefined : body.contentBase64;
        // The engine draws a PNG or a JPEG, never anything else; a JPEG begins with these letters.
        if (live && typeof base64 === 'string') setRead({ fileId, url: `data:image/${base64.startsWith('/9j/') ? 'jpeg' : 'png'};base64,${base64}` });
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [client, workspaceId, fileId]);
  return read?.fileId === fileId ? read.url : null;
}
