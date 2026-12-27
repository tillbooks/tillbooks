/**
 * The published rates, read into the book from the page (G22 §11.5). The engine never fetches: it names the series the
 * book converts by and its address (`describe_rate_feed`), the person opens it and hands the file back
 * (`import_exchange_rates`), only for the currencies of the step. A daily rate is published the working day before the
 * days it is valid for, so the address asks for that day.
 */
import { useEffect, useRef, useState } from 'react';

import { IconButton } from '../../components/IconButton';
import { Tooltip } from '../../components/Tooltip';
import { VOCABULARY } from '../../components/icons/vocabulary';
import { formatDate, useT } from '../../i18n';
import { isErr } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { lastDayBefore, rec } from './model';
import type { Off } from './parts';
import { useWriteKeys } from './writeKeys';

const OpenGlyph = VOCABULARY.open.glyph;

/** The working day before a day; a public holiday is not known here, and the answer then says which days it holds. */
export function publishedOn(day: string): string {
  let d = lastDayBefore(day);
  while ([0, 6].includes(new Date(`${d}T00:00:00.000Z`).getUTCDay())) d = lastDayBefore(d);
  return d;
}

interface Series {
  method: string;
  address: string;
}

export function RateImport({ workspaceId, periodEnd, currencies, off, onDone }: { workspaceId: string; periodEnd: string; currencies: readonly string[]; off: Off | null; onDone: (said: string) => void }) {
  const t = useT();
  const client = useClient();
  const keys = useWriteKeys();
  const picker = useRef<HTMLInputElement>(null);
  const [series, setSeries] = useState<Series | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    void client.call('describe_rate_feed', { workspaceId }).then(({ body }) => {
      const feed = isErr(body) ? null : rec((body as { recommended?: unknown }).recommended);
      if (!live || feed === null || typeof feed.method !== 'string' || typeof feed.endpoint !== 'string' || !feed.endpoint.startsWith('https://')) return;
      setSeries({ method: feed.method, address: feed.method === 'daily' ? `${feed.endpoint}?d=${publishedOn(periodEnd).replace(/-/g, '')}` : feed.endpoint });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, periodEnd]);
  // A book that converts by its own or a group rate has no published series: its rates are typed.
  if (series === null) return null;

  const read = async (file: File) => {
    setRefused(null);
    setBusy(true);
    const input = { payload: await file.text(), series: series.method, currencies: [...currencies] };
    const { body } = await client.call('import_exchange_rates', { workspaceId, ...input, idempotencyKey: keys.keyFor(input) });
    keys.settle(input, body);
    setBusy(false);
    if (isErr(body)) return setRefused(t(body.error === 'rate_feed_series_mismatch' ? 'closing.fx.import.otherSeries' : 'closing.fx.import.noRates'));
    const got = ((body as { imported?: unknown }).imported as { currency: string; asOf: string }[] | undefined) ?? [];
    const names = [...new Set(got.map((r) => r.currency))];
    if (names.length === 0) return setRefused(t('closing.fx.import.noneOfThese', { currencies: currencies.join(', ') }));
    const days = got.map((r) => r.asOf).sort();
    // A file of another day is stored all the same, and the words say which days it holds.
    onDone(t('closing.fx.import.done', { currencies: names.join(', '), date: formatDate(days.find((d) => d === periodEnd) ?? (days[days.length - 1] as string)) }));
  };

  const named = t(series.method === 'daily' ? 'closing.fx.import.daily' : 'closing.fx.import.monthly');
  return (
    <div className="clo-acts">
      <Tooltip content={named}>
        <a className="btn btn--ghost btn--icon" href={series.address} target="_blank" rel="noreferrer noopener" aria-label={named}>
          <OpenGlyph size={16} />
        </a>
      </Tooltip>
      <IconButton
        icon="import"
        name={t('closing.fx.import.file')}
        context={off?.reason ?? currencies.join(', ')}
        aria-disabled={off !== null || busy ? true : undefined}
        onClick={() => {
          if (off === null && !busy) picker.current?.click();
        }}
      />
      <input
        ref={picker}
        type="file"
        hidden
        accept=".xml,text/xml,application/xml"
        data-testid="rate-file"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file !== undefined) void read(file);
        }}
      />
      {refused !== null && (
        <p role="alert" className="clo-refused">
          {refused}
        </p>
      )}
    </div>
  );
}
