/** How many tools an agent finds here, read on demand (`get_api_catalog`). */
import { useState } from 'react';

import { ErrorBanner } from '../../components/states';
import { useT } from '../../i18n';
import { isErr, type Err } from '../../lib/client';
import { useClient } from '../../lib/client-context';

export function ApiCatalog() {
  const t = useT();
  const client = useClient();
  const [count, setCount] = useState<number | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const read = async () => {
    const { body } = await client.call('get_api_catalog', {});
    setError(isErr(body) ? body : null);
    if (!isErr(body)) setCount((body as unknown as { toolCount: number }).toolCount);
  };
  return (
    <div className="ops-catalog">
      <button type="button" className="btn btn--ghost" onClick={() => void read()}>
        {t('data.catalog.link')}
      </button>
      {count !== null && (
        <span className="diag-prose diag-prose-dim" role="status">
          {t('data.catalog.result', { count: String(count) })}
        </span>
      )}
      {error !== null && <ErrorBanner error={error} context="read" onRetry={() => void read()} />}
    </div>
  );
}
