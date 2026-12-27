/**
 * The "Dateien" panel for ANY record: one component, mounted per entity, never a per-entity copy.
 *
 * This is E00's second insertion point and the spec's own DRY requirement: an invoice detail view, a
 * contact drawer and a payment panel all render THIS, parameterised by the OP3 pair, so there is no
 * bespoke attachment UI anywhere in the product. It takes `entityKind` and `entityId` and nothing
 * else, because the engine's `files_list_linked` takes exactly that, and the attach gate's second
 * half (the target kind's own edit right, D62 / F8) is derived from the kind through the engine's
 * own `editCapabilityForKind` rather than passed in beside it (see the prop's doc).
 *
 * MOUNTED FIRST ON A BANK LINE (D142): `/bank`'s line panel shows it for `bank_txn` as the line's
 * "Belege", with the bank words (`title`, `attachLabel`), a drop zone (`dropZone`) and a callback so the
 * inbox recounts the line's receipts (`onChanged`). Every other host still gets the default wording.
 *
 * IT WAS NOT MOUNTED ANYWHERE BEFORE THAT, and that was a deliberate boundary rather than dead code. The entity
 * detail views belong to A10/A11 (`surfaces/Documents/`), C00 (`surfaces/Contacts/`) and A14
 * (`surfaces/Payments/`), and mounting a panel inside another capability's surface is exactly the
 * file-ownership collision the loop's rules exist to prevent. The component and its test are what make
 * the mount a one-line change for whoever owns each of those screens.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { useBookAgain } from '../../components/BookAgain';
import { isErr, type Err } from '../../lib/client';
import { NO_PLACES, type ReceiptPlace } from '../../lib/receipt-places';
import { CAP, editCapabilityForKind, useCapabilities, type EntityKind } from '../../lib/capabilities';
import { useT, formatDate } from '../../i18n';
import { EmptyState, ErrorBanner, Skeleton, refusalText } from '../../components/states';
import { FileDrop } from '../../components/FileDrop';
import { IconButton } from '../../components/IconButton';
import { LockGlyph, MimeGlyph } from './glyphs';
import { downloadContent, formatBytes, mimeKind, parseFiles, readFileAsUpload, type StoredFile } from './model';
// Self-contained styles: a host surface (the bank line panel, D142) mounts this without Files.tsx.
import './Files.css';

export interface LinkedFilesProps {
  workspaceId: string;
  /**
   * An OP3 entity kind, as the shared registry spells it, and the ONLY per-entity fact a host
   * passes. The attach gate needs the target kind's own edit right (D62 / F8: attaching is upload
   * THEN link, so it costs `manage_files` AND that right, a pair no precomputed boolean can carry),
   * and the right is DERIVED in here through `editCapabilityForKind`, the engine's own lookup: a
   * host handing it in beside the kind would be a second source of truth that could disagree with
   * the refusal the engine would give.
   */
  entityKind: EntityKind;
  entityId: string;
  /** Other records whose files count for this one too (a booking's bill): listed here, attaching stays on the record.
   *  null while the host still reads them, so the list never says "none" too early. */
  places?: readonly ReceiptPlace[] | null;
  /** The section's title; defaults to "Dateien". A bank line says "Belege" (D142). */
  title?: string;
  /** The host already heads the panel with the subject: the title stays for a screen reader only. */
  titleHidden?: boolean;
  /** The attach control's label; defaults to "Datei anhängen". */
  attachLabel?: string;
  /** Offer a drop zone under the list instead of the header button (a bank line's paperclip, D142). */
  dropZone?: boolean;
  /** Called after a file was attached, so a host can recount what it shows (the line's receipt count). */
  onChanged?: () => void;
  /** Whether something here waits for the person: a question that is open or queued, or a refusal to read. False on leaving. */
  onWaiting?: (state: LinkedFilesWaiting) => void;
  /** A file that did not get where it was meant to after this record left the screen. Without it nothing is said then. */
  onRefusedAway?: (file: RefusedAway) => void;
}

export interface LinkedFilesWaiting {
  asking: boolean;
  refused: boolean;
}

export interface RefusedAway {
  name: string;
  /** The file is stored and hangs on nothing; false: it was not stored at all. */
  stored: boolean;
  why: Err;
}

/** One question «book it again?»: asked, or waiting for its turn. */
interface FileQuestion {
  ask: () => boolean;
  /** The person let it go unanswered. */
  no: () => void;
  /** The record left the screen with it unanswered. */
  away: () => void;
  /** The answer is on its way: what comes back decides. */
  sent: boolean;
}

export function LinkedFiles({ workspaceId, entityKind, entityId, places = NO_PLACES, title, titleHidden = false, attachLabel, dropZone = false, onChanged, onWaiting, onRefusedAway }: LinkedFilesProps) {
  const t = useT();
  const client = useClient();
  const { can } = useCapabilities();
  // Both halves of the attach flow (F8): `files_upload` needs the filing right, `files_link` the
  // target's own edit right, derived from the kind by the engine's own map. Fail-open while
  // `whoami` is unanswered, like every Studio gate: the engine is the enforcement, this is the
  // courtesy of not offering a control it would refuse.
  const canAttach = can(CAP.manageFiles) && can(editCapabilityForKind(entityKind));
  // F7's ALL-OF, mirrored the way Files.tsx does it: opening a filing's bytes costs `read_master_data`
  // AND `read_file_content`, and offering a Download the engine would refuse is the shown-then-rejected
  // shape this Studio avoids. Fail-open while `whoami` is unresolved, like the attach gate above.
  const canDownload = can(CAP.readMasterData) && can(CAP.readFileContent);
  const [files, setFiles] = useState<StoredFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);
  /** Files that did not go where they were meant to; `name` when several were handed over. */
  const [refused, setRefused] = useState<{ name: string | null; why: Err }[]>([]);
  const { ask: askBookAgain, dialog: bookAgainDialog, asking } = useBookAgain();
  const questions = useRef<FileQuestion[]>([]);
  const open = useRef<FileQuestion | null>(null);
  const [answered, setAnswered] = useState(0);

  /** The record on screen and its newest read: an answer that comes after another record was opened, or read again, is dropped. */
  const shown = useRef({ record: '', read: 0 });
  const load = useCallback(async () => {
    const read = (shown.current.read += 1);
    const late = () => shown.current.read !== read;
    setLoading(true);
    setFailed(false);
    const response = await client.call('files_list_linked', { workspaceId, entityKind, entityId });
    if (late()) return;
    if (isErr(response.body)) {
      setFailed(true);
      setLoading(false);
      return;
    }
    const parsed = parseFiles(response.body);
    if (parsed === null) {
      setFailed(true);
      setLoading(false);
      return;
    }
    if (places === null) return;
    // A place this seat may not read keeps its files to itself; the others still show.
    const others = places.filter((p) => p.kind !== entityKind || p.id !== entityId);
    const more = await Promise.all(others.map((p) => client.call('files_list_linked', { workspaceId, entityKind: p.kind, entityId: p.id })));
    if (late()) return;
    const all = new Map(parsed.map((f) => [f.id, f]));
    for (const { body } of more) for (const f of isErr(body) ? [] : (parseFiles(body) ?? [])) all.set(f.id, f);
    setFiles([...all.values()]);
    setLoading(false);
  }, [client, workspaceId, entityKind, entityId, places]);

  /** An attach outlives the render it was started in: it reads with the places known when it ends. */
  const newest = useRef(load);
  const reload = useCallback(async () => {
    if (shown.current.record === `${entityKind}:${entityId}`) await newest.current();
  }, [entityKind, entityId]);

  useEffect(() => {
    const at = shown.current;
    at.record = `${entityKind}:${entityId}`;
    newest.current = load;
    void load();
    return () => {
      at.record = '';
      at.read += 1;
    };
  }, [load, entityKind, entityId]);

  /** The record on screen, '' once it left: another record or the panel gone, never a new read of the same one. */
  const here = useRef('');
  const refusals = useRef(0);
  const tellWaiting = useRef(onWaiting);
  tellWaiting.current = onWaiting;
  const report = useCallback(() => {
    if (here.current === '') return;
    tellWaiting.current?.({ asking: open.current !== null || questions.current.length > 0, refused: refusals.current > 0 });
  }, []);
  useEffect(() => {
    here.current = `${entityKind}:${entityId}`;
    return () => {
      here.current = '';
      const left = [...(open.current === null || open.current.sent ? [] : [open.current]), ...questions.current];
      open.current = null;
      questions.current = [];
      refusals.current = 0;
      tellWaiting.current?.({ asking: false, refused: false });
      for (const q of left) q.away();
    };
  }, [entityKind, entityId]);

  /**
   * Attach every file handed over: upload, then link, as TWO calls each, one file after the other.
   *
   * The engine has no combined verb and should not: `files_upload` files bytes and `files_link` says
   * what they evidence, and folding them together would make "the upload succeeded but the link did
   * not" unrepresentable rather than merely rare. Both keys are minted here, so a retry after a
   * transport failure repeats the same two writes instead of filing a second copy.
   *
   * One that is refused stops none of the others, and with several the message names its file.
   */
  const attach = useCallback(
    async (picked: readonly File[]) => {
      setError(null);
      setRefused([]);
      refusals.current = 0;
      const record = `${entityKind}:${entityId}`;
      const left = () => here.current !== record;
      // Told at the end: a file that did arrive clears what the host still shows for this record.
      const away: RefusedAway[] = [];
      const refuse = (file: File, why: Err, stored: boolean) => {
        if (left() && onRefusedAway !== undefined) {
          away.push({ name: file.name, stored, why });
          return;
        }
        refusals.current += 1;
        setRefused((before) => [...before, { name: picked.length > 1 ? file.name : null, why }]);
      };
      let attached = false;
      for (const one of picked) {
        let payload;
        try {
          payload = await readFileAsUpload(one);
        } catch {
          // A folder, or a file that is gone by now, can be dropped and not read.
          refuse(one, { ok: false, error: 'file_unreadable' }, false);
          continue;
        }
        const uploaded = await client.call('files_upload', {
          workspaceId,
          ...payload,
          title: payload.filename,
          idempotencyKey: crypto.randomUUID(),
        });
        if (isErr(uploaded.body)) {
          refuse(one, uploaded.body, false);
          continue;
        }
        const file = (uploaded.body as unknown as { file: { id: string } }).file;
        const linkKey = crypto.randomUUID();
        const link = (confirmation: Record<string, unknown> = {}) =>
          client.call('files_link', { workspaceId, fileId: file.id, entityKind, entityId, idempotencyKey: linkKey, ...confirmation });
        const linked = await link();
        if (!isErr(linked.body)) {
          attached = true;
          continue;
        }
        const why = linked.body;
        // N02 R1: a receipt already booked elsewhere is linked only with the person's reason; the same
        // link is sent again with it (the refused one wrote nothing). Several wait their turn.
        // Nobody is there to answer.
        if (left()) {
          refuse(one, why, true);
          continue;
        }
        const question: FileQuestion = {
          sent: false,
          // The bytes ARE stored and reachable from the Dateien surface, so the message says so instead
          // of implying the upload was lost.
          no: () => refuse(one, { ok: false, error: 'not_attached' }, true),
          away: () => onRefusedAway?.({ name: one.name, stored: true, why }),
          ask: () => {
            const asked = askBookAgain(why, async (confirmation) => {
              question.sent = true;
              const again = await link({ ...confirmation });
              question.sent = false;
              if (isErr(again.body)) {
                if (left()) onRefusedAway?.({ name: one.name, stored: true, why: again.body });
                return again.body;
              }
              if (open.current === question) open.current = null;
              await reload();
              onChanged?.();
              return null;
            }, 'attach');
            if (!asked) refuse(one, why, true);
            return asked;
          },
        };
        questions.current.push(question);
      }
      report();
      if (attached) {
        await reload();
        onChanged?.();
      }
      for (const file of away) onRefusedAway?.(file);
      setAnswered((n) => n + 1);
    },
    [askBookAgain, client, workspaceId, entityKind, entityId, reload, onChanged, onRefusedAway, report],
  );

  // One question at a time: the next is put once the last is answered or let go.
  useEffect(() => {
    if (asking) return;
    // Let go without an answer: the file is stored and hangs on nothing, which is said like any refusal.
    const unanswered = open.current;
    open.current = null;
    unanswered?.no();
    while (open.current === null) {
      const next = questions.current.shift();
      if (next === undefined) break;
      open.current = next.ask() ? next : null;
    }
    report();
  }, [asking, answered, report]);

  /**
   * Download one linked filing's bytes, the same two-step Files.tsx uses: `files_get_content` then
   * `downloadContent`. When the engine answers `integrity_mismatch` NOTHING is saved, it refused
   * bytes whose re-hash disagreed with the stored checksum, and the banner says so rather than
   * writing a file the operator would then trust.
   */
  const download = useCallback(
    async (fileId: string) => {
      setError(null);
      setBusy(true);
      const response = await client.call('files_get_content', { workspaceId, fileId });
      setBusy(false);
      if (isErr(response.body)) {
        setError(response.body);
        return;
      }
      const body = response.body as unknown as { contentBase64: string; mime: string; filename: string };
      downloadContent(body);
    },
    [client, workspaceId],
  );

  const own = ['entity_not_found', 'unknown_entity_kind', 'file_too_large', 'integrity_mismatch', 'file_unreadable', 'not_attached'];
  const said = (why: Err): string =>
    why.error === 'permission_denied' ? t('files.error.permissionDenied.write') : refusalText(t, why, { own: 'files.error', known: own });

  return (
    <section className="files-linked" aria-labelledby="files-linked-heading">
      <header className="files-linked-head">
        <h3 id="files-linked-heading" className={titleHidden ? 'visually-hidden' : 'files-section-title'}>
          {title ?? t('files.linked.title')}
        </h3>
        {/* The padlock replaces the control, it does not merely disable it: the FileDrawer download
            pattern. A missing right on EITHER half of upload-then-link locks the affordance, because
            offering the picker and refusing after the bytes were chosen is the shown-then-rejected
            shape this Studio avoids. Glyph AND text, never colour alone. */}
        {canAttach ? (
          dropZone ? null : (
          <FileDrop
            variant="button"
            label={attachLabel ?? t('files.action.link')}
            multiple
            onFiles={(picked) => void attach(picked)}
          />
          )
        ) : (
          <span className="files-badge files-download-locked" title={t('files.error.permissionDenied.link')}>
            <LockGlyph size={14} />
            {t('files.action.linkDenied')}
          </span>
        )}
      </header>

      {bookAgainDialog}
      {error !== null && <ErrorBanner message={said(error)} />}
      {refused.map(({ name, why }, i) => (
        <ErrorBanner key={i} message={name === null ? said(why) : `${name}: ${said(why)}`} />
      ))}
      {failed && <ErrorBanner context="read" message={t('files.error.transport')} onRetry={() => void load()} />}

      {loading ? (
        <div role="status" aria-busy="true" aria-live="polite">
          <span className="visually-hidden">{t('files.loading')}</span>
          <Skeleton rows={2} height={32} />
        </div>
      ) : failed ? null : files.length === 0 ? (
        <EmptyState title={t('files.linked.empty')} hint={t('files.linked.emptyHint')} />
      ) : (
        <ul className="files-linked-list">
          {files.map((file) => (
            <li key={file.id} className="files-linked-row">
              <MimeGlyph kind={mimeKind(file.mime)} />
              <span className="files-linked-name" title={file.title || undefined}>{file.title || t('belegPreview.unnamed')}</span>
              {file.version > 1 && <span className="files-num">{t('files.version.label', { n: file.version })}</span>}
              <span className="files-num">{formatBytes(file.bytes)}</span>
              {file.retentionUntil !== null && (
                <span className="files-num files-retention-cell">
                  {file.retentionLocked && <LockGlyph size={14} />}
                  {formatDate(file.retentionUntil)}
                </span>
              )}
              {/* The FileDrawer download shape, one row over: the padlock REPLACES the button when the
                  F7 read right is missing, glyph AND text, never colour alone. A filing an actor may
                  see listed but not open shows the lock, not a control that would be refused. */}
              {canDownload ? (
                <IconButton
                  icon="download"
                  small
                  context=""
                  name={`${t('files.action.download')}: ${file.title || t('belegPreview.unnamed')}`}
                  disabled={busy}
                  onClick={() => void download(file.id)}
                />
              ) : (
                <span className="files-download-locked" title={t('files.error.permissionDenied.download')}>
                  <LockGlyph size={12} />
                  <span className="visually-hidden">{t('files.action.downloadDenied')}</span>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {canAttach && dropZone && (
        <FileDrop
          variant="zone"
          className="files-linked-drop"
          label={attachLabel ?? t('files.action.link')}
          multiple
          onFiles={(picked) => void attach(picked)}
        />
      )}
    </section>
  );
}
