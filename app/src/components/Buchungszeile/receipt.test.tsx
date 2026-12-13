/**
 * D271 (owner's pick B, 12.12.2026): the receipt column's two marks. A solid clip with the number (attached receipts
 * plus the files the pending Vorschlag attaches), a dashed clip without one (missing, or a fitting receipt found), or
 * no mark. Every name and id here is invented.
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';

import { I18nProvider } from '../../i18n';
import { attachIdsOf, receiptMissing, receiptStateOf } from './receipt';
import { ReceiptMark } from './ReceiptMark';

const wrap = (node: ReactNode) => render(<I18nProvider>{node}</I18nProvider>);

describe('attachIdsOf: the files a Vorschlag attaches on confirming', () => {
  it('reads payload.attach, unique, in order, and nothing from a payload without it', () => {
    expect(attachIdsOf({ attach: [{ fileId: 'file_a' }, { fileId: 'file_b' }, { fileId: 'file_a' }, { other: 1 }, null] })).toEqual(['file_a', 'file_b']);
    expect(attachIdsOf({ bankTxnId: 'btx_1' })).toEqual([]);
    expect(attachIdsOf(undefined)).toEqual([]);
  });
});

describe('receiptStateOf: one mark per line', () => {
  it('has: attached plus coming, before any candidate', () => {
    expect(receiptStateOf({ attached: 1, coming: 2, candidates: 3, missing: true })).toEqual({ kind: 'has', attached: 1, coming: 2 });
  });
  it('candidate, then missing, then none', () => {
    expect(receiptStateOf({ attached: 0, coming: 0, candidates: 1, missing: true })).toEqual({ kind: 'candidate', found: 1 });
    expect(receiptStateOf({ attached: 0, coming: 0, candidates: 0, missing: true })).toEqual({ kind: 'missing' });
    expect(receiptStateOf({ attached: 0, coming: 0, candidates: 0, missing: false })).toEqual({ kind: 'none' });
  });
});

describe('receiptMissing: the dashed clip on a line with nothing attached', () => {
  it('a booked line: the engine\'s needsReceipt, either way', () => {
    expect(receiptMissing({ state: 'booked', needsReceipt: true, needsYou: false, amountMinor: -4870 })).toBe(true);
    expect(receiptMissing({ state: 'booked', needsReceipt: false, needsYou: true, amountMinor: -4870 })).toBe(false);
  });
  it('an open outflow in «Brauchen dich»: missing', () => {
    expect(receiptMissing({ state: 'open', needsReceipt: false, needsYou: true, amountMinor: -4870 })).toBe(true);
  });
  it('an open inflow in «Brauchen dich»: no mark', () => {
    expect(receiptMissing({ state: 'open', needsReceipt: false, needsYou: true, amountMinor: 120000 })).toBe(false);
  });
  it('an open outflow that is «Bereit»: no mark', () => {
    expect(receiptMissing({ state: 'open', needsReceipt: false, needsYou: false, amountMinor: -4870 })).toBe(false);
  });
  it('an open line the engine itself flags keeps the mark', () => {
    expect(receiptMissing({ state: 'open', needsReceipt: true, needsYou: false, amountMinor: -4870 })).toBe(true);
  });
  it('an open line without an amount: no mark', () => {
    expect(receiptMissing({ state: 'open', needsReceipt: false, needsYou: true, amountMinor: null })).toBe(false);
  });
});

describe('ReceiptMark', () => {
  it('attached: the number beside the clip, its words, and a click opens the preview', () => {
    wrap(<ReceiptMark state={{ kind: 'has', attached: 2, coming: 0 }} peek={() => <p>Vorschau Muster AG</p>} />);
    const mark = screen.getByRole('button', { name: '2 Belege angehängt. Klick: ansehen' });
    expect(mark.textContent).toContain('2');
    expect(screen.queryByText('Vorschau Muster AG')).toBeNull();
    fireEvent.click(mark);
    expect(mark.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Vorschau Muster AG')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByText('Vorschau Muster AG')).toBeNull();
  });

  it('coming with the Vorschlag: the singular words name confirming', () => {
    wrap(<ReceiptMark state={{ kind: 'has', attached: 0, coming: 1 }} />);
    expect(screen.getByRole('button', { name: '1 Beleg, wird beim Bestätigen angehängt. Klick: ansehen' })).toBeTruthy();
  });

  it('missing: a dashed clip without a number, a click starts the attach', () => {
    const onAttach = vi.fn();
    wrap(<ReceiptMark state={{ kind: 'missing' }} onAttach={onAttach} />);
    const mark = screen.getByRole('button', { name: 'Kein Beleg. Klick: anhängen' });
    expect(mark.textContent).toBe('');
    fireEvent.click(mark);
    expect(onAttach).toHaveBeenCalledTimes(1);
  });

  it('missing without the right to attach: the mark only, no button', () => {
    wrap(<ReceiptMark state={{ kind: 'missing' }} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByRole('img', { name: 'Kein Beleg. Klick: anhängen' })).toBeTruthy();
  });

  it('candidate: the preview carries «Anhängen»', () => {
    const onAssign = vi.fn();
    wrap(<ReceiptMark state={{ kind: 'candidate', found: 1 }} onAssignCandidate={onAssign} />);
    fireEvent.click(screen.getByRole('button', { name: 'Kein Beleg angehängt, 1 passender gefunden. Klick: prüfen' }));
    fireEvent.click(screen.getByRole('button', { name: 'Anhängen' }));
    expect(onAssign).toHaveBeenCalledTimes(1);
  });

  it('none: no mark at all', () => {
    const { container } = wrap(<ReceiptMark state={{ kind: 'none' }} />);
    expect(container.querySelector('[data-receipt]')).toBeNull();
  });
});
