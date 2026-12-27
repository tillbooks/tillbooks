/**
 * What a caller saw before it acts (G22 §11.5). A draft books nothing, so the other seat of the book may change it
 * without a question; a rate moves every figure of a revaluation. Whoever books what a screen or an answer showed sends
 * that answer's `fingerprint` back as `seen`. It covers everything the booking depends on, so no caller picks the fields
 * and none can be forgotten. What says something else by now is refused, nothing written.
 */
import { createHash } from 'node:crypto';
import { err, type Err } from '../result.js';

export const fingerprintOf = (facts: readonly unknown[]): string => createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 32);

export const seenGuard = (seen: unknown): Err | null =>
  seen === undefined || typeof seen === 'string' ? null : err('invalid_input', { field: 'seen', reason: 'the fingerprint the read answered' });

/** Is this no longer what the caller saw? Asked under the lock the booking is written with. An empty `seen` matches nothing. */
export const movedSince = (seen: unknown, now: string): boolean => seen !== undefined && seen !== now;
