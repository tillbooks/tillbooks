import { hasMessage } from '../../components/states/refusalText';
import type { TParams } from '../../i18n';

/**
 * US-A18.13: the sentence for an approval whose payment file stays where it is, or null. The act ran before this
 * approval, so the card closes. An `ok` answer, so never a refusal's «try again». Only `fileRefused` speaks of a file:
 * `resultWithheld` also answers for proposals that never had one.
 */
export function noFileWords(t: (key: string, params?: TParams) => string, answer: unknown): string | null {
  const { fileRefused } = (answer ?? {}) as { fileRefused?: { error?: unknown } };
  if (fileRefused === undefined) return null;
  const own = `agent.vq.noFile.${String(fileRefused.error)}`;
  return t(hasMessage(own) ? own : 'agent.vq.noFile.other');
}
