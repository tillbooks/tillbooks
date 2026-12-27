/** One read of the engine for one part of the page, for the version of the item's desk: nothing until it is in, then the answer, the refusal, or no right to it. */
import type { Err } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import { useDeskRead } from '../../../lib/useDesk';
import { useReadingDesk } from './parts/ItemRoom';

/** `stale`: what stands is from before the last write, because it could not be read again. */
export type Read<T> = { at: 'wait' } | { at: 'ok'; value: T; stale: Err | null } | { at: 'denied' } | { at: 'error'; error: Err };

/** `input` null asks nothing (yet). `pick` reads the answer. */
export function useRead<T>(action: string, input: Record<string, unknown> | null, pick: (body: Record<string, unknown>) => T): { read: Read<T>; again: () => void } {
  const client = useClient();
  const desk = useReadingDesk();
  const question = input === null ? null : JSON.stringify([action, input]);
  const { value, error, again } = useDeskRead<{ of: T }>(desk, question, async () => {
    const { body } = await client.call(action, input ?? {});
    return (body as Err).ok === false ? (body as Err) : { of: pick(body as Record<string, unknown>) };
  });
  return { read: value !== null ? { at: 'ok', value: value.of, stale: error } : error === null ? { at: 'wait' } : error.error === 'permission_denied' ? { at: 'denied' } : { at: 'error', error }, again };
}

export const rows = <T,>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);
