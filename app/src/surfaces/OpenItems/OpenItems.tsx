/**
 * Offene Posten (`/open-items`): one page, three views (US-A16.21, the owner's answer of 22.12.2026) and the OP-Liste.
 *
 * WHICH VIEW is the person's own choice (`open_items.page_layout`), else what the company starts with, else the Zeitachse.
 * It is chosen once the preferences are read, so nobody sees one view flash before their own.
 *
 * A LINK THAT NAMES A LIST opens the OP-Liste whatever is chosen: `?by=`, an age group (`?bucket=`), a key date (`?asOf=`).
 * A customer or a currency in the link narrows the chosen view and shows as a chip.
 */
import { useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';

import { CAP, useCan } from '../../lib/capabilities';
import { usePref } from '../../lib/prefs';
import { useWorkspaceId } from '../../app/workspace';
import { NoWorkspaceState } from '../../components/states';
import type { OpenedRow } from './agent/answers';
import { useOpenItemsAgent } from './agent/useOpenItemsAgent';
import { Ledger } from './Ledger';
import { WorkPage } from './WorkPage';
import { LAYOUTS, type Layout } from './ViewGear';
import './OpenItems.css';

const LEDGER_PARAMS = ['by', 'bucket', 'asOf'] as const;
const OPEN_QUESTIONS = ['debtors', 'overdue'] as const;
const NO_QUESTIONS = [] as const;

export function OpenItems() {
  const workspaceId = useWorkspaceId();
  const [params] = useSearchParams();
  const [layout, , { status }] = usePref<string>('open_items.page_layout');
  // Known once is known: a later read of the preferences (the gear stores the company start) never takes the page away.
  const known = useRef(false);
  if (status === 'ready' || status === 'error') known.current = true;
  // Round 2412-3: what TILL answers itself here, offered to whom may read it.
  const [opened, setOpened] = useState<OpenedRow | null>(null);
  useOpenItemsAgent(workspaceId, useCan(CAP.readSales) ? OPEN_QUESTIONS : NO_QUESTIONS, opened);
  if (workspaceId === null) return <NoWorkspaceState />;
  if (LEDGER_PARAMS.some((key) => params.has(key))) return <Ledger onOpened={setOpened} />;
  if (!known.current) return <section className="oi" aria-busy="true" />;
  if (layout === 'ledger') return <Ledger onOpened={setOpened} />;
  return <WorkPage workspaceId={workspaceId} layout={LAYOUTS.find((l) => l === layout) ?? ('timeline' satisfies Layout)} onOpened={setOpened} />;
}
