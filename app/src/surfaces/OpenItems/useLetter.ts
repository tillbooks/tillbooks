/** The reminder letter of one customer in one run, as the PDF it was issued as (`get_dunning_pdf`). */
import { useMemo, useState } from 'react';

import { isErr } from '../../lib/client';
import { useClient } from '../../lib/client-context';

export function useLetter(workspaceId: string) {
  const client = useClient();
  const [failed, setFailed] = useState(false);
  return useMemo(
    () => ({
      failed,
      open: async (runId: string, debtorId: string, name: string) => {
        setFailed(false);
        const response = await client.call('get_dunning_pdf', { workspaceId, runId, debtorId });
        const pdf = isErr(response.body) ? undefined : (response.body.pdf as { base64?: unknown } | undefined);
        if (typeof pdf?.base64 !== 'string') {
          setFailed(true);
          return;
        }
        const url = URL.createObjectURL(new Blob([Uint8Array.from(atob(pdf.base64), (c) => c.charCodeAt(0))], { type: 'application/pdf' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `mahnung-${name}.pdf`;
        anchor.click();
        URL.revokeObjectURL(url);
      },
    }),
    [client, workspaceId, failed],
  );
}
