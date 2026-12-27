/**
 * «Nachträge» (US-A10.34): what was put right on an invoice or credit note after it was issued, as dated lines, and one
 * more. The paper beside it stays as it was issued. Read by everyone who reads the document; written only while
 * `documents.edit_after_issue` is on.
 */
import { useId, useRef, useState, type FormEvent } from 'react';

import { useSetting } from '../../../lib/useSetting';
import { Select } from '../../../components/Select';
import { VOCABULARY } from '../../../components/icons';
import { formatDate, useT } from '../../../i18n';
import { CAP, useCan } from '../../../lib/capabilities';
import { isErr, type Err } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import { idemKey } from '../model';
import { AFTER_ISSUE_FIELDS, type AfterIssueField, type DraftView, type PageDocument } from './draftTypes';
import { GrowText } from './parts';
import { refusalWords } from './refusal';
import type { Toasts } from './Toast';

const PlusGlyph = VOCABULARY.add.glyph;

export function AfterIssue({ workspaceId, doc, said, toasts, onChanged }: { workspaceId: string; doc: PageDocument; said: DraftView['afterIssue']; toasts: Toasts; onChanged: () => Promise<void> }) {
  const t = useT();
  const client = useClient();
  const id = useId();
  const on = useSetting(workspaceId, 'documents.edit_after_issue') === 'on';
  const mayWrite = useCan(CAP.issue) && on && doc.status !== 'cancelled';
  const [form, setForm] = useState<{ field: AfterIssueField; text: string } | null>(null);
  const [out, setOut] = useState(false);
  const [error, setError] = useState<Err | null>(null);
  // An answer that was lost is asked for again under the same key.
  const sent = useRef({ what: '', key: '' });
  const again = useRef<HTMLButtonElement | null>(null);

  const changes = said?.changes ?? [];
  // The list as the page picked on 24.12.2026 draws it: a correction that was taken back is no line. The engine keeps both
  // steps (the trail of the document says every one); here a step that puts back what stood before goes with the one it undoes.
  const shown: typeof changes = [];
  for (const c of changes) {
    const at = shown.findLastIndex((x) => x.field === c.field);
    if (at >= 0 && (shown[at]?.from ?? '') === (c.to ?? '')) shown.splice(at, 1);
    else shown.push(c);
  }
  if (!['invoice', 'credit_note'].includes(doc.type) || (!mayWrite && shown.length === 0)) return null;
  const now = (field: AfterIssueField) => (field === 'notes' ? doc.notes : doc[field]) ?? '';
  const word = (field: AfterIssueField) => t(`beleg.after.word.${field}`);

  const send = async (field: AfterIssueField, text: string) => {
    const what = JSON.stringify([doc.id, field, text, changes.length]);
    if (sent.current.what !== what) sent.current = { what, key: idemKey('doc-after-issue') };
    const { body } = await client.call('issued_document_edit', { workspaceId, documentId: doc.id, fields: { [field]: text.trim() === '' ? null : text }, idempotencyKey: sent.current.key });
    if (isErr(body)) return body;
    await onChanged();
    return null;
  };
  /** Takes back only its own word: one that somebody put right since stays, and the page shows it. */
  const takeBack = async (field: AfterIssueField, mine: string, was: string) => {
    const { body } = await client.call('get_document', { workspaceId, documentId: doc.id });
    if (isErr(body)) return toasts.show({ text: refusalWords(t, body) });
    const there = body.document as PageDocument;
    if (((field === 'notes' ? there.notes : there[field]) ?? '').trim() !== mine.trim()) {
      await onChanged();
      return toasts.show({ text: t('beleg.after.moved', { word: word(field) }) });
    }
    const no = await send(field, was);
    if (no !== null) toasts.show({ text: refusalWords(t, no) });
  };
  const store = async (e: FormEvent) => {
    e.preventDefault();
    if (form === null || out || form.text === now(form.field)) return;
    const was = now(form.field);
    setOut(true);
    setError(null);
    const refused = await send(form.field, form.text);
    setOut(false);
    if (refused !== null) return setError(refused);
    const { field } = form;
    setForm(null);
    requestAnimationFrame(() => again.current?.focus());
    // Taken back, the word is put right once more in the books; the list then shows neither step.
    toasts.show({ text: t('beleg.after.done', { word: word(field) }), acts: [{ label: t('beleg.undo'), run: () => void takeBack(field, form.text, was) }] });
  };
  const close = () => {
    setForm(null);
    setError(null);
  };
  return (
    <section className="beleg-card beleg-after" aria-label={t('beleg.after.title')}>
      <table>
        <thead>
          <tr>
            <th scope="col">{t('beleg.after.one')}</th>
            <th scope="col">{t('beleg.after.issued')}</th>
            <th scope="col">{t('beleg.after.today')}</th>
            <th scope="col">{t('beleg.after.on')}</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((c, i) => (
            <tr key={i}>
              <td>{word(c.field)}</td>
              <td>{c.from ?? '–'}</td>
              <td>{c.to ?? '–'}</td>
              <td className="t-num">{formatDate(c.on)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {mayWrite && form === null && (
        <button ref={again} type="button" className="beleg-gb" onClick={() => setForm({ field: 'reference', text: now('reference') })}>
          <PlusGlyph size={16} /> {t('beleg.after.one')}
        </button>
      )}
      {mayWrite && form !== null && (
        <form
          onSubmit={(e) => void store(e)}
          onKeyDown={(e) => {
            if (e.key !== 'Escape' || e.defaultPrevented) return;
            e.preventDefault();
            close();
            requestAnimationFrame(() => again.current?.focus());
          }}
        >
          <div className="beleg-fl is-word">
            <span>{t('beleg.after.which')}</span>
            <Select
              ariaLabel={t('beleg.after.which')}
              value={form.field}
              options={AFTER_ISSUE_FIELDS.map((f) => ({ value: f, label: word(f) }))}
              onChange={(f) => {
                setForm({ field: f as AfterIssueField, text: now(f as AfterIssueField) });
                setError(null);
              }}
            />
          </div>
          <label className="beleg-fl is-text">
            <span>{t('beleg.after.today')}</span>
            {form.field === 'notes' ? (
              // A note has lines: a field of one line would lose them.
              <GrowText className="beleg-text" value={form.text} onText={(text) => setForm({ ...form, text })} fold={false} open onOpen={() => undefined} aria-describedby={error === null ? undefined : id} />
            ) : (
              <input className="beleg-f" value={form.text} onChange={(e) => setForm({ ...form, text: e.target.value })} aria-describedby={error === null ? undefined : id} />
            )}
          </label>
          <button type="submit" className="btn beleg-ink" disabled={out || form.text === now(form.field)}>
            {t('beleg.after.store')}
          </button>
          {error !== null && (
            <p id={id} className="beleg-bad" role="alert">
              {refusalWords(t, error)}
            </p>
          )}
        </form>
      )}
    </section>
  );
}
